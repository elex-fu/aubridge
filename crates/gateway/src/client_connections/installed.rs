//! Read-only executable discovery, followed by an explicit, single-agent install.
//! Only the local adapter receives the new secret. A read never executes a CLI.
use super::*;
use crate::route_plan::{self, PlanPurpose};
use crate::upstream::unix_now;
use agents::{AgentWiring, ManagedCredential};
use ledger::PendingClientMigration;
use serde::Serialize;
use std::sync::MutexGuard;

const UNAVAILABLE: &str = "agent-state-unavailable";
const CHANGED: &str = "agent-preview-changed";
const BLOCKED: &str = "agent-config-conflict";

#[derive(Serialize)]
struct Installed {
    id: &'static str,
    name: &'static str,
    status: &'static str,
    preview_id: Option<String>,
    launch_command: Option<String>,
    connection_id: Option<String>,
    connection_revision: Option<i64>,
    connection_created_at: Option<i64>,
    connection_rotated_at: Option<i64>,
    observed_at: u64,
    review_reason: Option<&'static str>,
}

fn db(state: &GatewayState) -> Result<MutexGuard<'_, Ledger>, &'static str> {
    state
        .ledger
        .as_ref()
        .ok_or(UNAVAILABLE)?
        .lock()
        .map_err(|_| UNAVAILABLE)
}

fn inspect(
    state: &GatewayState,
    w: &dyn AgentWiring,
    pending: Option<&PendingClientMigration>,
) -> Option<Installed> {
    let id = w.id();
    let launch = state.validation_launch_command(id)?;
    let existing = state.managed_connection_for(id);
    let now = unix_now();
    let mut row = Installed {
        id,
        name: w.name(),
        status: "review",
        preview_id: None,
        launch_command: None,
        connection_id: existing
            .as_ref()
            .map(|c| c.id.clone())
            .or_else(|| pending.map(|p| p.id.clone())),
        connection_revision: existing.as_ref().map(|c| c.revision),
        connection_created_at: existing.as_ref().map(|c| c.created_at),
        connection_rotated_at: existing.as_ref().and_then(|c| c.rotated_at),
        observed_at: now,
        review_reason: None,
    };
    if !state.can_create_agent_target(id) {
        row.review_reason = Some("config_target_unsafe");
        return Some(row);
    }
    if let Some(c) = &existing {
        row.review_reason = if c.disabled_at.is_some() {
            Some("connection_disabled")
        } else if c.archived {
            Some("connection_archived")
        } else if c.paused {
            Some("connection_paused")
        } else if !c.active_at(now as i64) {
            Some("connection_expired")
        } else {
            None
        };
        if row.review_reason.is_some() {
            return Some(row);
        }
    }
    if let Some(p) = pending {
        let matches = p.kind == id
            && match (&existing, p.expected_revision) {
                (None, None) => true,
                (Some(c), Some(revision)) => c.id == p.id && c.revision == revision,
                _ => false,
            };
        if !matches {
            row.review_reason = Some("pending_conflict");
            return Some(row);
        }
    }
    let owned = match w.managed_credential() {
        Ok(owned) => owned,
        Err(_) => {
            row.review_reason = Some("config_unreadable");
            return Some(row);
        }
    };
    row.status = match (&owned, pending, &existing) {
        (ManagedCredential::Owned(key), None, _)
            if w.wired()
                && w.drift() == Some(agents::Drift::Clean)
                && state
                    .cli_credential_locked(id)
                    .is_ok_and(|expected| &expected == key) =>
        {
            // Claude's default model can be absent from this user's sources.
            // Select automatic routing for this session without replacing their model.
            row.launch_command = Some(if id == "claude-code" {
                format!("{launch} --model {}", crate::AUTO_MODEL)
            } else {
                launch
            });
            return Some(Installed {
                status: "connected",
                ..row
            });
        }
        (ManagedCredential::Owned(key), Some(p), _)
            if verifier(key) == p.secret_hash
                && w.wired()
                && w.drift() == Some(agents::Drift::Clean)
                && state.managed_target_is_private(id) =>
        {
            "resume"
        }
        (ManagedCredential::Unwired, _, None) => "new",
        (ManagedCredential::Unwired, _, Some(_)) => "reconnect",
        _ => {
            row.review_reason = Some(match owned {
                ManagedCredential::Drifted => "config_drifted",
                ManagedCredential::Owned(_)
                    if !w.wired() || w.drift() != Some(agents::Drift::Clean) =>
                {
                    "config_drifted"
                }
                _ if pending.is_some() => "pending_conflict",
                _ => "credential_mismatch",
            });
            return Some(row);
        }
    };
    // Bind confirmation to the executable, config, gateway and current grant.
    // Keep the internal validation fingerprint and reservation verifier private.
    let identity = crate::agent_validation::wiring_identity(state, id).ok()?;
    row.preview_id = Some(credentials::quota::subject_tag(
        "agent-install",
        &format!(
            "{}\0{id}\0{}\0{identity}\0{}\0{:?}",
            state.admin_token(),
            row.status,
            pending.map_or("", |p| &p.secret_hash),
            pending.and_then(|p| p.expected_revision)
        ),
    ));
    Some(row)
}

