use super::*;
use agents::magpie::{Action, Binding, Preview, Target};
use axum::body::Bytes;
use serde::Serialize;
use std::io::ErrorKind;

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Change {
    Add,
    Remove,
    Repair,
    Undo,
    Refresh,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ChangeRequest {
    action: Change,
    expected_revision: i64,
    fingerprint: String,
    secret: Option<String>,
    model: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Preference {
    model: Option<String>,
}

pub(super) async fn preview(
    State(s): State<Arc<GatewayState>>,
    Path(id): Path<String>,
    Query(preference): Query<Preference>,
) -> Response {
    handle(s, id, None, preference.model).await
}

pub(super) async fn apply(
    State(s): State<Arc<GatewayState>>,
    Path(id): Path<String>,
    raw: Bytes,
) -> Response {
    // Never reflect a malformed request containing the one-time credential.
    let Ok(change) = serde_json::from_slice::<ChangeRequest>(&raw) else {
        return error(StatusCode::BAD_REQUEST, "invalid-magpie-request");
    };
    let model = change.model.clone();
    handle(s, id, Some(change), model).await
}

async fn handle(
    s: Arc<GatewayState>,
    id: String,
    change: Option<ChangeRequest>,
    model: Option<String>,
) -> Response {
    tokio::task::spawn_blocking(move || run(&s, &id, change, model.as_deref()))
        .await
        .unwrap_or_else(|_| unavailable())
}

fn run(
    s: &GatewayState,
    id: &str,
    change: Option<ChangeRequest>,
    preferred: Option<&str>,
) -> Response {
    let conflict = || error(StatusCode::CONFLICT, "magpie-preview-changed");
    let Ok(_wiring) = s.agents_io.lock() else {
        return unavailable();
    };
    let (Some(paths), Some(root)) = (s.agents_paths(), s.magpie_config_root()) else {
        return unavailable();
    };
    let row = {
        let Ok(reg) = s.client_connections.read() else {
            return unavailable();
        };
        if matches!(reg.mode, Mode::Unavailable) {
            return unavailable();
        }
        let Some(row) = reg.connections.get(id).filter(|r| r.kind == "generic") else {
            return error(StatusCode::NOT_FOUND, "client-connection-not-found");
        };
        if let Some(c) = &change {
            if c.expected_revision != row.revision {
                return conflict();
            }
            match c.action {
                Change::Add | Change::Refresh
                    if row.active_at(crate::upstream::unix_now() as i64)
                        && !row.archived
                        && c.secret
                            .as_deref()
                            .and_then(|k| reg.by_hash.get(&verifier(k)))
                            == Some(&row.id) => {}
                Change::Remove if c.secret.is_none() => {}
                Change::Repair | Change::Undo
                    if c.secret.is_none()
                        && c.model.is_some()
                        && !row.archived
                        && row.active_at(crate::upstream::unix_now() as i64) => {}
                _ => return conflict(),
            }
        }
        row.clone()
    };
    // Never block undo when a caller is disabled, its limit is reached, or the
    // directory changes. The owned file entry is authoritative for removal.
    let model = if change.as_ref().is_some_and(|c| c.action != Change::Add) {
        None
    } else if let Some(preferred) = preferred {
        let Some(model) = recommend::setup_model(s, id, Some(preferred)) else {
            return conflict();
        };
        Some(model)
    } else if row.allowed_models.as_ref().is_some_and(|v| v.len() > 1) {
        recommend::setup_model(s, id, None)
    } else {
        None
    };
    let target = Target {
        config_root: root,
        state_dir: &paths.state_dir,
        client_id: id,
        port: s.port(),
        model: model
            .as_deref()
            .or_else(|| row.allowed_models.as_ref()?.first().map(String::as_str))
            .unwrap_or(crate::AUTO_MODEL),
    };
    let result = inspect_or_apply(s, &row, target, change, preferred);
    match result {
        Ok(value) => ([("cache-control", "no-store")], Json(value)).into_response(),
        Err(e) if e.kind() == ErrorKind::AlreadyExists => conflict(),
        Err(_) => error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "magpie-config-unavailable",
        ),
    }
}

fn inspect_or_apply(
    state: &GatewayState,
    row: &ClientConnection,
    target: Target<'_>,
    change: Option<ChangeRequest>,
    preferred: Option<&str>,
) -> std::io::Result<serde_json::Value> {
    let accepts = |reg: &Registry, key: &str| reg.by_hash.get(&verifier(key)) == Some(&row.id);
    let (preview, binding) = target.inspect(|key| {
        state
            .client_connections
            .read()
            .is_ok_and(|reg| accepts(&reg, key))
    })?;
    if let Some(c) = &change {
        if c.action == Change::Remove {
            target.apply(Action::Remove, &c.fingerprint, None)?;
            return Ok(json!({"action":c.action}));
        }
    }
    let recovery =
        binding.map(|b| recovery_options(state, row, &preview, b, target.port, preferred));
    let Some(c) = change else {
        return Ok(json!({
            "preview":preview, "revision":row.revision, "free_only":row.free_only,
            "expires_at":row.expires_at,"recovery":recovery
        }));
    };
    // Serialize the commit with pause, rotation and scope changes. All route
    // and ledger lookups have finished before this guard.
    let reg = state.client_connections.read().map_err(|_| changed())?;
    let current = reg.connections.get(&row.id).ok_or_else(changed)?;
    if matches!(reg.mode, Mode::Unavailable)
        || current.archived
        || current.revision != row.revision
        || !current.active_at(crate::upstream::unix_now() as i64)
    {
        return Err(changed());
    }
    if c.action == Change::Add {
        let secret = c
            .secret
            .as_deref()
            .filter(|key| accepts(&reg, key))
            .ok_or_else(changed)?;
        target.apply(Action::Add, &c.fingerprint, Some(secret))?;
        return Ok(json!({"action":c.action}));
    }
    let options = recovery.ok_or_else(changed)?;
    let choice = options
        .options
        .iter()
        .chain(options.refresh.iter())
        .find(|o| {
            Some(&o.model) == c.model.as_ref()
                && o.action == c.action
                && o.fingerprint == c.fingerprint
        })
        .ok_or_else(changed)?;
    let target = Target {
        model: &choice.model,
        ..target
    };
    target.repair(
        &preview.fingerprint,
        c.action == Change::Undo,
        c.secret.as_deref(),
        |key| accepts(&reg, key),
    )?;
    Ok(json!({"action":c.action,"model":choice.model}))
}

fn changed() -> std::io::Error {
    std::io::Error::from(ErrorKind::AlreadyExists)
}

#[derive(Serialize)]
struct OptionPreview {
    action: Change,
    model: String,
    kind: manifest::schema::ProviderKind,
    provider: String,
    fingerprint: String,
}
#[derive(Serialize)]
struct Recovery {
    base: String,
    block: Option<&'static str>,
    current_available: bool,
    undo_blocked: bool,
    options: Vec<OptionPreview>,
    refresh: Option<OptionPreview>,
}

fn recovery_options(
    s: &GatewayState,
    row: &ClientConnection,
    p: &Preview,
    binding: Binding,
    port: u16,
    preferred: Option<&str>,
) -> Recovery {
    let mut menu = Recovery {
        base: format!("http://127.0.0.1:{port}/v1"),
        block: None,
        current_available: false,
        undo_blocked: false,
        options: vec![],
        refresh: None,
    };
    let lookup = |model: Option<&str>| {
        recommend::suggest(s, &row.id, false, model).and_then(|a| {
            if a.app.revision != row.revision {
                Err("magpie-preview-changed")
            } else {
                Ok(a)
            }
        })
    };
    let advice = match lookup(None) {
        Ok(a) => a,
        Err(reason) => {
            menu.block = Some(reason);
            return menu;
        }
    };
    let exact = |model: &str| {
        if model == crate::AUTO_MODEL && row.allowed_models.is_none() {
            return advice.choices.first().cloned();
        }
        lookup(Some(model))
            .ok()
            .filter(|a| a.budget.revision == advice.budget.revision)
            .and_then(|a| a.choices.into_iter().find(|c| c.model == model))
    };
    let option = |action: Change, model: &str, c: &crate::route_plan::Candidate| {
        // A port move, budget edit, changed cost class, different provider,
        // foreign JSON edit or rotated grant invalidates the specific preview.
        let signature = json!([
            "magpie-change-v1",
            p.fingerprint,
            row.id,
            row.revision,
            port,
            advice.budget.revision,
            action,
            model,
            c.manifest.id,
            c.manifest.kind
        ]);
        OptionPreview {
            action,
            model: model.into(),
            kind: c.manifest.kind,
            provider: c.manifest.id.clone(),
            fingerprint: verifier(&signature.to_string()),
        }
    };
    if !binding.matches_key {
        menu.block = Some("magpie-key-changed");
        // Only the one-time issuance sheet has the new key. Bind it to the
        // original model where possible, otherwise preview a permitted choice.
        let model = preferred.unwrap_or(&p.model);
        if let Some(c) = exact(model) {
            menu.refresh = Some(option(Change::Refresh, model, &c));
        } else if preferred.is_none() {
            if let Some(c) = advice.choices.first() {
                menu.refresh = Some(option(Change::Refresh, &c.model, c));
            }
        }
        return menu;
    }
    if let Some(c) = exact(&p.model) {
        menu.current_available = true;
        if p.base != menu.base {
            menu.options.push(option(Change::Repair, &p.model, &c));
        }
    }
    for c in &advice.choices {
        if c.model != p.model && binding.previous_model.as_deref() != Some(&c.model) {
            menu.options.push(option(Change::Repair, &c.model, c));
        }
    }
    if let Some(previous) = binding.previous_model {
        if let Some(c) = exact(&previous) {
            menu.options.push(option(Change::Undo, &previous, &c));
        } else {
            menu.undo_blocked = true;
        }
    }
    menu
}
