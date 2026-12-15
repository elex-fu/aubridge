//! Per-application limits shared by admission and portable configuration.
use serde::{Deserialize, Serialize};

#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Policy {
    pub daily_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub weekly_tokens: Option<u64>,
    pub monthly_tokens: Option<u64>,
    pub daily_calls: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub weekly_calls: Option<u64>,
    pub monthly_calls: Option<u64>,
    pub monthly_usd_alert: Option<f64>,
    pub stop_at_tokens: bool,
}

impl Policy {
    pub fn valid(&self) -> bool {
        [
            self.daily_tokens,
            self.weekly_tokens,
            self.monthly_tokens,
            self.daily_calls,
            self.weekly_calls,
            self.monthly_calls,
        ]
        .into_iter()
        .flatten()
        .all(|n| n <= 1_000_000_000_000)
            && self
                .monthly_usd_alert
                .is_none_or(|v| v.is_finite() && v > 0.0 && v <= 1_000_000_000.0)
            && (!self.stop_at_tokens
                || self.daily_tokens.is_some()
                || self.weekly_tokens.is_some()
                || self.monthly_tokens.is_some())
    }

    pub fn has_weekly_limits(&self) -> bool {
        self.weekly_calls.is_some() || self.weekly_tokens.is_some()
    }
}

/// Contains only public connection metadata. Issued credentials and usage stay on each device.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ManualApp {
    pub id: String,
    pub name: String,
    pub disabled: bool,
    pub free_only: bool,
    pub policy: Policy,
    #[serde(default)]
    pub archived: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed_models: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<i64>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub paused: bool,
}

impl ManualApp {
    pub fn valid(&self) -> bool {
        !self.id.is_empty()
            && self.id.len() <= 64
            && self
                .id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
            && !self.name.trim().is_empty()
            && self.name.chars().count() <= 80
            && !self.name.contains(char::is_control)
            && valid_models(self.allowed_models.as_deref())
            && self.expires_at.is_none_or(|ts| ts > 0)
            && self.policy.valid()
    }
}
pub fn valid_models(models: Option<&[String]>) -> bool {
    models.is_none_or(|list| {
        !list.is_empty()
            && list.len() <= 128
            && list.iter().all(|s| {
                !s.is_empty()
                    && s == s.trim()
                    && s.len() <= 512
                    && !s.contains(char::is_control)
                    && s != "aubridge"
                    && !s.starts_with("group/")
            })
            && list.iter().collect::<std::collections::BTreeSet<_>>().len() == list.len()
    })
}
