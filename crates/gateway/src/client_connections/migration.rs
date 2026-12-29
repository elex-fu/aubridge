use std::sync::{Arc, MutexGuard};

use agents::{AgentWiring, ManagedCredential};
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use ledger::{ClientConnectionError, Ledger, PendingClientMigration};
use serde::{Deserialize, Serialize};

use super::{error, verifier, Mode, Registry, SECRET_PREFIX};
use crate::state::GatewayState;

type Failure = (StatusCode, &'static str);
type Result<T> = std::result::Result<T, Failure>;
const UNAVAILABLE: Failure = (
    StatusCode::SERVICE_UNAVAILABLE,
    "client-migration-unavailable",
);
const STALE: Failure = (StatusCode::CONFLICT, "client-migration-preview-changed");
const BLOCKED: Failure = (StatusCode::CONFLICT, "client-migration-blocked");

#[derive(Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Status {
    Unwired,
    Legacy,
    Pending,
    Migrated,
    Disabled,
    Drifted,
    Unreadable,
}

#[derive(Serialize)]
struct AgentStatus {
    id: &'static str,
    name: &'static str,
    status: Status,
    connection_id: Option<String>,
}

#[derive(Serialize)]
struct Preview {
    mode: &'static str,
    revision: u8,
    preview_id: String,
    can_switch: bool,
    manual_legacy_unknown: bool,
    agents: Vec<AgentStatus>,
}

// File contents are inspected through the same adapters that own their stash.
// The observed credential and stored verifier below never enter a response.
struct Inspected {
    wiring: Box<dyn AgentWiring>,
    observed: Option<ManagedCredential>,
    pending: Option<PendingClientMigration>,
}

fn database(state: &GatewayState) -> Result<MutexGuard<'_, Ledger>> {
    state
        .ledger
        .as_ref()
        .ok_or(UNAVAILABLE)?
        .lock()
        .map_err(|_| UNAVAILABLE)
}

fn storage_failure(err: ClientConnectionError) -> Failure {
    match err {
        ClientConnectionError::NotFound | ClientConnectionError::Conflict => STALE,
        ClientConnectionError::Storage(_) => UNAVAILABLE,
    }
}

fn inspect(state: &GatewayState) -> Result<(Preview, Vec<Inspected>)> {
    let paths = state.agents_paths().ok_or(UNAVAILABLE)?;
    let mut pending = database(state)?
        .pending_client_migrations()
        .map_err(|_| UNAVAILABLE)?;
    let mut inspected = Vec::new();
    let mut agents = Vec::new();
    let mut generation = vec![state.admin_token(), state.port().to_string()];
    let registry = state.client_connections.read().map_err(|_| UNAVAILABLE)?;
    let (mode, revision) = match registry.mode {
        Mode::Registered => ("registered", 1),
        Mode::Compat => ("compat", 0),
        Mode::Unavailable => return Err(UNAVAILABLE),
    };
    // Also bind generic grant changes to the preview used for the final confirmation.
    for c in registry.connections.values() {
        generation.push(format!("{}:{}", c.id, c.revision));
    }
    for wiring in agents::wirings(paths, state.port(), Vec::new()) {
        let id = wiring.id();
        let reservation = pending
            .iter()
            .position(|p| p.kind == id)
            .map(|i| pending.swap_remove(i));
        let connection = registry.connections.values().find(|c| c.kind == id);
        let observed = wiring.managed_credential().ok();
        let hash = match &observed {
            Some(ManagedCredential::Owned(key)) => Some(verifier(key)),
            _ => None,
        };
        let legacy = format!("aubridge-{id}");
        let status = match (&observed, &reservation, connection) {
            (None, _, _) => Status::Unreadable,
            (Some(ManagedCredential::Drifted), _, _) => Status::Drifted,
            // Registered reconnects resume through the application task, not the
            // legacy migration flow, which must never consume their reservation.
            (_, Some(p), _) if p.expected_revision.is_some() => Status::Drifted,
            (Some(ManagedCredential::Unwired), Some(_), None) => Status::Pending,
            (Some(ManagedCredential::Unwired), _, _) => Status::Unwired,
            (Some(ManagedCredential::Owned(_)), _, _) if !state.managed_target_is_private(id) => {
                Status::Drifted
            }
            (Some(ManagedCredential::Owned(_)), _, Some(_)) if !wiring.wired() => Status::Drifted,
            (Some(ManagedCredential::Owned(key)), None, None) if *key == legacy => Status::Legacy,
            (Some(ManagedCredential::Owned(key)), Some(p), None)
                if *key == legacy || hash.as_ref() == Some(&p.secret_hash) =>
            {
                Status::Pending
            }
            (Some(ManagedCredential::Owned(_)), None, Some(c))
                if hash.as_ref().and_then(|h| registry.by_hash.get(h)) == Some(&c.id) =>
            {
                Status::Migrated
            }
            (Some(ManagedCredential::Owned(key)), None, Some(c))
                if c.disabled_at.is_some()
                    && key.starts_with(SECRET_PREFIX)
                    && hash
                        .as_ref()
                        .is_some_and(|h| !registry.by_hash.contains_key(h)) =>
            {
                Status::Disabled
            }
            _ => Status::Drifted,
        };
        agents.push(AgentStatus {
            id,
            name: wiring.name(),
            status,
            connection_id: connection
                .map(|c| c.id.clone())
                .or_else(|| reservation.as_ref().map(|p| p.id.clone())),
        });
        generation.push(hash.unwrap_or_default());
        generation.push(
            reservation
                .as_ref()
                .map(|p| p.secret_hash.clone())
                .unwrap_or_default(),
        );
        generation.push(format!(
            "{:?}",
            reservation.as_ref().and_then(|p| p.expected_revision)
        ));
        inspected.push(Inspected {
            wiring,
            observed,
            pending: reservation,
        });
    }
    if !pending.is_empty() {
        return Err(UNAVAILABLE);
    }
    generation.push(mode.to_owned());
    generation.push(serde_json::to_string(&agents).map_err(|_| UNAVAILABLE)?);
    let preview_id =
        credentials::quota::subject_tag("cli-migration-preview", &generation.join("\0"));
    let can_switch = mode == "compat"
        && agents.iter().all(|a| {
            matches!(
                a.status,
                Status::Unwired | Status::Migrated | Status::Disabled
            )
        });
    Ok((
        Preview {
            mode,
            revision,
            preview_id,
            can_switch,
            manual_legacy_unknown: true,
            agents,
        },
        inspected,
    ))
}

