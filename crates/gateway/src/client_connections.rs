//! Local inference grants. The ledger owns durable revisions and verifiers.
//! Admissions read a snapshot, never the store or a user-supplied identity label.

use std::collections::BTreeMap;
use std::sync::Arc;

use axum::extract::{Path, Request, State};
use axum::http::StatusCode;
use axum::middleware::{from_fn_with_state, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use ledger::{ClientConnection, ClientConnectionError, ClientConnectionRecord, Ledger};
use serde::Deserialize;
use serde_json::json;

use crate::state::GatewayState;

mod budget;
mod migration;

const SECRET_PREFIX: &str = "abk1_";

pub(crate) struct InferenceCaller {
    pub(crate) agent: String,
    pub(crate) client_id: Option<String>,
}

#[derive(Default)]
enum Mode {
    #[default]
    Compat,
    Registered,
    Unavailable,
}

#[derive(Default)]
pub(crate) struct Registry {
    mode: Mode,
    connections: BTreeMap<String, ClientConnection>,
    by_hash: BTreeMap<String, String>,
}

impl Registry {
    pub(crate) fn load(ledger: &Ledger) -> Self {
        let mode = match ledger.client_mode().as_deref() {
            Ok("registered") => Mode::Registered,
            Ok("compat") => Mode::Compat,
            _ => Mode::Unavailable,
        };
        let mut registry = Self {
            mode,
            ..Self::default()
        };
        match ledger.client_records() {
            Ok(records) => {
                for ClientConnectionRecord {
                    connection,
                    secret_hash,
                } in records
                {
                    if !identifier(&connection.id)
                        || !matches!(
                            connection.kind.as_str(),
                            "generic" | "claude-code" | "opencode" | "codex" | "gemini"
                        )
                        || (connection.disabled_at.is_none() != secret_hash.is_some())
                        || secret_hash.as_ref().is_some_and(|v| {
                            v.len() != 64 || !v.bytes().all(|c| c.is_ascii_hexdigit())
                        })
                    {
                        registry.mode = Mode::Unavailable;
                        break;
                    }
                    if let Some(hash) = secret_hash {
                        registry.by_hash.insert(hash, connection.id.clone());
                    }
                    registry
                        .connections
                        .insert(connection.id.clone(), connection);
                }
            }
            Err(_) => registry.mode = Mode::Unavailable,
        }
        registry
    }

    pub(crate) fn allows_legacy(&self) -> bool {
        matches!(self.mode, Mode::Compat)
    }

    fn publish(&mut self, connection: ClientConnection, hash: Option<String>) {
        self.by_hash.retain(|_, id| id != &connection.id);
        if let Some(hash) = hash {
            self.by_hash.insert(hash, connection.id.clone());
        }
        self.connections.insert(connection.id.clone(), connection);
    }
}

impl GatewayState {
    pub(crate) fn active_client_count(&self) -> Option<usize> {
        let registry = self.client_connections.read().ok()?;
        if matches!(registry.mode, Mode::Unavailable) {
            return None;
        }
        Some(
            registry
                .connections
                .values()
                .filter(|c| c.disabled_at.is_none())
                .count(),
        )
    }

    pub(crate) fn client_free_only(&self, id: &str, require_active: bool) -> Option<bool> {
        let registry = self.client_connections.read().ok()?;
        if matches!(registry.mode, Mode::Unavailable) {
            return None;
        }
        let connection = registry.connections.get(id)?;
        if require_active && connection.disabled_at.is_some() {
            return None;
        }
        Some(connection.free_only)
    }

    pub(crate) fn managed_connection_for(&self, kind: &str) -> Option<ClientConnection> {
        let registry = self.client_connections.read().ok()?;
        registry
            .connections
            .values()
            .find(|c| c.kind == kind && kind != "generic")
            .cloned()
    }

    pub(crate) fn active_managed_key(&self, kind: &str, key: &str) -> bool {
        self.inference_caller(Some(key))
            .is_some_and(|caller| caller.client_id.is_some() && caller.agent == kind)
    }

    /// Caller already holds agents_io. A failed read may not authorize a legacy rewrite.
    pub(crate) fn has_managed_client_locked(&self, kind: &str) -> bool {
        let Some(store) = &self.ledger else {
            return false;
        };
        if self.managed_connection_for(kind).is_some() {
            return true;
        }
        store
            .lock()
            .ok()
            .and_then(|db| db.pending_client_migrations().ok())
            .is_none_or(|pending| pending.iter().any(|p| p.kind == kind))
    }

    pub(crate) fn inference_caller(&self, key: Option<&str>) -> Option<InferenceCaller> {
        let key = key?;
        if self.is_valid_admin_key(Some(key)) {
            return None;
        }
        let registry = self.client_connections.read().ok()?;
        if matches!(registry.mode, Mode::Unavailable) {
            return None;
        }
        if let Some(encoded) = key.strip_prefix(SECRET_PREFIX) {
            if encoded.len() != 64 || !encoded.bytes().all(|c| c.is_ascii_hexdigit()) {
                return None;
            }
            let id = registry.by_hash.get(&verifier(key))?;
            let connection = registry.connections.get(id)?;
            let agent = if connection.kind == "generic" {
                "external-app"
            } else {
                &connection.kind
            };
            return Some(InferenceCaller {
                agent: agent.to_owned(),
                client_id: Some(id.clone()),
            });
        }
        let agent = if key == self.desktop_test_token() {
            "ui-test".to_owned()
        } else if registry.allows_legacy() {
            let legacy = self.token_key();
            if key == legacy {
                "-".into()
            } else {
                let suffix = key.strip_prefix(&legacy)?.strip_prefix('-')?;
                if suffix.is_empty() || suffix == "admin" {
                    return None;
                }
                if identifier(suffix) {
                    suffix.into()
                } else {
                    "legacy".into()
                }
            }
        } else {
            return None;
        };
        Some(InferenceCaller {
            agent,
            client_id: None,
        })
    }
}

fn verifier(key: &str) -> String {
    credentials::quota::subject_tag("client-connection-v1", key)
}

fn identifier(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

pub(crate) fn routes(state: Arc<GatewayState>) -> Router {
    Router::new()
        .route("/admin/client-connections", get(list).post(create))
        .route(
            "/admin/client-connections/migration",
            get(migration::preview),
        )
        .route(
            "/admin/client-connections/migration/{id}",
            post(migration::migrate),
        )
        .route("/admin/client-connections/mode", post(migration::cutover))
        .route("/admin/client-connections/{id}/disable", post(disable))
        .route("/admin/client-connections/{id}/rotate", post(rotate))
        .route(
            "/admin/client-connections/{id}/cost-scope",
            post(set_cost_scope),
        )
        .route(
            "/admin/client-connections/{id}/budget",
            get(budget::read).post(budget::update),
        )
        .route(
            "/admin/providers/zhipu/price",
            post(crate::zhipu_price::admin),
        )
        .route_layer(from_fn_with_state(state.clone(), require_admin))
        .with_state(state)
}

async fn require_admin(
    State(state): State<Arc<GatewayState>>,
    req: Request,
    next: Next,
) -> Response {
    if !state.is_valid_admin_key(crate::security::caller_key(req.headers()).as_deref()) {
        return crate::unauthorized();
    }
    next.run(req).await
}

fn error(status: StatusCode, code: &'static str) -> Response {
    (status, Json(json!({ "code": code, "error": code }))).into_response()
}

fn unavailable() -> Response {
    error(
        StatusCode::SERVICE_UNAVAILABLE,
        "client-registry-unavailable",
    )
}

async fn list(State(state): State<Arc<GatewayState>>) -> Response {
    let (mode, connections) = {
        let Ok(registry) = state.client_connections.read() else {
            return unavailable();
        };
        let mode = match registry.mode {
            Mode::Compat => "compat",
            Mode::Registered => "registered",
            Mode::Unavailable => return unavailable(),
        };
        (
            mode,
            registry.connections.values().cloned().collect::<Vec<_>>(),
        )
    };
    if state.ledger.is_none() {
        return unavailable();
    }
    let address_change = state.previous_port.map(|previous_port| {
        json!({
            "previous": format!("http://127.0.0.1:{previous_port}/v1"),
            "current": format!("http://127.0.0.1:{}/v1", state.port()),
        })
    });
    // Never hold the admission registry while reading SQLite. A history failure
    // leaves the grants manageable and must not look like an empty history.
    let (latest, budgets) = tokio::task::spawn_blocking(move || {
        let db = state.ledger.as_ref()?.lock().ok()?;
        Some((
            db.latest_client_receipts().ok(),
            db.client_budgets(crate::upstream::unix_now()).ok(),
        ))
    })
    .await
    .ok()
    .flatten()
    .unwrap_or_default();
    (
        [("cache-control", "no-store")],
        Json(json!({
            "mode": mode,
            "connections": connections,
            "latest_receipts": latest,
            "budgets": budgets,
            "address_change": address_change,
        })),
    )
        .into_response()
}

#[derive(Deserialize)]
struct Create {
    id: String,
    name: String,
}

#[derive(Deserialize)]
struct Revision {
    expected_revision: i64,
}

#[derive(Deserialize)]
struct CostScopeEdit {
    expected_revision: i64,
    free_only: bool,
}

enum Change {
    Create(Create),
    Disable(String, i64),
    Rotate(String, i64),
    CostScope(String, CostScopeEdit),
}

async fn create(State(state): State<Arc<GatewayState>>, Json(input): Json<Create>) -> Response {
    let name = input.name.trim();
    if !identifier(&input.id)
        || name.is_empty()
        || name.chars().count() > 80
        || input.name.chars().any(char::is_control)
    {
        return error(StatusCode::BAD_REQUEST, "invalid-client-connection");
    }
    run_change(
        state,
        Change::Create(Create {
            id: input.id,
            name: name.to_owned(),
        }),
    )
    .await
}

async fn disable(
    State(state): State<Arc<GatewayState>>,
    Path(id): Path<String>,
    Json(input): Json<Revision>,
) -> Response {
    run_change(state, Change::Disable(id, input.expected_revision)).await
}

async fn rotate(
    State(state): State<Arc<GatewayState>>,
    Path(id): Path<String>,
    Json(input): Json<Revision>,
) -> Response {
    run_change(state, Change::Rotate(id, input.expected_revision)).await
}

async fn set_cost_scope(
    State(state): State<Arc<GatewayState>>,
    Path(id): Path<String>,
    Json(edit): Json<CostScopeEdit>,
) -> Response {
    run_change(state, Change::CostScope(id, edit)).await
}

async fn run_change(state: Arc<GatewayState>, action: Change) -> Response {
    tokio::task::spawn_blocking(move || change(&state, action))
        .await
        .unwrap_or_else(|_| unavailable())
}

fn change(state: &GatewayState, change: Change) -> Response {
    let Ok(_wiring) = state.agents_io.lock() else {
        return unavailable();
    };
    let create = matches!(change, Change::Create(_));
    let update_scope = matches!(change, Change::CostScope(..));
    let secret = if matches!(change, Change::Create(..) | Change::Rotate(..)) {
        match crate::runtime::random_token() {
            Ok(random) => Some(format!("{SECRET_PREFIX}{random}")),
            Err(_) => return unavailable(),
        }
    } else {
        None
    };
    let hash = secret.as_deref().map(verifier);
    let now = crate::upstream::unix_now() as i64;
    let Some(store) = &state.ledger else {
        return unavailable();
    };
    // A long analytics query may own the SQLite connection. Existing grants
    // stay usable while this management request waits for it.
    let Ok(mut ledger) = store.lock() else {
        return unavailable();
    };
    // Keep a durable mutation and its published snapshot in the same admission order.
    let Ok(mut registry) = state.client_connections.write() else {
        return unavailable();
    };
    if matches!(registry.mode, Mode::Unavailable) {
        return unavailable();
    }
    if let Change::Rotate(id, _) = &change {
        if registry
            .connections
            .get(id)
            .is_some_and(|c| c.kind != "generic")
        {
            return error(StatusCode::CONFLICT, "managed-client-requires-wiring");
        }
    }
    let result = match change {
        Change::Create(input) => ledger.create_client(
            &input.id,
            &input.name,
            hash.as_deref().expect("create verifier"),
            now,
        ),
        Change::Rotate(id, revision) | Change::Disable(id, revision) => {
            ledger.mutate_client(&id, revision, hash.as_deref(), now)
        }
        Change::CostScope(id, edit) => {
            ledger.set_client_cost_scope(&id, edit.expected_revision, edit.free_only)
        }
    };
    match result {
        Ok(connection) => {
            if update_scope {
                registry
                    .connections
                    .insert(connection.id.clone(), connection.clone());
            } else {
                registry.publish(connection.clone(), hash);
            }
            let mut body = json!({ "connection": connection });
            if let Some(secret) = secret {
                body["secret"] = secret.into();
            }
            (
                if create {
                    StatusCode::CREATED
                } else {
                    StatusCode::OK
                },
                [("cache-control", "no-store")],
                Json(body),
            )
                .into_response()
        }
        Err(ClientConnectionError::NotFound) => {
            error(StatusCode::NOT_FOUND, "client-connection-not-found")
        }
        Err(ClientConnectionError::Conflict) => {
            error(StatusCode::CONFLICT, "client-connection-conflict")
        }
        Err(ClientConnectionError::Storage(_)) => {
            // Commit outcome may be indeterminate. Recover only from a readable durable snapshot.
            *registry = Registry::load(&ledger);
            unavailable()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::to_bytes;
    use serde_json::Value;

    #[tokio::test]
    async fn registered_grants_keep_admin_probe_and_application_credentials_separate() {
        let state = Arc::new(
            GatewayState::from_manifests(BTreeMap::new(), "aubridge")
                .with_admin_token("separate-management-secret".into())
                .with_ledger(Ledger::open_personal(":memory:").unwrap()),
        );
        assert!(state.registered_only());
        for key in [
            "aubridge",
            "aubridge-arbitrary",
            "aubridge-ui-test",
            "aubridge-admin",
            "separate-management-secret",
        ] {
            assert!(!state.is_valid_key(Some(key)));
        }
        let probe = state
            .inference_caller(Some(state.desktop_test_token()))
            .unwrap();
        assert_eq!(probe.agent, "ui-test");
        assert_eq!(probe.client_id, None);
        assert!(!state.is_valid_admin_key(Some(state.desktop_test_token())));

        let id = "duplicate-name";
        let response = change(
            &state,
            Change::Create(Create {
                id: id.into(),
                name: "客户端".into(),
            }),
        );
        assert_eq!(response.status(), StatusCode::CREATED);
        assert_eq!(response.headers()["cache-control"], "no-store");
        let bytes = to_bytes(response.into_body(), 2048).await.unwrap();
        let issued: Value = serde_json::from_slice(&bytes).unwrap();
        let secret = issued["secret"].as_str().unwrap();
        let caller = state.inference_caller(Some(secret)).unwrap();
        assert_eq!(caller.client_id.as_deref(), Some(id));
        assert_eq!(caller.agent, "external-app");
        assert!(!state.is_valid_admin_key(Some(secret)));

        let listing = list(State(state.clone())).await;
        let raw = to_bytes(listing.into_body(), 4096).await.unwrap();
        let text = std::str::from_utf8(&raw).unwrap();
        assert!(text.contains(id));
        assert!(!text.contains(secret));
        assert!(!text.contains(&verifier(secret)));
        assert!(!text.contains("separate-management-secret"));

        let outcomes = std::thread::scope(|scope| {
            let rotate = scope.spawn(|| change(&state, Change::Rotate(id.into(), 1)).status());
            let disable = scope.spawn(|| change(&state, Change::Disable(id.into(), 1)).status());
            [rotate.join().unwrap(), disable.join().unwrap()]
        });
        assert!(outcomes.contains(&StatusCode::OK));
        assert!(outcomes.contains(&StatusCode::CONFLICT));
        assert!(!state.is_valid_key(Some(secret)));
    }
}