fn scan(state: &GatewayState) -> Result<Vec<Installed>, &'static str> {
    let _lock = state.agents_io.lock().map_err(|_| UNAVAILABLE)?;
    let paths = state.agents_paths().ok_or(UNAVAILABLE)?;
    let pending = db(state)?
        .pending_client_migrations()
        .map_err(|_| UNAVAILABLE)?;
    if matches!(
        state
            .client_connections
            .read()
            .map_err(|_| UNAVAILABLE)?
            .mode,
        Mode::Unavailable
    ) {
        return Err(UNAVAILABLE);
    }
    Ok(agents::wirings(paths, state.port(), vec![])
        .into_iter()
        .filter_map(|w| inspect(state, w.as_ref(), pending.iter().find(|p| p.kind == w.id())))
        .collect())
}

pub(super) async fn list(State(state): State<Arc<GatewayState>>) -> Response {
    match tokio::task::spawn_blocking(move || scan(&state)).await {
        Ok(Ok(agents)) => (
            [("cache-control", "no-store")],
            Json(json!({"agents":agents})),
        )
            .into_response(),
        _ => error(StatusCode::SERVICE_UNAVAILABLE, UNAVAILABLE),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Confirmation {
    preview_id: String,
    confirmed: bool,
}

pub(super) async fn connect(
    State(state): State<Arc<GatewayState>>,
    Path(id): Path<String>,
    Json(input): Json<Confirmation>,
) -> Response {
    if !input.confirmed || input.preview_id.is_empty() {
        return error(StatusCode::BAD_REQUEST, "agent-confirmation-required");
    }
    match tokio::task::spawn_blocking(move || install(&state, &id, &input.preview_id)).await {
        Ok(Ok(row)) => ([("cache-control", "no-store")], Json(row)).into_response(),
        Ok(Err(code)) => error(StatusCode::CONFLICT, code),
        Err(_) => error(StatusCode::SERVICE_UNAVAILABLE, UNAVAILABLE),
    }
}

fn check_route(
    state: &GatewayState,
    existing: Option<&ClientConnection>,
) -> Result<(), &'static str> {
    if !state.is_serving() {
        return Err("gateway-paused");
    }
    if let Some(issue) = state.cost_policy().settings_issue(true) {
        return Err(issue);
    }
    let purpose = existing.map_or(PlanPurpose::RegisteredPreview { free_only: false }, |c| {
        PlanPurpose::ApplicationPreview(&c.id)
    });
    let request = serde_json::from_value(json!({
        "model":crate::AUTO_MODEL,"max_tokens":64,"messages":[{"role":"user","content":"OK"}]
    }))
    .expect("static route preview");
    let plan = route_plan::plan_for(
        state,
        &request,
        &Default::default(),
        unix_now(),
        purpose,
        true,
        |m, model| {
            (crate::openrouter::applies(m) && !crate::catalog::free_id(model))
                .then(|| route_plan::Block::new(crate::openrouter::RESTRICTED, None))
        },
    );
    if plan.ordered.is_empty() {
        return Err("agent-no-route");
    }
    Ok(())
}

fn install(state: &GatewayState, id: &str, preview: &str) -> Result<Installed, &'static str> {
    let _activity = state
        .begin_update_activity()
        .map_err(|_| "update-in-progress")?;
    let _lock = state.agents_io.lock().map_err(|_| UNAVAILABLE)?;
    let paths = state.agents_paths().ok_or(UNAVAILABLE)?;
    let models = state.models().into_iter().map(|m| (m.clone(), m)).collect();
    let w = agents::wirings(paths, state.port(), models)
        .into_iter()
        .find(|w| w.id() == id)
        .ok_or(CHANGED)?;
    let pending = db(state)?
        .pending_client_migrations()
        .map_err(|_| UNAVAILABLE)?
        .into_iter()
        .find(|p| p.kind == id);
    let existing = state.managed_connection_for(id);
    check_route(state, existing.as_ref())?;
    let row = inspect(state, w.as_ref(), pending.as_ref()).ok_or(CHANGED)?;
    if row.preview_id.as_deref() != Some(preview) {
        return Err(CHANGED);
    }
    let mut grant = PendingClientMigration {
        id: match (existing.as_ref(), &pending) {
            (Some(c), _) => c.id.clone(),
            (_, Some(p)) => p.id.clone(),
            _ => crate::runtime::random_token().map_err(|_| UNAVAILABLE)?,
        },
        kind: id.into(),
        name: w.name().into(),
        secret_hash: String::new(),
        expected_revision: existing.as_ref().map(|c| c.revision),
    };
    if row.status == "resume" {
        grant.secret_hash = pending.ok_or(CHANGED)?.secret_hash;
    } else {
        let key = format!(
            "{SECRET_PREFIX}{}",
            crate::runtime::random_token().map_err(|_| UNAVAILABLE)?
        );
        grant.secret_hash = verifier(&key);
        db(state)?
            .stage_agent_install(
                &grant,
                pending.as_ref().map(|p| p.secret_hash.as_str()),
                unix_now() as i64,
            )
            .map_err(|_| UNAVAILABLE)?;
        if w.apply_registered(&key).is_err() {
            if matches!(w.managed_credential(), Ok(ManagedCredential::Unwired)) {
                db(state)?
                    .discard_client_migration(&grant.id, &grant.secret_hash)
                    .map_err(|_| UNAVAILABLE)?;
            }
            return Err(BLOCKED);
        }
    }
    if !state.managed_target_is_private(id)
        || !w.wired()
        || w.drift() != Some(agents::Drift::Clean)
        || !matches!(w.managed_credential(), Ok(ManagedCredential::Owned(key)) if verifier(&key)==grant.secret_hash)
    {
        return Err(BLOCKED);
    }
    // Only publish after readback. Reconnect rotates the previous live grant in
    // place so its history, limits and free-only restriction survive disconnect.
    {
        let mut store = db(state)?;
        let mut registry = state.client_connections.write().map_err(|_| UNAVAILABLE)?;
        if matches!(registry.mode, Mode::Unavailable) {
            return Err(UNAVAILABLE);
        }
        let now = unix_now() as i64;
        let result = store.finish_agent_install(&grant.id, &grant.secret_hash, now);
        match result {
            Ok(connection) => registry.publish(connection, Some(grant.secret_hash)),
            Err(_) => {
                *registry = Registry::load(&store);
                return Err(UNAVAILABLE);
            }
        }
    }
    inspect(state, w.as_ref(), None)
        .filter(|r| r.status == "connected")
        .ok_or(UNAVAILABLE)
}