async fn managed_operation(
    state: Arc<GatewayState>,
    action: impl FnOnce(&GatewayState) -> Result<Preview> + Send + 'static,
) -> Response {
    let result = tokio::task::spawn_blocking(move || {
        let _lock = state.agents_io.lock().map_err(|_| UNAVAILABLE)?;
        action(&state)
    })
    .await
    .unwrap_or(Err(UNAVAILABLE));
    match result {
        Ok(view) => ([("cache-control", "no-store")], Json(view)).into_response(),
        Err((status, code)) => error(status, code),
    }
}

pub(super) async fn preview(State(state): State<Arc<GatewayState>>) -> Response {
    managed_operation(state, |s| Ok(inspect(s)?.0)).await
}

#[derive(Deserialize)]
pub(super) struct MigrateInput {
    preview_id: String,
}

pub(super) async fn migrate(
    State(state): State<Arc<GatewayState>>,
    Path(id): Path<String>,
    Json(input): Json<MigrateInput>,
) -> Response {
    managed_operation(state, move |s| {
        let _activity = s
            .begin_update_activity()
            .map_err(|_| (StatusCode::CONFLICT, "update-in-progress"))?;
        let (view, files) = inspect(s)?;
        if view.mode != "compat" || input.preview_id != view.preview_id {
            return Err(STALE);
        }
        let (row, item) = view
            .agents
            .into_iter()
            .zip(files)
            .find(|(row, _)| row.id == id)
            .ok_or((StatusCode::NOT_FOUND, "unknown-managed-client"))?;
        if !matches!(row.status, Status::Legacy | Status::Pending) {
            return Err(BLOCKED);
        }
        migrate_file(s, item)?;
        Ok(inspect(s)?.0)
    })
    .await
}

