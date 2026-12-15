use super::*;
use agents::magpie::{Action, Target};
use axum::body::Bytes;
use std::io::ErrorKind;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ChangeRequest {
    action: Action,
    expected_revision: i64,
    fingerprint: String,
    secret: Option<String>,
}

pub(super) async fn preview(
    State(s): State<Arc<GatewayState>>,
    Path(id): Path<String>,
) -> Response {
    handle(s, id, None).await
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
    handle(s, id, Some(change)).await
}

async fn handle(s: Arc<GatewayState>, id: String, change: Option<ChangeRequest>) -> Response {
    tokio::task::spawn_blocking(move || run(&s, &id, change))
        .await
        .unwrap_or_else(|_| unavailable())
}

fn run(s: &GatewayState, id: &str, change: Option<ChangeRequest>) -> Response {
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
                Action::Add
                    if row.active_at(crate::upstream::unix_now() as i64)
                        && !row.archived
                        && c.secret
                            .as_deref()
                            .and_then(|k| reg.by_hash.get(&verifier(k)))
                            == Some(&row.id) => {}
                Action::Remove if c.secret.is_none() => {}
                _ => return conflict(),
            }
        }
        row.clone()
    };
    let target = Target {
        config_root: root,
        state_dir: &paths.state_dir,
        client_id: id,
        port: s.port(),
        model: row
            .allowed_models
            .as_ref()
            .and_then(|v| v.first())
            .map_or("aubridge", String::as_str),
    };
    let result = if let Some(c) = change {
        target
            .apply(c.action, &c.fingerprint, c.secret.as_deref())
            .map(|()| json!({"action":c.action}))
    } else {
        target.preview().map(|p|json!({"preview":p,"revision":row.revision,"free_only":row.free_only,"expires_at":row.expires_at}))
    };
    match result {
        Ok(value) => ([("cache-control", "no-store")], Json(value)).into_response(),
        Err(e) if e.kind() == ErrorKind::AlreadyExists => conflict(),
        Err(_) => error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "magpie-config-unavailable",
        ),
    }
}
