//! Read-only model IDs from saved and draft custom connections.

use std::collections::{BTreeMap, BTreeSet};
use std::time::Duration;

use axum::body::Body;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use manifest::schema::{AuthKind, WireProtocol};
use serde_json::Value;

use crate::route_plan::Credential;
use crate::state::directory::{
    catalog_id, catalog_page, catalog_url, display_name, echoes_key, PAGE_LIMIT,
};
use crate::state::GatewayState;

const BODY_LIMIT: usize = 2 * 1024 * 1024;
const MODEL_LIMIT: usize = 1000;
const TIMEOUT: Duration = Duration::from_secs(10);

enum Issue {
    AdminRequired,
    UnknownProvider,
    UnsupportedProvider,
    MissingCredential,
    ProviderChanged,
    InvalidProviderUrl,
    AuthenticationFailed,
    UpstreamHttp,
    Network,
    Timeout,
    InvalidDirectory,
    TooLarge,
}

impl Issue {
    fn response(self) -> Response<Body> {
        let (status, code, error) = match self {
            Self::AdminRequired => (StatusCode::UNAUTHORIZED, "admin-required", "需要管理员凭据"),
            Self::UnknownProvider => (StatusCode::NOT_FOUND, "unknown-provider", "来源不存在"),
            Self::UnsupportedProvider => (
                StatusCode::BAD_REQUEST,
                "unsupported-provider",
                "这个来源不支持读取兼容模型目录",
            ),
            Self::MissingCredential => (
                StatusCode::BAD_REQUEST,
                "missing-credential",
                "请先保存来源凭据",
            ),
            Self::ProviderChanged => (
                StatusCode::CONFLICT,
                "provider-changed",
                "来源连接已变化，请重新读取",
            ),
            Self::InvalidProviderUrl => (
                StatusCode::BAD_REQUEST,
                "invalid-provider-url",
                "来源地址无效",
            ),
            Self::AuthenticationFailed => (
                StatusCode::BAD_GATEWAY,
                "authentication-failed",
                "来源拒绝了凭据，请核对后重试",
            ),
            Self::UpstreamHttp => (
                StatusCode::BAD_GATEWAY,
                "upstream-http",
                "来源未返回成功的模型目录",
            ),
            Self::Network => (
                StatusCode::BAD_GATEWAY,
                "network-error",
                "无法读取来源模型目录",
            ),
            Self::Timeout => (
                StatusCode::GATEWAY_TIMEOUT,
                "timeout",
                "读取来源模型目录超时",
            ),
            Self::InvalidDirectory => (
                StatusCode::BAD_GATEWAY,
                "invalid-directory",
                "来源返回的模型目录格式无效或分页不完整",
            ),
            Self::TooLarge => (
                StatusCode::BAD_GATEWAY,
                "catalog-too-large",
                "来源模型目录超过读取上限",
            ),
        };
        (
            status,
            [("cache-control", "no-store")],
            Json(serde_json::json!({"code": code, "error": error})),
        )
            .into_response()
    }
}

pub(crate) async fn route(state: &GatewayState, headers: &HeaderMap, id: &str) -> Response<Body> {
    let key = crate::security::caller_key(headers);
    if !state.is_valid_admin_key(key.as_deref()) {
        return Issue::AdminRequired.response();
    }
    catalog_response(discover(state, id).await)
}

#[derive(serde::Serialize)]
struct Catalog {
    models: Vec<String>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    names: BTreeMap<String, String>,
}

fn catalog_response(result: Result<Catalog, Issue>) -> Response<Body> {
    match result {
        Ok(models) => ([("cache-control", "no-store")], Json(models)).into_response(),
        Err(issue) => issue.response(),
    }
}

async fn discover(state: &GatewayState, id: &str) -> Result<Catalog, Issue> {
    let manifest = state.manifest(id).ok_or(Issue::UnknownProvider)?;
    if !state.is_custom_provider(id) || manifest.provider.protocol != WireProtocol::Chat {
        return Err(Issue::UnsupportedProvider);
    }
    let (credential, version) =
        state
            .dispatch_credential(&manifest)
            .map_err(|reason| match reason {
                "missing-credential" => Issue::MissingCredential,
                crate::route_plan::INVALID_PROVIDER_URL => Issue::InvalidProviderUrl,
                _ => Issue::ProviderChanged,
            })?;
    let mut request = state.http().get(format!(
        "{}/models",
        manifest.provider.base.trim_end_matches('/')
    ));
    request = match &credential {
        Credential::Key(key) => match manifest.provider.auth {
            AuthKind::ClaudeCli => request,
            AuthKind::Bearer => request.bearer_auth(key),
            AuthKind::ApiKey => request.header("x-api-key", key),
        },
        Credential::Local => request,
        Credential::ClaudeCli | Credential::ChatGpt => return Err(Issue::UnsupportedProvider),
    };
    let key = if let Credential::Key(key) = &credential {
        key.as_str()
    } else {
        ""
    };
    let result = read_models(request, key, false).await;
    let mut current = false;
    state.update_current_connection(id, Some(&version), || current = true);
    if !current {
        return Err(Issue::ProviderChanged);
    }
    result
}

