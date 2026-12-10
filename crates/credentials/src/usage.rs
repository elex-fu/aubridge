//! 订阅额度查询(设计文档 §8.2):Claude `/api/oauth/usage` 与 Codex
//! `chatgpt.com/backend-api/wham/usage` 响应解析。
//!
//! 两条路:主动查询(此模块解析 `five_hour{utilization, resets_at}` /
//! `seven_day` 窗口;Codex wham 的 `rate_limit` 双窗口)与被动采样
//! (`anthropic-ratelimit-unified-*` 头,gateway 侧)。纯函数解析可测;
//! HTTP 拉取由 gateway/registry 注入(带缓存 3min/负缓存 1min/单飞/
//! jitter 纪律,§8.2)。

use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::sync::RwLock;

/// OpenRouter reports a USD budget and may separately report free-model requests.
#[derive(Clone, Debug, Deserialize, serde::Serialize)]
pub struct OpenRouterKeyBudget {
    pub limit: Option<f64>,
    pub limit_remaining: Option<f64>,
    pub limit_reset: Option<String>,
    pub is_free_tier: Option<bool>,
    #[serde(default, deserialize_with = "key_expiry")]
    pub expires_at: Option<u64>,
    #[serde(default, deserialize_with = "free_requests")]
    pub free_model_daily_requests: Option<DailyFreeRequests>,
}

#[derive(Clone, Debug, Deserialize, serde::Serialize)]
pub struct DailyFreeRequests {
    pub limit: u64,
    pub remaining: u64,
}

fn free_requests<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Option<DailyFreeRequests>, D::Error> {
    let field = Option::<serde_json::Value>::deserialize(d)?;
    Ok(field
        .and_then(|value| serde_json::from_value::<DailyFreeRequests>(value).ok())
        .filter(|requests| requests.remaining <= requests.limit && requests.limit < (1 << 53)))
}

fn key_expiry<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<u64>, D::Error> {
    let field = Option::<serde_json::Value>::deserialize(d)?;
    Ok(field
        .as_ref()
        .and_then(|v| v.as_str())
        .filter(|s| s.len() <= 40)
        .and_then(expiry_timestamp))
}

fn expiry_timestamp(value: &str) -> Option<u64> {
    if value.ends_with('Z') {
        return crate::planquota::parse_rfc3339(value);
    }
    let split = value.len().checked_sub(6)?;
    let (date, zone) = (value.get(..split)?, value.get(split..)?.as_bytes());
    if !matches!(zone[0], b'+' | b'-') || zone[3] != b':' {
        return None;
    }
    let pair = |a: u8, b: u8| {
        (a.is_ascii_digit() && b.is_ascii_digit()).then(|| i64::from((a - b'0') * 10 + b - b'0'))
    };
    let (hour, minute) = (pair(zone[1], zone[2])?, pair(zone[4], zone[5])?);
    if hour > 23 || minute > 59 {
        return None;
    }
    let offset = (hour * 3600 + minute * 60) * if zone[0] == b'+' { 1 } else { -1 };
    crate::planquota::parse_rfc3339(&format!("{date}Z"))?.checked_add_signed(-offset)
}

#[cfg(test)]
#[test]
fn key_expiry_is_optional_and_only_a_valid_vendor_timestamp_is_exposed() {
    for (value, expected) in [
        (serde_json::json!("2026-09-30T05:24:18Z"), Some(1790745858)),
        (
            serde_json::json!("2026-09-30T13:24:18.233+08:00"),
            Some(1790745858),
        ),
        (
            serde_json::json!("2026-09-30T00:24:18-05:00"),
            Some(1790745858),
        ),
        (serde_json::json!("2026-09-30T05:24:18+26:00"), None),
        (serde_json::json!("2026-02-31T00:00:00Z"), None),
        (serde_json::json!("unknown"), None),
        (serde_json::Value::Null, None),
    ] {
        let budget: OpenRouterKeyBudget =
            serde_json::from_value(serde_json::json!({"expires_at":value})).unwrap();
        assert_eq!(budget.expires_at, expected);
    }
}

#[derive(Deserialize)]
struct OpenRouterKeyResponse {
    data: OpenRouterKeyBudget,
}

