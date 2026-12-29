//! Request-side projections. Usage remains independently aggregated by the report.
use super::{Accumulator, AnalyticsError, AnalyticsWindow, Decision, Ledger, Requests};
use rusqlite::params;
use serde::Serialize;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

#[derive(Debug, Serialize)]
pub struct Count {
    pub key: Option<String>,
    pub count: u64,
    pub other: bool,
}

#[derive(Debug, Serialize)]
pub struct RequestBreakdown {
    pub key: Option<String>,
    pub other: bool,
    pub requests: Requests,
}

#[derive(Debug, Default, Serialize)]
pub struct ObservedSessions {
    pub observed: u64,
    pub identified_requests: u64,
    pub missing_id_requests: u64,
}

#[derive(Debug, Default, Serialize)]
pub struct ModelEvidence {
    pub reported: u64,
    pub requested: u64,
    pub conflict: u64,
    pub unknown: u64,
}

#[derive(Debug, Default, Serialize)]
pub struct RoutingActivity {
    pub known_requests: u64,
    pub unknown_requests: u64,
    pub attempts: u64,
    pub retried_requests: u64,
    pub retry_attempts: u64,
    /// More than one distinct provider in the recorded attempt sequence.
    pub provider_switch_requests: u64,
    pub skipped_known_requests: u64,
    pub skipped_unknown_requests: u64,
    pub skipped_candidates: u64,
    /// Explicit terminal reasons, then observed HTTP status; neither implies content success.
    pub attempt_outcomes: Vec<Count>,
    pub attempt_protocols: Vec<Count>,
    pub skipped_reasons: Vec<Count>,
}

#[derive(Debug, Default, Serialize)]
pub struct ActivityCoverage {
    pub request_id_missing: u64,
    pub client_id_missing: u64,
    pub request_path_missing: u64,
    pub recorded_model_missing: u64,
    pub duration_missing: u64,
    pub first_content_missing: u64,
}

#[derive(Debug, Default, Serialize)]
pub struct AnalyticsActivity {
    pub sessions: ObservedSessions,
    pub protocols: Vec<RequestBreakdown>,
    pub outcomes: Vec<RequestBreakdown>,
    pub requested_models: Vec<RequestBreakdown>,
    pub recorded_models: Vec<RequestBreakdown>,
    pub model_evidence: ModelEvidence,
    pub routing: RoutingActivity,
    pub coverage: ActivityCoverage,
}

pub(super) fn text(value: Option<&str>) -> Option<String> {
    value.filter(|s| !s.trim().is_empty()).map(str::to_owned)
}

/// Same completeness requirement as the existing request retry metric.
pub(super) fn recorded_attempts(raw: Option<&str>) -> Option<Vec<Value>> {
    serde_json::from_str::<Vec<Value>>(raw?)
        .ok()
        .filter(|items| {
            items.iter().all(|item| {
                item.get("id")
                    .and_then(Value::as_str)
                    .is_some_and(|id| !id.trim().is_empty())
            })
        })
}

pub(super) fn counts(mut values: BTreeMap<Option<String>, u64>) -> Vec<Count> {
    let unknown = values.remove(&None);
    let named_limit = if unknown.is_some() { 19 } else { 20 };
    let mut values: Vec<_> = values.into_iter().collect();
    values.sort_by(|(ka, a), (kb, b)| b.cmp(a).then(ka.cmp(kb)));
    let overflow = values.split_off(values.len().min(named_limit));
    if let Some(count) = unknown {
        values.push((None, count));
    }
    values.sort_by(|(ka, a), (kb, b)| b.cmp(a).then(ka.cmp(kb)));
    let mut output: Vec<_> = values
        .into_iter()
        .map(|(key, count)| Count {
            key,
            count,
            other: false,
        })
        .collect();
    if !overflow.is_empty() {
        output.push(Count {
            key: None,
            count: overflow.into_iter().map(|(_, count)| count).sum(),
            other: true,
        });
    }
    output
}

fn breakdown(values: BTreeMap<Option<String>, Accumulator>) -> Vec<RequestBreakdown> {
    super::groups(values)
        .into_iter()
        .map(|row| RequestBreakdown {
            key: row.key,
            other: row.other,
            requests: row.requests,
        })
        .collect()
}

fn inbound_protocol(path: Option<&str>) -> Option<String> {
    Some(
        match path.filter(|path| !path.trim().is_empty())? {
            "/v1/messages" | "/v1/messages/count_tokens" => "messages",
            "/v1/chat/completions" => "chat_completions",
            "/v1/responses" | "/v1/responses/compact" => "responses",
            "/v1/aubridge/verify-model" => "verify_model",
            path if path.starts_with("/v1beta/models/") => "gemini",
            _ => "other",
        }
        .into(),
    )
}

fn selected_evidence<'a>(attempts: &'a [Value], row: &Decision) -> Option<&'a str> {
    let mut selected = attempts
        .iter()
        .filter(|attempt| attempt.get("chosen").and_then(Value::as_bool) == Some(true));
    let chosen = selected.next()?;
    if selected.next().is_some()
        || row.model.is_none()
        || chosen.get("id").and_then(Value::as_str) != row.provider.as_deref()
        || chosen.get("model").and_then(Value::as_str) != row.model.as_deref()
    {
        return None;
    }
    chosen.get("model_evidence").and_then(Value::as_str)
}

fn attempt_outcome(attempt: &Value) -> Option<String> {
    text(attempt.get("reason").and_then(Value::as_str))
        .or_else(|| text(attempt.get("outcome").and_then(Value::as_str)))
        .or_else(|| {
            attempt
                .get("status")
                .and_then(Value::as_u64)
                .filter(|status| (100..=599).contains(status))
                .map(|status| format!("http:{status}"))
        })
}