#[derive(serde::Deserialize)]
struct Draft {
    base: String,
    protocol: WireProtocol,
    #[serde(default)]
    key: String,
    #[serde(default)]
    confirm_app_key: bool,
    #[serde(default)]
    include_names: bool,
}

pub(crate) async fn preview_route(
    state: &GatewayState,
    headers: &HeaderMap,
    body: &str,
) -> Response<Body> {
    if !state.is_valid_admin_key(crate::security::caller_key(headers).as_deref()) {
        return Issue::AdminRequired.response();
    }
    let Ok(draft) = serde_json::from_str::<Draft>(body) else {
        return crate::error_response(StatusCode::BAD_REQUEST, "模型目录请求格式无效");
    };
    let Some(base) = crate::state::parse_provider_base(draft.base.trim()) else {
        return Issue::InvalidProviderUrl.response();
    };
    let mut request = state.http().get(catalog_url(base.as_str(), draft.protocol));
    if draft.protocol == WireProtocol::Anthropic {
        request = request.header("anthropic-version", "2023-06-01");
    }
    let key = draft.key.trim();
    if !key.is_empty() {
        if key.to_ascii_lowercase().starts_with("abk1_") && !draft.confirm_app_key {
            return crate::error_response(
                StatusCode::BAD_REQUEST,
                "请先确认接收应用凭据的网关地址",
            );
        }
        request = if draft.protocol == WireProtocol::Anthropic {
            request.header("x-api-key", key)
        } else {
            request.bearer_auth(key)
        };
    }
    catalog_response(read_models(request, key, draft.include_names).await)
}

// Each page is a fresh GET against the reviewed base. An upstream can supply a
// cursor, never a destination or a header. The timeout and byte limit cover all pages.
async fn read_models(
    request: reqwest::RequestBuilder,
    key: &str,
    include_names: bool,
) -> Result<Catalog, Issue> {
    tokio::time::timeout(TIMEOUT, async {
        let mut remaining = BODY_LIMIT;
        let mut models: BTreeMap<String, Option<String>> = BTreeMap::new();
        let mut next: Option<String> = None;
        let mut seen = BTreeSet::new();
        for _ in 0..PAGE_LIMIT {
            let mut page = request.try_clone().ok_or(Issue::InvalidProviderUrl)?;
            if let Some(cursor) = &next {
                page = page.query(&[("after", cursor)]);
            }
            let response = page.send().await.map_err(|_| Issue::Network)?;
            match response.status() {
                StatusCode::OK => {}
                StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
                    return Err(Issue::AuthenticationFailed)
                }
                _ => return Err(Issue::UpstreamHttp),
            }
            let bytes = crate::stream::read_limited(response, remaining)
                .await
                .map_err(|reason| {
                    if reason == "reply-too-large" {
                        Issue::TooLarge
                    } else {
                        Issue::Network
                    }
                })?;
            remaining = remaining.saturating_sub(bytes.len());
            let payload: Value =
                serde_json::from_slice(&bytes).map_err(|_| Issue::InvalidDirectory)?;
            let (entries, cursor) = catalog_page(&payload).ok_or(Issue::InvalidDirectory)?;
            let mut valid = 0;
            for entry in entries {
                let Some(id) = catalog_id(entry).filter(|s| !echoes_key(s, key)) else {
                    continue;
                };
                valid += 1;
                let name = if include_names {
                    display_name(entry)
                        .filter(|s| *s != id && !echoes_key(s, key))
                        .map(str::to_owned)
                } else {
                    None
                };
                // Conflicting names are never search aliases. Keep one literal ID.
                models
                    .entry(id.to_owned())
                    .and_modify(|old| {
                        if *old != name {
                            *old = None
                        }
                    })
                    .or_insert(name);
                if models.len() > MODEL_LIMIT {
                    return Err(Issue::TooLarge);
                }
            }
            if valid == 0 && !entries.is_empty() {
                return Err(Issue::InvalidDirectory);
            }
            let Some(cursor) = cursor else {
                return Ok(Catalog {
                    models: models.keys().cloned().collect(),
                    names: models
                        .into_iter()
                        .filter_map(|(id, name)| name.map(|n| (id, n)))
                        .collect(),
                });
            };
            if remaining == 0 || echoes_key(cursor, key) || !seen.insert(cursor.to_owned()) {
                return Err(Issue::InvalidDirectory);
            }
            next = Some(cursor.to_owned());
        }
        Err(Issue::InvalidDirectory)
    })
    .await
    .unwrap_or(Err(Issue::Timeout))
}
