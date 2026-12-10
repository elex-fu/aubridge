//! Exact first-party tariff for ordinary text on the domestic endpoint. A Flash suffix,
//! an authenticated model listing or a third-party price declaration proves no price.
use crate::state::GatewayState;
use axum::{
    extract::State,
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use manifest::schema::{AuthKind, Manifest, WireProtocol};
use serde::Serialize;
use serde_json::Value;
use std::{
    sync::{Arc, RwLock},
    time::Duration,
};

pub(crate) const MODEL: &str = "glm-4.7-flash";
const PRICE_URL: &str = "https://docs.bigmodel.cn/cn/guide/start/pricing.md";
const TTL: u64 = 3600;
pub(crate) const TEXT_ONLY: &str = "zhipu-basic-text-only";

pub(crate) fn applies(m: &Manifest) -> bool {
    m.id == "zhipu"
        && m.provider.base == "https://open.bigmodel.cn/api/paas/v4"
        && m.provider.auth == AuthKind::Bearer
        && m.provider.protocol == WireProtocol::Chat
}
#[derive(Default)]
pub(crate) struct Evidence {
    last: RwLock<Option<Check>>,
    refresh: tokio::sync::Mutex<()>,
}
#[derive(Copy, Clone)]
struct Check {
    at: u64,
    confirmed: bool,
    last_verified_at: Option<u64>,
}
#[derive(Serialize)]
pub(crate) struct View {
    pub verified: bool,
    pub checked_at: Option<u64>,
    pub expires_at: Option<u64>,
    pub last_verified_at: Option<u64>,
    status: &'static str,
    model: &'static str,
    url: &'static str,
}

impl Evidence {
    pub(crate) fn view(&self, now: u64) -> View {
        let last = *self.last.read().expect("price evidence");
        let verified =
            last.is_some_and(|check| check.confirmed && check.at <= now && now - check.at < TTL);
        let last_verified_at = last.and_then(|check| check.last_verified_at);
        View {
            verified,
            checked_at: last.map(|check| check.at),
            expires_at: last_verified_at.map(|at| at.saturating_add(TTL)),
            last_verified_at,
            status: match last {
                None => "unchecked",
                Some(_) if verified => "verified",
                Some(check) if check.confirmed => "expired",
                Some(_) => "unavailable",
            },
            model: MODEL,
            url: PRICE_URL,
        }
    }
    fn record(&self, at: u64, confirmed: bool) {
        let mut last = self.last.write().expect("price evidence");
        *last = Some(Check {
            at,
            confirmed,
            last_verified_at: if confirmed {
                Some(at)
            } else {
                last.and_then(|check| check.last_verified_at)
            },
        });
    }
    pub(crate) fn due(&self, now: u64) -> bool {
        self.last
            .read()
            .expect("price evidence")
            .is_none_or(|check| {
                check.at > now || now - check.at >= if check.confirmed { TTL - 60 } else { 300 }
            })
    }
}
/// Reject changed headers/tiers, duplicated model rows and ambiguous time- or account-based offers.
fn free_tariff(doc: &str) -> bool {
    let headers = [
        "模型名称",
        "上下文",
        "输入单价（元/百万 Tokens）",
        "输出单价（元/百万 Tokens）",
        "缓存存储（元/百万 Tokens/小时）",
        "缓存命中（元/百万 Tokens）",
    ];
    let mut in_text = false;
    let mut table = false;
    let mut found = false;
    for line in doc.lines() {
        let line = line.trim().trim_start_matches('>').trim();
        if line.starts_with('#') {
            in_text = line == "### 文本模型";
        }
        if line.len() < 2 || !(line.starts_with('|') && line.ends_with('|')) {
            table = false;
            continue;
        }
        let cells: Vec<_> = line[1..line.len() - 1].split('|').map(str::trim).collect();
        if cells.first() == Some(&"模型名称") {
            table = in_text && cells == headers;
        }
        if cells.first().is_some_and(|v| v.eq_ignore_ascii_case(MODEL)) {
            if found
                || !table
                || cells.len() != 6
                || cells[1] != "200K"
                || cells[2] != "免费"
                || cells[3] != "免费"
                || !matches!(cells[4], "免费" | "限时免费")
                || cells[5] != "免费"
            {
                return false;
            }
            found = true;
        }
    }
    found
}
pub(crate) async fn refresh(state: &GatewayState) -> Result<View, StatusCode> {
    let _lease = state
        .zhipu_price
        .refresh
        .try_lock()
        .map_err(|_| StatusCode::CONFLICT)?;
    let result = async {
        // This public document needs no API key. The shared client does not follow redirects.
        let response = state
            .http()
            .get(PRICE_URL)
            .timeout(Duration::from_secs(12))
            .send()
            .await
            .ok()?;
        if response.status() != StatusCode::OK || response.url().as_str() != PRICE_URL {
            return None;
        }
        let raw = crate::stream::read_limited(response, 256 * 1024)
            .await
            .ok()?;
        Some(free_tariff(std::str::from_utf8(&raw).ok()?))
    }
    .await;
    let now = crate::upstream::unix_now();
    state.zhipu_price.record(now, result == Some(true));
    Ok(state.zhipu_price.view(now))
}
pub(crate) async fn admin(State(state): State<Arc<GatewayState>>) -> Response {
    match refresh(&state).await {
        Ok(view) => ([("cache-control", "no-store")], Json(view)).into_response(),
        Err(status) => status.into_response(),
    }
}
pub(crate) fn basic_text(body: &Value) -> bool {
    let Some(obj) = body.as_object() else {
        return false;
    };
    obj.keys().all(|k| {
        matches!(
            k.as_str(),
            "model"
                | "messages"
                | "stream"
                | "stream_options"
                | "max_tokens"
                | "temperature"
                | "top_p"
                | "stop"
                | "thinking"
        )
    }) && body.get("thinking").is_none_or(|v| {
        v.as_object().is_some_and(|o| {
            o.len() == 1 && matches!(v["type"].as_str(), Some("disabled" | "enabled"))
        })
    }) && body.get("stream_options").is_none_or(|v| {
        v.as_object()
            .is_some_and(|o| o.len() == 1 && v["include_usage"].is_boolean())
    }) && body["messages"].as_array().is_some_and(|m| {
        !m.is_empty()
            && m.iter().all(|v| {
                v.as_object().is_some_and(|o| o.len() == 2)
                    && matches!(v["role"].as_str(), Some("user" | "assistant" | "system"))
                    && (v["content"].is_string()
                        || v["content"].as_array().is_some_and(|parts| {
                            parts.iter().all(|p| {
                                p.as_object().is_some_and(|o| o.len() == 2)
                                    && p["type"] == "text"
                                    && p["text"].is_string()
                            })
                        }))
            })
    })
}
#[cfg(test)]
mod tests {
    use super::*;
    const DOC:&str="### 文本模型\n> | 模型名称 | 上下文 | 输入单价（元/百万 Tokens） | 输出单价（元/百万 Tokens） | 缓存存储（元/百万 Tokens/小时） | 缓存命中（元/百万 Tokens） |\n> | GLM-4.7-Flash | 200K | 免费 | 免费 | 限时免费 | 免费 |";
    #[test]
    fn fails_closed_on_changed_prices_and_expiry() {
        assert!(free_tariff(DOC));
        for doc in [
            DOC.replace("Flash |", "FlashX |"),
            DOC.replace("限时免费", "0.5"),
            DOC.replace("输入单价", "订阅价"),
            DOC.replace("### 文本模型", "### 促销"),
            format!("{DOC}\n{DOC}"),
        ] {
            assert!(!free_tariff(&doc));
        }
        let price = Evidence::default();
        price.record(100, true);
        assert!(price.view(3699).verified);
        assert!(!price.view(3700).verified);
        assert_eq!(price.view(3700).status, "expired");
        assert!(!price.view(99).verified);
        price.record(101, false);
        assert!(!price.view(102).verified);
        assert_eq!(price.view(102).checked_at, Some(101));
        assert_eq!(price.view(102).last_verified_at, Some(100));
        assert_eq!(price.view(102).status, "unavailable");
    }
    #[test]
    fn rejects_paid_addons_and_non_official_connections() {
        let mut m = registry::zhipu();
        assert!(applies(&m));
        m.provider.base.push_str("/extra");
        assert!(!applies(&m));
        let mut v = serde_json::json!({"model":MODEL,"stream":true,"messages":[{"role":"user","content":"hi"}]});
        assert!(basic_text(&v));
        v["tools"] = serde_json::json!([{"type":"web_search"}]);
        assert!(!basic_text(&v));
        v.as_object_mut().unwrap().remove("tools");
        v["messages"][0]["content"] = serde_json::json!([{"type":"image_url"}]);
        assert!(!basic_text(&v));
    }
}