struct CachedBudget {
    key_hash: [u8; 32],
    next_read: tokio::time::Instant,
    status: OpenRouterKeyStatus,
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct OpenRouterKeyStatus {
    pub budget: Option<OpenRouterKeyBudget>,
    pub checked_at: u64,
    pub observed_at: Option<u64>,
    pub issue: Option<manifest::quota::QuotaIssue>,
    pub stale: bool,
}

const KEY_BUDGET_TTL: u64 = 900;
const KEY_ERROR_TTL: u64 = 60;

pub struct OpenRouterKeyFetcher {
    endpoint: String,
    cache: RwLock<Option<CachedBudget>>,
    refresh: tokio::sync::Mutex<()>,
}

impl OpenRouterKeyFetcher {
    pub const ENDPOINT: &'static str = "https://openrouter.ai/api/v1/key";

    pub fn new(endpoint: impl Into<String>) -> Self {
        Self {
            endpoint: endpoint.into(),
            cache: RwLock::new(None),
            refresh: tokio::sync::Mutex::new(()),
        }
    }

    pub fn status(&self, key: &str, now: u64) -> Option<OpenRouterKeyStatus> {
        let key_hash: [u8; 32] = Sha256::digest(key.as_bytes()).into();
        let cache = self.cache.read().ok()?;
        let entry = cache.as_ref().filter(|entry| entry.key_hash == key_hash)?;
        let mut status = entry.status.clone();
        status.stale = status.issue.is_some()
            || status
                .observed_at
                .is_none_or(|at| at > now || now - at >= KEY_BUDGET_TTL);
        Some(status)
    }

    pub async fn sample(&self, client: &reqwest::Client, key: &str) {
        let _reading = self.refresh.lock().await;
        let key_hash: [u8; 32] = Sha256::digest(key.as_bytes()).into();
        if self.cache.read().ok().is_some_and(|cache| {
            cache.as_ref().is_some_and(|entry| {
                entry.key_hash == key_hash && tokio::time::Instant::now() < entry.next_read
            })
        }) {
            return;
        }
        let result = self.fetch_once(client, key).await;
        let checked_at = crate::quota::observation_stamp().at;
        let ttl = if result.is_ok() {
            KEY_BUDGET_TTL
        } else {
            KEY_ERROR_TTL
        };
        let Ok(mut cache) = self.cache.write() else {
            return;
        };
        let (budget, observed_at, issue) = match result {
            Ok(budget) => (Some(budget), Some(checked_at), None),
            Err(issue) => {
                let last = cache.as_ref().filter(|entry| entry.key_hash == key_hash);
                (
                    last.and_then(|entry| entry.status.budget.clone()),
                    last.and_then(|entry| entry.status.observed_at),
                    Some(issue),
                )
            }
        };
        *cache = Some(CachedBudget {
            key_hash,
            next_read: tokio::time::Instant::now() + Duration::from_secs(ttl),
            status: OpenRouterKeyStatus {
                budget,
                checked_at,
                observed_at,
                issue,
                stale: false,
            },
        });
    }

