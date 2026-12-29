//! Local inference grants. The ledger owns durable revisions and verifiers.
//! Admissions read a snapshot, never the store or a user-supplied identity label.

use std::collections::BTreeMap;
use std::sync::Arc;

use axum::extract::{Path, Query, Request, State};
use axum::http::StatusCode;
use axum::middleware::{from_fn_with_state, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use ledger::{ClientConnection, ClientConnectionError, ClientConnectionRecord, Ledger};
use serde::Deserialize;
use serde_json::json;

use crate::state::GatewayState;

mod batch;
mod budget;
pub(crate) mod changes;
pub(crate) mod evidence;
mod installed;
mod magpie;
mod migration;
pub(crate) mod recommend;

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
    /// The work-config handler owns agents_io. The database commit precedes publication.
    pub(crate) fn issue_restored_app(
        &self,
        app: &credentials::work_config_backup::ManualApp,
    ) -> Result<serde_json::Value, String> {
        if !app.valid() || app.disabled {
            return Err("原应用已停用或信息无效，不会签发凭据".into());
        }
        if app
            .expires_at
            .is_some_and(|deadline| deadline <= crate::upstream::unix_now() as i64)
        {
            return Err("原应用 Key 已到期，请在应用页创建新连接".into());
        }
        let secret = format!(
            "{SECRET_PREFIX}{}",
            crate::runtime::random_token().map_err(|_| "无法生成应用凭据")?
        );
        let hash = verifier(&secret);
        let mut ledger = self
            .ledger
            .as_ref()
            .ok_or("应用账本不可用")?
            .lock()
            .map_err(|_| "应用账本不可用")?;
        let mut registry = self
            .client_connections
            .write()
            .map_err(|_| "应用连接不可用")?;
        if matches!(registry.mode, Mode::Unavailable) {
            return Err("本机应用状态不可用".into());
        }
        if registry.connections.contains_key(&app.id) {
            return Err("本机已有相同编号的连接，请在应用页核对，不会覆盖或重新签发".into());
        }
        let connection = ledger
            .create_protected_client(app, &hash, crate::upstream::unix_now() as i64)
            .map_err(|_| "未能连同原限额保存本机连接，没有签发凭据")?;
        registry.publish(connection.clone(), Some(hash));
        Ok(json!({"connection":connection,"secret":secret}))
    }
    pub(crate) fn model_permitted(&self, client: Option<&str>, model: &str) -> bool {
        let Some(id) = client else { return true };
        let Ok(r) = self.client_connections.read() else {
            return false;
        };
        let Some(c) = r.connections.get(id) else {
            return false;
        };
        !matches!(r.mode, Mode::Unavailable)
            && c.active_at(crate::upstream::unix_now() as i64)
            && c.allowed_models.as_ref().is_none_or(|list| {
                list.iter().any(|m| m == model) && self.group_of(model).is_none()
            })
    }
    pub(crate) fn listed_client_models(&self, headers: &axum::http::HeaderMap) -> Vec<String> {
        let client = crate::diagnostics::client_id(headers);
        self.models()
            .into_iter()
            .filter(|m| self.model_permitted(client, m))
            .collect()
    }

    pub(crate) fn active_client_count(&self) -> Option<usize> {
        let registry = self.client_connections.read().ok()?;
        if matches!(registry.mode, Mode::Unavailable) {
            return None;
        }
        let now = crate::upstream::unix_now() as i64;
        Some(
            registry
                .connections
                .values()
                .filter(|c| c.active_at(now))
                .count(),
        )
    }

    pub(crate) fn client_free_only(&self, id: &str, require_active: bool) -> Option<bool> {
        let registry = self.client_connections.read().ok()?;
        if matches!(registry.mode, Mode::Unavailable) {
            return None;
        }
        let connection = registry.connections.get(id)?;
        if require_active && !connection.active_at(crate::upstream::unix_now() as i64) {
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
            if !connection.active_at(crate::upstream::unix_now() as i64) {
                return None;
            }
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
        .route("/admin/agents/installed", get(installed::list))
        .route("/admin/agents/{id}/connect", post(installed::connect))
        .route("/admin/client-connections", get(list).post(create))
        .route("/admin/model-changes", get(changes::list))
        .route(
            "/admin/client-connections/migration",
            get(migration::preview),
        )
        .route(
            "/admin/client-connections/migration/{id}",
            post(migration::migrate),
        )
        .route(
            "/admin/client-connections/apply-profile",
            post(batch::apply),
        )
        .route(
            "/admin/client-connections/{id}/magpie",
            get(magpie::preview).post(magpie::apply),
        )
        .route("/admin/client-connections/mode", post(migration::cutover))
        .route("/admin/client-connections/{id}/disable", post(disable))
        .route("/admin/client-connections/{id}/pause", post(pause))
        .route("/admin/client-connections/{id}/rotate", post(rotate))
        .route(
            "/admin/client-connections/{id}/copy-protection",
            post(copy_protection),
        )
        .route("/admin/client-connections/{id}/rename", post(rename))
        .route("/admin/client-connections/{id}/archive", post(archive))
        .route("/admin/client-connections/{id}/models", post(model_scope))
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
        .route(
            "/admin/client-connections/{id}/recommendations",
            get(recommend::list),
        )
        .route(
            "/admin/client-connections/{id}/model-check",
            post(recommend::prepare),
        )
        .route(
            "/admin/client-connections/{id}/model-evidence",
            get(evidence::read),
        )
        .route_layer(from_fn_with_state(state.clone(), require_admin))
        .route("/v1/aubridge/verify-model", post(recommend::verify))
        .route("/v1/aubridge/connection", get(inspect_caller))
        .with_state(state)
}

async fn inspect_caller(
    State(state): State<Arc<GatewayState>>,
    headers: axum::http::HeaderMap,
) -> Response {
    // The outer gateway guard supplies this identity only for a live registered grant.
    let Some(id) = crate::diagnostics::client_id(&headers) else {
        return crate::unauthorized();
    };
    (
        [("cache-control", "no-store")],
        Json(json!({"client_id": id, "models": state.listed_client_models(&headers)})),
    )
        .into_response()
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

#[derive(Default, Deserialize)]
struct ListOptions {
    #[serde(default)]
    calendar: bool,
}

async fn list(
    State(state): State<Arc<GatewayState>>,
    Query(options): Query<ListOptions>,
) -> Response {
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
    let literal_models = state.literal_models();
    let address_change = state.previous_port.map(|previous_port| {
        json!({
            "previous": format!("http://127.0.0.1:{previous_port}/v1"),
            "current": format!("http://127.0.0.1:{}/v1", state.port()),
        })
    });
    // Never hold the admission registry while reading SQLite. A history failure
    // leaves the grants manageable and must not look like an empty history.
    let (latest, budgets, calendar) = tokio::task::spawn_blocking(move || {
        let db = state.ledger.as_ref()?.lock().ok()?;
        let now = crate::upstream::unix_now();
        Some((
            db.latest_client_receipts().ok(),
            db.client_budgets(now).ok(),
            options
                .calendar
                .then(|| db.local_application_usage(now).ok())
                .flatten(),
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
            "literal_models": literal_models,
            "connections": connections,
            "latest_receipts": latest,
            "budgets": budgets,
            "calendar_usage": calendar,
            "address_change": address_change,
        })),
    )
        .into_response()
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Create {
    id: String,
    name: String,
    lifetime_days: Option<u8>,
    initial_daily_calls: Option<u64>,
    initial_daily_token_limit: Option<u64>,
    // The full policy and the original day-only fields are mutually exclusive.
    initial_policy: Option<Box<manifest::client_budget::Policy>>,
    #[serde(default)]
    free_only: bool,
    allowed_models: Option<Vec<String>>,
}

impl Create {
    fn policy(&self) -> manifest::client_budget::Policy {
        if let Some(policy) = &self.initial_policy {
            return policy.as_ref().clone();
        }
        manifest::client_budget::Policy {
            daily_calls: self.initial_daily_calls,
            daily_tokens: self.initial_daily_token_limit,
            stop_at_tokens: self.initial_daily_token_limit.is_some(),
            ..Default::default()
        }
    }
}

#[derive(Deserialize)]
struct Revision {
    expected_revision: i64,
}

#[derive(Deserialize)]
struct Rotation {
    expected_revision: i64,
    expected_budget_revision: Option<u64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CopyProtection {
    id: String,
    name: String,
    expected_revision: i64,
    expected_budget_revision: u64,
}

#[derive(Deserialize)]
struct CostScopeEdit {
    expected_revision: i64,
    free_only: bool,
}

enum Change {
    Create(Create),
    Copy(String, CopyProtection),
    Archive(String, i64, bool),
    Models(String, i64, Option<Vec<String>>),
    Rename(String, i64, String),
    Disable(String, i64),
    Pause(String, i64, bool),
    Rotate(String, Rotation),
    CostScope(String, CostScopeEdit),
}

async fn create(State(state): State<Arc<GatewayState>>, Json(input): Json<Create>) -> Response {
    let name = input.name.trim();
    if !identifier(&input.id)
        || name.is_empty()
        || name.chars().count() > 80
        || input.name.chars().any(char::is_control)
        || !matches!(input.lifetime_days, None | Some(1 | 7))
        || (input.initial_policy.is_some()
            && (input.initial_daily_calls.is_some() || input.initial_daily_token_limit.is_some()))
        || !input.policy().valid()
    {
        return error(StatusCode::BAD_REQUEST, "invalid-client-connection");
    }
    if let Err(code) = validate_models(&state, input.allowed_models.as_deref()) {
        return error(StatusCode::BAD_REQUEST, code);
    }
    run_change(
        state,
        Change::Create(Create {
            name: name.to_owned(),
            ..input
        }),
    )
    .await
}

async fn copy_protection(
    State(state): State<Arc<GatewayState>>,
    Path(source): Path<String>,
    Json(mut input): Json<CopyProtection>,
) -> Response {
    let name = input.name.trim();
    if !identifier(&source)
        || !identifier(&input.id)
        || source == input.id
        || name.is_empty()
        || name.chars().count() > 80
        || input.name.chars().any(char::is_control)
    {
        return error(StatusCode::BAD_REQUEST, "invalid-client-connection");
    }
    input.name = name.to_owned();
    run_change(state, Change::Copy(source, input)).await
}

#[derive(Deserialize)]
struct Rename {
    expected_revision: i64,
    name: String,
}
async fn rename(
    State(state): State<Arc<GatewayState>>,
    Path(id): Path<String>,
    Json(input): Json<Rename>,
) -> Response {
    let name = input.name.trim();
    if name.is_empty() || name.chars().count() > 80 || input.name.contains(char::is_control) {
        return error(StatusCode::BAD_REQUEST, "invalid-client-name");
    }
    run_change(
        state,
        Change::Rename(id, input.expected_revision, name.to_owned()),
    )
    .await
}

#[derive(Deserialize)]
struct ArchiveEdit {
    expected_revision: i64,
    archived: bool,
}
async fn archive(
    State(s): State<Arc<GatewayState>>,
    Path(id): Path<String>,
    Json(v): Json<ArchiveEdit>,
) -> Response {
    run_change(s, Change::Archive(id, v.expected_revision, v.archived)).await
}
#[derive(Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case", deny_unknown_fields)]
enum ModelEdit {
    All {
        expected_revision: i64,
    },
    Selected {
        expected_revision: i64,
        models: Vec<String>,
    },
}
async fn model_scope(
    State(s): State<Arc<GatewayState>>,
    Path(id): Path<String>,
    Json(v): Json<ModelEdit>,
) -> Response {
    let (rev, list) = match v {
        ModelEdit::All { expected_revision } => (expected_revision, None),
        ModelEdit::Selected {
            expected_revision,
            models,
        } => (expected_revision, Some(models)),
    };
    if let Err(code) = validate_models(&s, list.as_deref()) {
        return error(StatusCode::BAD_REQUEST, code);
    }
    run_change(s, Change::Models(id, rev, list)).await
}

fn validate_models(s: &GatewayState, list: Option<&[String]>) -> Result<(), &'static str> {
    if !manifest::client_budget::valid_models(list) {
        return Err("invalid-model-scope");
    }
    if let Some(v) = list {
        let known = s.literal_models();
        if v.iter()
            .any(|m| !known.contains(m) || s.group_of(m).is_some())
        {
            return Err("unknown-literal-model");
        }
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PauseEdit {
    expected_revision: i64,
    paused: bool,
}

async fn pause(
    State(state): State<Arc<GatewayState>>,
    Path(id): Path<String>,
    Json(edit): Json<PauseEdit>,
) -> Response {
    run_change(
        state,
        Change::Pause(id, edit.expected_revision, edit.paused),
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
    Json(input): Json<Rotation>,
) -> Response {
    run_change(state, Change::Rotate(id, input)).await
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
    let create = matches!(change, Change::Create(_) | Change::Copy(..));
    let metadata_only = matches!(
        change,
        Change::CostScope(..)
            | Change::Rename(..)
            | Change::Models(..)
            | Change::Archive(..)
            | Change::Pause(..)
    );
    let secret = if create || matches!(change, Change::Rotate(..)) {
        match crate::runtime::random_token() {
            Ok(random) => Some(format!("{SECRET_PREFIX}{random}")),
            Err(_) => return unavailable(),
        }
    } else {
        None
    };
    let hash = secret.as_deref().map(verifier);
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
    let now = crate::upstream::unix_now() as i64;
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
        Change::Copy(source, input) => ledger.copy_client_protection(
            ledger::CopyClientProtection {
                source_id: &source,
                source_revision: input.expected_revision,
                source_budget_revision: input.expected_budget_revision,
                target_id: &input.id,
                target_name: &input.name,
                target_hash: hash.as_deref().expect("copy verifier"),
            },
            None,
        ),
        Change::Create(input) => ledger.create_protected_client(
            &manifest::client_budget::ManualApp {
                policy: input.policy(),
                id: input.id,
                name: input.name,
                disabled: false,
                paused: false,
                free_only: input.free_only,
                archived: false,
                allowed_models: input.allowed_models,
                expires_at: input
                    .lifetime_days
                    .map(|days| now + i64::from(days) * 86_400),
            },
            hash.as_deref().expect("create verifier"),
            now,
        ),
        Change::Pause(id, rev, paused) => ledger.set_client_paused(&id, rev, paused, now),
        Change::Models(id, rev, models) => ledger.set_client_models(&id, rev, models.as_deref()),
        Change::Archive(id, rev, archived) => ledger.archive_client(&id, rev, archived),
        Change::Rename(id, revision, name) => ledger.rename_client(&id, revision, &name),
        Change::Rotate(id, input) => ledger.rotate_client_reviewed(
            &id,
            input.expected_revision,
            hash.as_deref().expect("rotate verifier"),
            None,
            input.expected_budget_revision,
        ),
        Change::Disable(id, revision) => ledger.mutate_client(&id, revision, None, now),
        Change::CostScope(id, edit) => {
            ledger.set_client_cost_scope(&id, edit.expected_revision, edit.free_only)
        }
    };
    match result {
        Ok(connection) => {
            if metadata_only {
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
    async fn new_application_admits_complete_policy_only_as_one_valid_unit() {
        let state = Arc::new(
            GatewayState::from_manifests(BTreeMap::new(), "aubridge")
                .with_ledger(Ledger::open_personal(":memory:").unwrap()),
        );
        let full = json!({"daily_calls":9, "weekly_calls":22, "monthly_calls":65,
            "daily_tokens":100, "weekly_tokens":210, "monthly_tokens":1900,
            "stop_at_tokens":true, "monthly_usd_alert":2.75});
        let valid = json!({"id":"complete-rule","name":"工作","free_only":true,
            "lifetime_days":7,"initial_policy":full});
        let mut mixed = valid.clone();
        mixed["initial_daily_token_limit"] = json!(30);
        let mut mixed_calls = valid.clone();
        mixed_calls["initial_daily_calls"] = json!(1);
        let mut malformed = valid.clone();
        malformed["initial_policy"] = json!({"stop_at_tokens":true});
        let mut huge = valid.clone();
        huge["initial_policy"]["weekly_calls"] = json!(1_000_000_000_001u64);
        for request in [mixed, mixed_calls, malformed, huge] {
            let response = create(
                State(state.clone()),
                Json(serde_json::from_value(request).unwrap()),
            )
            .await;
            assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        }
        let mut unknown = valid.clone();
        unknown["initial_policy"]["weekly_call"] = json!(2);
        assert!(serde_json::from_value::<Create>(unknown).is_err());
        // The rejected attempts must not have reserved the ID or written a partial grant.
        let response = create(
            State(state.clone()),
            Json(serde_json::from_value(valid).unwrap()),
        )
        .await;
        assert_eq!(response.status(), StatusCode::CREATED);
        let issued: Value =
            serde_json::from_slice(&to_bytes(response.into_body(), 4096).await.unwrap()).unwrap();
        assert_eq!(issued["connection"]["revision"], 1);
        assert_eq!(issued["connection"]["free_only"], true);
        let listing = list(State(state), Query(ListOptions { calendar: false })).await;
        let data: Value =
            serde_json::from_slice(&to_bytes(listing.into_body(), 16_384).await.unwrap()).unwrap();
        let budget = &data["budgets"]["complete-rule"];
        assert_eq!(budget["policy"], full);
        assert_eq!(budget["week"]["calls"], 0);
        assert_eq!(budget["month"]["tokens"], 0);
    }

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
                lifetime_days: None,
                initial_daily_calls: None,
                initial_daily_token_limit: Some(100),
                initial_policy: None,
                free_only: true,
                allowed_models: None,
            }),
        );
        assert_eq!(response.status(), StatusCode::CREATED);
        assert_eq!(response.headers()["cache-control"], "no-store");
        let bytes = to_bytes(response.into_body(), 2048).await.unwrap();
        let issued: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(issued["connection"]["free_only"], true);
        assert_eq!(state.client_free_only(id, true), Some(true));
        let secret = issued["secret"].as_str().unwrap();
        let caller = state.inference_caller(Some(secret)).unwrap();
        assert_eq!(caller.client_id.as_deref(), Some(id));
        assert_eq!(caller.agent, "external-app");
        assert!(!state.is_valid_admin_key(Some(secret)));

        let listing = list(State(state.clone()), Query(ListOptions { calendar: true })).await;
        let raw = to_bytes(listing.into_body(), 4096).await.unwrap();
        let text = std::str::from_utf8(&raw).unwrap();
        assert!(text.contains(id));
        assert!(!text.contains(secret));
        assert!(!text.contains(&verifier(secret)));
        assert!(!text.contains("separate-management-secret"));

        let outcomes = std::thread::scope(|scope| {
            let rotate = scope.spawn(|| {
                change(
                    &state,
                    Change::Rotate(
                        id.into(),
                        Rotation {
                            expected_revision: 1,
                            expected_budget_revision: None,
                        },
                    ),
                )
                .status()
            });
            let disable = scope.spawn(|| change(&state, Change::Disable(id.into(), 1)).status());
            [rotate.join().unwrap(), disable.join().unwrap()]
        });
        assert!(outcomes.contains(&StatusCode::OK));
        assert!(outcomes.contains(&StatusCode::CONFLICT));
        assert!(!state.is_valid_key(Some(secret)));
    }
}