fn migrate_file(state: &GatewayState, item: Inspected) -> Result<()> {
    if item
        .pending
        .as_ref()
        .is_some_and(|p| p.expected_revision.is_some())
    {
        return Err(BLOCKED);
    }
    let wiring = item.wiring;
    let kind = wiring.id();
    if let (Some(ManagedCredential::Unwired), Some(pending)) = (&item.observed, &item.pending) {
        database(state)?
            .discard_client_migration(&pending.id, &pending.secret_hash)
            .map_err(storage_failure)?;
        return Ok(());
    }
    let Some(ManagedCredential::Owned(current)) = item.observed else {
        return Err(BLOCKED);
    };
    let legacy = format!("aubridge-{kind}");
    let id = match &item.pending {
        Some(p) => p.id.clone(),
        None => crate::runtime::random_token().map_err(|_| UNAVAILABLE)?,
    };
    // Crash before the file write: reserve a new secret under the original ID.
    // Crash after the write: the owned CLI file supplies the already reserved value.
    let key = if current == legacy {
        let secret = format!(
            "{SECRET_PREFIX}{}",
            crate::runtime::random_token().map_err(|_| UNAVAILABLE)?
        );
        database(state)?
            .stage_client_migration(
                &id,
                kind,
                wiring.name(),
                &verifier(&secret),
                item.pending.as_ref().map(|p| p.secret_hash.as_str()),
            )
            .map_err(storage_failure)?;
        secret
    } else {
        let hash = verifier(&current);
        if item.pending.as_ref().is_none_or(|p| p.secret_hash != hash) {
            return Err(BLOCKED);
        }
        current
    };
    wiring
        .replace_managed_credential(&legacy, &key)
        .map_err(|_| BLOCKED)?;
    if !wiring.wired()
        || !matches!(wiring.managed_credential(), Ok(ManagedCredential::Owned(actual)) if actual == key)
    {
        return Err(BLOCKED);
    }
    let hash = verifier(&key);
    let mut db = database(state)?;
    let mut registry = state.client_connections.write().map_err(|_| UNAVAILABLE)?;
    match db.finish_client_migration(&id, &hash, crate::upstream::unix_now() as i64) {
        Ok(conn) => {
            registry.publish(conn, Some(hash));
            Ok(())
        }
        Err(e) => {
            *registry = Registry::load(&db);
            Err(storage_failure(e))
        }
    }
}

#[derive(Deserialize)]
pub(super) struct ModeInput {
    target: String,
    expected_revision: u8,
    preview_id: String,
    confirmed: bool,
}