    async fn fetch_once(
        &self,
        client: &reqwest::Client,
        key: &str,
    ) -> Result<OpenRouterKeyBudget, QuotaIssue> {
        let body = crate::quota::response_text_with_timeout(
            client.get(&self.endpoint).bearer_auth(key),
            Duration::from_secs(5),
        )
        .await?;
        serde_json::from_str::<OpenRouterKeyResponse>(&body)
            .map(|response| response.data)
            .map_err(|_| QuotaIssue::InvalidResponse)
    }
}

/// Claude usage API 响应。
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct ClaudeUsage {
    #[serde(rename = "five_hour", default)]
    pub five_hour: Option<UsageWindow>,
    #[serde(rename = "seven_day", default)]
    pub seven_day: Option<UsageWindow>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct UsageWindow {
    /// 0.0 – 1.0 利用率。
    #[serde(default)]
    pub utilization: Option<f64>,
    /// ISO8601 重置时刻。
    #[serde(default, rename = "resets_at")]
    pub resets_at: String,
}

/// 被动采样:`anthropic-ratelimit-unified-5h-*` 头 → 窗口状态
/// (gateway 每响应调用,零成本覆盖 100% 请求,§8.2)。
#[derive(Debug, Clone, PartialEq, Default)]
pub struct PassiveWindow {
    pub utilization: Option<f64>,
    /// 秒级 unix 或 ISO8601(上游各异,原样保留由调用方归一)。
    pub resets_at: Option<String>,
}

/// 从响应头提取 5h 窗口(头名小写化后匹配)。
pub fn sample_passive_5h(headers: &[(String, String)]) -> PassiveWindow {
    let get = |name: &str| -> Option<String> {
        headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.clone())
    };
    PassiveWindow {
        utilization: get("anthropic-ratelimit-unified-5h-utilization").and_then(|v| v.parse().ok()),
        resets_at: get("anthropic-ratelimit-unified-5h-reset"),
    }
}

/// Codex/ChatGPT `/backend-api/wham/usage` 响应(sub2api
/// `openai_quota_service.go` 口径;serde 从宽——未知字段忽略,
/// 上游对无配额的槽显式回 `null` 窗口)。
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
pub struct CodexWhamUsage {
    #[serde(default, rename = "rate_limit")]
    pub rate_limit: Option<WhamRateLimit>,
}

#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
pub struct WhamRateLimit {
    /// Missing spans keep the historical primary=7d compatibility mapping.
    #[serde(default, rename = "primary_window")]
    pub primary_window: Option<WhamWindow>,
    /// Missing spans keep the historical secondary=5h compatibility mapping.
    #[serde(default, rename = "secondary_window")]
    pub secondary_window: Option<WhamWindow>,
}

/// 单窗口:used_percent 为百分比 0–100,reset_at 为 unix 秒。
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
pub struct WhamWindow {
    #[serde(default)]
    pub limit_window_seconds: Option<u64>,
    #[serde(default, rename = "used_percent")]
    pub used_percent: Option<f64>,
    #[serde(default, rename = "reset_at")]
    pub reset_at: Option<i64>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_claude_usage_windows() {
        let u: ClaudeUsage = serde_json::from_str(
            r#"{"five_hour":{"utilization":0.42,"resets_at":"2026-11-03T12:00:00Z"},
                "seven_day":{"utilization":0.15,"resets_at":"2026-11-07T00:00:00Z"}}"#,
        )
        .unwrap();
        assert_eq!(u.five_hour.unwrap().utilization, Some(0.42));
        assert_eq!(u.seven_day.unwrap().resets_at, "2026-11-07T00:00:00Z");
    }

    #[test]
    fn passive_header_sampling() {
        let headers = vec![
            (
                "anthropic-ratelimit-unified-5h-utilization".into(),
                "0.67".into(),
            ),
            (
                "Anthropic-Ratelimit-Unified-5h-Reset".into(),
                "1730635200".into(),
            ),
        ];
        let w = sample_passive_5h(&headers);
        assert_eq!(w.utilization, Some(0.67));
        assert_eq!(w.resets_at.as_deref(), Some("1730635200"));
    }

    #[test]
    fn parses_wham_usage_windows() {
        let u: CodexWhamUsage = serde_json::from_str(
            r#"{"user_id":"u1","rate_limit":{
                "allowed":true,"limit_reached":false,
                "primary_window":{"used_percent":31.5,"limit_window_seconds":604800,
                    "reset_after_seconds":3600,"reset_at":1762300000},
                "secondary_window":{"used_percent":74.0,"limit_window_seconds":18000,
                    "reset_after_seconds":900,"reset_at":1762205400}},
                "credits":{"has_credits":false,"unlimited":false}}"#,
        )
        .unwrap();
        let rl = u.rate_limit.unwrap();
        let p = rl.primary_window.unwrap();
        let s = rl.secondary_window.unwrap();
        assert_eq!(p.used_percent, Some(31.5));
        assert_eq!(p.reset_at, Some(1762300000));
        assert_eq!(s.used_percent, Some(74.0));
    }

    #[test]
    fn wham_null_and_missing_windows_are_unknown() {
        // 上游对无配额槽显式回 null;整体缺 rate_limit 也是未知,
        // 不臆断(§8.2:查不到的源按推断处理)。
        let u: CodexWhamUsage =
            serde_json::from_str(r#"{"rate_limit":{"primary_window":null}}"#).unwrap();
        assert!(u.rate_limit.unwrap().primary_window.is_none());
        let u: CodexWhamUsage = serde_json::from_str("{}").unwrap();
        assert!(u.rate_limit.is_none());
    }
}

// ---------------------------------------------------------------------------
// HTTP 拉取(§8.2 纪律:缓存 3 分钟、负缓存 1 分钟、单飞、jitter)
// ---------------------------------------------------------------------------

use std::time::Duration;

use crate::quota::{response_text, QuotaCache, QuotaRead};
use manifest::quota::QuotaIssue;