impl Ledger {
    pub(super) fn activity_window(
        &self,
        window: &AnalyticsWindow,
    ) -> Result<AnalyticsActivity, AnalyticsError> {
        let mut report = AnalyticsActivity::default();
        let mut sessions = BTreeSet::new();
        let mut protocols = BTreeMap::<_, Accumulator>::new();
        let mut outcomes = BTreeMap::<_, Accumulator>::new();
        let mut requested_models = BTreeMap::<_, Accumulator>::new();
        let mut recorded_models = BTreeMap::<_, Accumulator>::new();
        let mut attempt_outcomes = BTreeMap::<_, u64>::new();
        let mut attempt_protocols = BTreeMap::<_, u64>::new();
        let mut skipped_reasons = BTreeMap::<_, u64>::new();
        let mut stmt = self.conn.prepare(
            "SELECT agent,provider,served_model,outcome,attempts,duration_ms,model,
                    session_id,request_id,client_id,request_path,first_content_ms,skipped
             FROM decisions WHERE ts>=?1 AND ts<?2",
        )?;
        let mut rows = stmt.query(params![window.start_ts, window.end_ts])?;
        while let Some(row) = rows.next()? {
            let agent: Option<String> = row.get(0)?;
            let raw_attempts: Option<String> = row.get(4)?;
            let attempts = recorded_attempts(raw_attempts.as_deref());
            let decision = Decision {
                agent: text(agent.as_deref()),
                provider: text(row.get::<_, Option<String>>(1)?.as_deref()),
                model: text(row.get::<_, Option<String>>(2)?.as_deref()),
                outcome: row.get::<_, Option<String>>(3)?.unwrap_or_default(),
                attempts: attempts.as_ref().map(Vec::len),
                duration: row.get(5)?,
            };
            let requested_model: Option<String> = row.get(6)?;
            let session: Option<String> = row.get(7)?;
            let request_id: Option<String> = row.get(8)?;
            let client_id: Option<String> = row.get(9)?;
            let path: Option<String> = row.get(10)?;
            if let Some(session) = text(session.as_deref()) {
                // Keep the stored agent identity; do not collapse session roots or applications.
                sessions.insert((agent, session));
                report.sessions.identified_requests += 1;
            } else {
                report.sessions.missing_id_requests += 1;
            }
            let coverage = &mut report.coverage;
            coverage.request_id_missing += u64::from(text(request_id.as_deref()).is_none());
            coverage.client_id_missing += u64::from(text(client_id.as_deref()).is_none());
            coverage.request_path_missing += u64::from(text(path.as_deref()).is_none());
            coverage.recorded_model_missing += u64::from(decision.model.is_none());
            coverage.duration_missing += u64::from(decision.duration.is_none());
            coverage.first_content_missing += u64::from(row.get::<_, Option<u64>>(11)?.is_none());
            protocols
                .entry(inbound_protocol(path.as_deref()))
                .or_default()
                .decision(&decision);
            outcomes
                .entry(text(Some(&decision.outcome)))
                .or_default()
                .decision(&decision);
            requested_models
                .entry(text(requested_model.as_deref()))
                .or_default()
                .decision(&decision);
            recorded_models
                .entry(decision.model.clone())
                .or_default()
                .decision(&decision);
            let routing = &mut report.routing;
            if let Some(attempts) = attempts {
                routing.known_requests += 1;
                routing.attempts += attempts.len() as u64;
                routing.retried_requests += u64::from(attempts.len() > 1);
                routing.retry_attempts += attempts.len().saturating_sub(1) as u64;
                let providers: BTreeSet<_> =
                    attempts.iter().filter_map(|a| a["id"].as_str()).collect();
                routing.provider_switch_requests += u64::from(providers.len() > 1);
                match selected_evidence(&attempts, &decision) {
                    Some("reported") => report.model_evidence.reported += 1,
                    Some("requested") => report.model_evidence.requested += 1,
                    Some("conflict") => report.model_evidence.conflict += 1,
                    _ => report.model_evidence.unknown += 1,
                }
                for attempt in &attempts {
                    *attempt_outcomes
                        .entry(attempt_outcome(attempt))
                        .or_default() += 1;
                    *attempt_protocols
                        .entry(text(attempt.get("protocol").and_then(Value::as_str)))
                        .or_default() += 1;
                }
            } else {
                routing.unknown_requests += 1;
                report.model_evidence.unknown += 1;
            }
            let raw_skipped: Option<String> = row.get(12)?;
            if let Some(skipped) = recorded_attempts(raw_skipped.as_deref()) {
                routing.skipped_known_requests += 1;
                routing.skipped_candidates += skipped.len() as u64;
                for candidate in &skipped {
                    *skipped_reasons
                        .entry(text(candidate.get("reason").and_then(Value::as_str)))
                        .or_default() += 1;
                }
            } else {
                routing.skipped_unknown_requests += 1;
            }
        }
        report.sessions.observed = sessions.len() as u64;
        report.protocols = breakdown(protocols);
        report.outcomes = breakdown(outcomes);
        report.requested_models = breakdown(requested_models);
        report.recorded_models = breakdown(recorded_models);
        report.routing.attempt_outcomes = counts(attempt_outcomes);
        report.routing.attempt_protocols = counts(attempt_protocols);
        report.routing.skipped_reasons = counts(skipped_reasons);
        Ok(report)
    }
}