pub(super) async fn cutover(
    State(state): State<Arc<GatewayState>>,
    Json(input): Json<ModeInput>,
) -> Response {
    managed_operation(state, move |s| {
        if input.target != "registered" || !input.confirmed {
            return Err((StatusCode::BAD_REQUEST, "strict-mode-confirmation-required"));
        }
        let _activity = s
            .begin_update_activity()
            .map_err(|_| (StatusCode::CONFLICT, "update-in-progress"))?;
        let (view, _) = inspect(s)?;
        if view.mode == "registered" {
            return Ok(view);
        }
        if input.preview_id != view.preview_id || input.expected_revision != view.revision {
            return Err(STALE);
        }
        if !view.can_switch {
            return Err(BLOCKED);
        }
        if !crate::strict_cutover_allowed() {
            return Err((StatusCode::CONFLICT, "update-in-progress"));
        }
        {
            let mut db = database(s)?;
            let mut registry = s.client_connections.write().map_err(|_| UNAVAILABLE)?;
            if let Err(e) = db.set_client_mode("compat", "registered") {
                *registry = Registry::load(&db);
                return Err(storage_failure(e));
            }
            registry.mode = Mode::Registered;
        }
        Ok(inspect(s)?.0)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    fn open(root: &std::path::Path) -> Arc<GatewayState> {
        let paths = agents::AgentsPaths {
            claude_settings: root.join(".claude/settings.json"),
            codex_config: root.join(".codex/config.toml"),
            opencode_config: root.join(".config/opencode/opencode.json"),
            gemini_settings: root.join(".gemini/settings.json"),
            gemini_env: root.join(".gemini/.env"),
            state_dir: root.join("agents"),
        };
        Arc::new(
            GatewayState::from_manifests(BTreeMap::new(), "aubridge")
                .with_ledger(Ledger::open(root.join("ledger.sqlite")).unwrap())
                .with_agents(paths),
        )
    }

    fn cli(s: &GatewayState) -> Box<dyn AgentWiring> {
        agents::wirings(s.agents_paths().unwrap(), s.port(), vec![])
            .into_iter()
            .find(|a| a.id() == "claude-code")
            .unwrap()
    }

    #[tokio::test]
    async fn reservation_before_file_write_survives_restart_without_leaving_an_extra_grant() {
        let root = std::env::temp_dir().join(format!(
            "aubridge-migration-{}",
            crate::runtime::random_token().unwrap()
        ));
        std::fs::create_dir(&root).unwrap();
        let before = open(&root);
        cli(&before).apply().unwrap();
        let lost = format!("{SECRET_PREFIX}{}", crate::runtime::random_token().unwrap());
        database(&before)
            .unwrap()
            .stage_client_migration(
                "reserved",
                "claude-code",
                "Claude Code",
                &verifier(&lost),
                None,
            )
            .unwrap();
        drop(before);

        let recovered = open(&root);
        let preview = inspect(&recovered).unwrap().0;
        assert!(preview
            .agents
            .iter()
            .any(|row| row.status == Status::Pending));
        let retry = migrate(
            State(recovered.clone()),
            Path("claude-code".into()),
            Json(MigrateInput {
                preview_id: preview.preview_id.clone(),
            }),
        )
        .await;
        assert_eq!(retry.status(), StatusCode::OK);
        assert!(recovered.inference_caller(Some(&lost)).is_none());
        let ManagedCredential::Owned(installed) = cli(&recovered).managed_credential().unwrap()
        else {
            panic!("missing installed application credential");
        };
        assert_eq!(
            recovered
                .inference_caller(Some(&installed))
                .unwrap()
                .client_id
                .as_deref(),
            Some("reserved")
        );
        let stale_retry = migrate(
            State(recovered.clone()),
            Path("claude-code".into()),
            Json(MigrateInput {
                preview_id: preview.preview_id,
            }),
        )
        .await;
        assert_eq!(stale_retry.status(), StatusCode::CONFLICT);
        assert_eq!(
            database(&recovered)
                .unwrap()
                .client_records()
                .unwrap()
                .len(),
            1
        );
        drop(recovered);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn preview_revalidates_and_a_file_written_before_crash_resumes_its_same_grant() {
        let root = std::env::temp_dir().join(format!(
            "aubridge-migration-{}",
            crate::runtime::random_token().unwrap()
        ));
        std::fs::create_dir(&root).unwrap();
        let old = open(&root);
        let stale = inspect(&old).unwrap().0;
        assert!(stale.can_switch);
        let wiring = cli(&old);
        wiring.apply().unwrap();
        let stale_result = cutover(
            State(old.clone()),
            Json(ModeInput {
                target: "registered".into(),
                confirmed: true,
                expected_revision: 0,
                preview_id: stale.preview_id,
            }),
        )
        .await;
        assert_eq!(stale_result.status(), StatusCode::CONFLICT);
        let legacy = inspect(&old).unwrap().0;
        assert!(!legacy.can_switch);
        let blocked = cutover(
            State(old.clone()),
            Json(ModeInput {
                target: "registered".into(),
                confirmed: true,
                expected_revision: 0,
                preview_id: legacy.preview_id,
            }),
        )
        .await;
        assert_eq!(blocked.status(), StatusCode::CONFLICT);
        let key = format!("{SECRET_PREFIX}{}", crate::runtime::random_token().unwrap());
        database(&old)
            .unwrap()
            .stage_client_migration(
                "saved-id",
                "claude-code",
                "Claude Code",
                &verifier(&key),
                None,
            )
            .unwrap();
        wiring
            .replace_managed_credential("aubridge-claude-code", &key)
            .unwrap();
        assert!(old.inference_caller(Some(&key)).is_none());
        drop(old);

        let reopened = open(&root);
        let pending = inspect(&reopened).unwrap().0;
        assert!(matches!(
            pending
                .agents
                .iter()
                .find(|a| a.id == "claude-code")
                .unwrap()
                .status,
            Status::Pending
        ));
        assert!(!serde_json::to_string(&pending).unwrap().contains(&key));
        let finished = migrate(
            State(reopened.clone()),
            Path("claude-code".into()),
            Json(MigrateInput {
                preview_id: pending.preview_id,
            }),
        )
        .await;
        assert_eq!(finished.status(), StatusCode::OK);
        let recovered = reopened.inference_caller(Some(&key)).unwrap();
        assert_eq!(recovered.client_id.as_deref(), Some("saved-id"));
        assert_eq!(recovered.agent, "claude-code");
        let snapshot = inspect(&reopened).unwrap().0;
        assert!(snapshot.can_switch);
        let disabled = super::super::change(
            &reopened,
            super::super::Change::Disable("saved-id".into(), 1),
        );
        assert_eq!(disabled.status(), StatusCode::OK);
        let snapshot = inspect(&reopened).unwrap().0;
        assert!(matches!(
            snapshot
                .agents
                .iter()
                .find(|a| a.id == "claude-code")
                .unwrap()
                .status,
            Status::Disabled
        ));
        let done = cutover(
            State(reopened),
            Json(ModeInput {
                target: "registered".into(),
                confirmed: true,
                expected_revision: 0,
                preview_id: snapshot.preview_id,
            }),
        )
        .await;
        assert_eq!(done.status(), StatusCode::OK);
        let strict = open(&root);
        assert!(strict.registered_only());
        assert!(strict
            .inference_caller(Some("aubridge-claude-code"))
            .is_none());
        assert!(strict.inference_caller(Some(&key)).is_none());
        assert!(inspect(&strict)
            .unwrap()
            .0
            .agents
            .iter()
            .any(|row| row.id == "claude-code" && row.status == Status::Disabled));
        drop(strict);
        std::fs::remove_dir_all(root).unwrap();
    }
}