pub struct UsageFetcher {
    endpoint: String,
    cache: QuotaCache<ClaudeUsage>,
}

impl UsageFetcher {
    pub fn new(endpoint: impl Into<String>) -> Self {
        Self {
            endpoint: endpoint.into(),
            cache: QuotaCache::new(),
        }
    }

    pub async fn fetch(&self, client: &reqwest::Client, token: &str) -> Option<ClaudeUsage> {
        self.read(client, token).await.value
    }

    pub async fn read(&self, client: &reqwest::Client, token: &str) -> QuotaRead<ClaudeUsage> {
        self.cache
            .read(token, || self.fetch_once(client, token))
            .await
    }

    async fn fetch_once(
        &self,
        client: &reqwest::Client,
        token: &str,
    ) -> Result<ClaudeUsage, QuotaIssue> {
        let body = response_text(client.get(&self.endpoint).bearer_auth(token)).await?;
        let usage: ClaudeUsage =
            serde_json::from_str(&body).map_err(|_| QuotaIssue::InvalidResponse)?;
        if usage
            .five_hour
            .as_ref()
            .and_then(|w| w.utilization)
            .is_none()
            && usage
                .seven_day
                .as_ref()
                .and_then(|w| w.utilization)
                .is_none()
        {
            return Err(QuotaIssue::Unsupported);
        }
        Ok(usage)
    }
}

pub struct WhamFetcher {
    endpoint: String,
    cache: QuotaCache<CodexWhamUsage>,
}

impl WhamFetcher {
    pub const ENDPOINT: &'static str = "https://chatgpt.com/backend-api/wham/usage";

    pub fn new(endpoint: impl Into<String>) -> Self {
        Self {
            endpoint: endpoint.into(),
            cache: QuotaCache::new(),
        }
    }

    pub async fn fetch(&self, client: &reqwest::Client, token: &str) -> Option<CodexWhamUsage> {
        self.read(client, token).await.value
    }

    pub async fn read(&self, client: &reqwest::Client, token: &str) -> QuotaRead<CodexWhamUsage> {
        self.cache
            .read(token, || self.fetch_once(client, token))
            .await
    }

    async fn fetch_once(
        &self,
        client: &reqwest::Client,
        token: &str,
    ) -> Result<CodexWhamUsage, QuotaIssue> {
        let body = response_text(client.get(&self.endpoint).bearer_auth(token)).await?;
        let usage: CodexWhamUsage =
            serde_json::from_str(&body).map_err(|_| QuotaIssue::InvalidResponse)?;
        if usage.rate_limit.as_ref().is_none_or(|limits| {
            limits
                .primary_window
                .as_ref()
                .and_then(|w| w.used_percent)
                .is_none()
                && limits
                    .secondary_window
                    .as_ref()
                    .and_then(|w| w.used_percent)
                    .is_none()
        }) {
            return Err(QuotaIssue::Unsupported);
        }
        Ok(usage)
    }
}

#[cfg(test)]
mod fetch_tests {
    use super::*;

    #[tokio::test]
    async fn key_status_retains_only_the_same_keys_last_success() {
        use axum::{
            http::{HeaderMap, StatusCode},
            response::IntoResponse,
        };
        use std::sync::{
            atomic::{AtomicBool, Ordering},
            Arc,
        };

        let failing = Arc::new(AtomicBool::new(false));
        let app = axum::Router::new().route(
            "/key",
            axum::routing::get({
                let failing = failing.clone();
                move |headers: HeaderMap| {
                    let failing = failing.clone();
                    async move {
                        let key = headers["authorization"].to_str().unwrap();
                        if key == "Bearer other" {
                            return axum::Json(serde_json::json!({"data": {
                                "limit": null, "expires_at": null,
                                "free_model_daily_requests": {"limit": 3, "remaining": 4}
                            }})).into_response();
                        }
                        if failing.load(Ordering::SeqCst) {
                            return StatusCode::SERVICE_UNAVAILABLE.into_response();
                        }
                        axum::Json(serde_json::json!({"data": {
                            "limit": 20, "limit_remaining": 7.25, "expires_at": "2027-01-01T00:00:00Z",
                            "free_model_daily_requests": {"limit": 50, "remaining": 38, "used": 12}
                        }})).into_response()
                    }
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let reader = OpenRouterKeyFetcher::new(format!("http://{address}/key"));
        assert!(reader.status("first", 0).is_none());
        reader.sample(&client, "first").await;
        let first = reader
            .status("first", crate::quota::observation_stamp().at)
            .unwrap();
        let budget = first.budget.as_ref().unwrap();
        assert_eq!(budget.limit_remaining, Some(7.25));
        assert_eq!(
            budget.free_model_daily_requests.as_ref().unwrap().remaining,
            38
        );
        assert!(!first.stale);
        assert!(reader.status("other", first.checked_at).is_none());
        assert!(
            reader
                .status("first", first.checked_at + KEY_BUDGET_TTL)
                .unwrap()
                .stale
        );

        failing.store(true, Ordering::SeqCst);
        reader.cache.write().unwrap().as_mut().unwrap().next_read = tokio::time::Instant::now();
        reader.sample(&client, "first").await;
        let failed = reader
            .status("first", crate::quota::observation_stamp().at)
            .unwrap();
        assert_eq!(failed.issue, Some(QuotaIssue::Upstream));
        assert_eq!(failed.observed_at, first.observed_at);
        assert_eq!(failed.budget.unwrap().expires_at, budget.expires_at);
        assert!(failed.stale);

        reader.sample(&client, "other").await;
        let new = reader
            .status("other", crate::quota::observation_stamp().at)
            .unwrap();
        let new_budget = new.budget.unwrap();
        assert!(!new.stale);
        assert!(new_budget.expires_at.is_none());
        assert!(new_budget.free_model_daily_requests.is_none());
        assert!(reader.status("first", new.checked_at).is_none());
        server.abort();
    }

    #[tokio::test]
    async fn fetches_and_caches_from_test_server() {
        // 测试服务器回 usage JSON;请求计数验证缓存(只打一次)。
        use std::sync::atomic::{AtomicUsize, Ordering};
        let hits = std::sync::Arc::new(AtomicUsize::new(0));
        let hits2 = hits.clone();
        let app = axum::Router::new().route(
            "/api/oauth/usage",
            axum::routing::get(move || {
                let hits = hits2.clone();
                async move {
                    hits.fetch_add(1, Ordering::SeqCst);
                    axum::Json(serde_json::json!({
                        "five_hour": {"utilization": 0.5, "resets_at": "2026-11-03T12:00:00Z"}
                    }))
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let fetcher = UsageFetcher::new(format!("http://{addr}/api/oauth/usage"));
        let client = reqwest::Client::new();
        let u = fetcher.fetch(&client, "tok").await.expect("usage");
        assert_eq!(u.five_hour.unwrap().utilization, Some(0.5));
        // 缓存命中:第二次不打服务器。
        fetcher.fetch(&client, "tok").await;
        assert_eq!(hits.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn failure_is_negative_cached() {
        let app = axum::Router::new().route(
            "/api/oauth/usage",
            axum::routing::get(|| async {
                (axum::http::StatusCode::INTERNAL_SERVER_ERROR, "boom")
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let fetcher = UsageFetcher::new(format!("http://{addr}/api/oauth/usage"));
        let client = reqwest::Client::new();
        assert!(fetcher.fetch(&client, "tok").await.is_none());
        assert!(
            fetcher.fetch(&client, "tok").await.is_none(),
            "负缓存内不再打服务器"
        );
    }

    #[tokio::test]
    async fn wham_fetches_and_caches() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let hits = std::sync::Arc::new(AtomicUsize::new(0));
        let hits2 = hits.clone();
        let app = axum::Router::new().route(
            "/backend-api/wham/usage",
            axum::routing::get(move || {
                let hits = hits2.clone();
                async move {
                    hits.fetch_add(1, Ordering::SeqCst);
                    axum::Json(serde_json::json!({
                        "rate_limit": {
                            "primary_window": {"used_percent": 20.0, "reset_at": 1762300000},
                            "secondary_window": {"used_percent": 60.0, "reset_at": 1762205400}
                        }
                    }))
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let fetcher = WhamFetcher::new(format!("http://{addr}/backend-api/wham/usage"));
        let client = reqwest::Client::new();
        let u = fetcher.fetch(&client, "tok").await.expect("wham");
        let rl = u.rate_limit.expect("rate_limit");
        assert_eq!(
            rl.secondary_window.unwrap().used_percent,
            Some(60.0),
            "secondary = 5h 窗口"
        );
        fetcher.fetch(&client, "tok").await;
        assert_eq!(hits.load(Ordering::SeqCst), 1, "缓存命中只打一次");
    }
}
