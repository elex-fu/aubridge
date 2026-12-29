//! Date-scoped observed sessions, using completed receipts only.
use super::activity::{counts, recorded_attempts, text, Count};
use super::{Accumulator, AnalyticsError, AnalyticsWindow, Decision, Ledger, Requests};
use rusqlite::params;
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};

pub struct AnalyticsSessionFilter<'a> {
    pub agent: Option<&'a str>,
    pub session_id: Option<&'a str>,
    pub before: Option<(u64, i64)>,
    pub limit: u32,
}

impl Default for AnalyticsSessionFilter<'_> {
    fn default() -> Self {
        Self {
            agent: None,
            session_id: None,
            before: None,
            limit: 20,
        }
    }
}

#[derive(Debug, Serialize)]
pub struct AnalyticsSessionPage {
    pub window: AnalyticsWindow,
    pub sessions: Vec<AnalyticsSession>,
    pub next: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct AnalyticsSession {
    pub agent: Option<String>,
    pub session_id: String,
    pub parent_session_ids: Vec<String>,
    pub first_ts: u64,
    pub last_ts: u64,
    pub requests: Requests,
    /// Receipt tokens; independent usage from earlier attempts is not joined here.
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    pub missing_tokens: u64,
    pub providers: Vec<Count>,
    pub requested_models: Vec<Count>,
    pub recorded_models: Vec<Count>,
    pub purposes: Vec<Count>,
}

#[derive(Default)]
struct SessionAccumulator {
    requests: Accumulator,
    parents: BTreeSet<String>,
    first_ts: Option<u64>,
    last_ts: u64,
    last_rowid: i64,
    input: Option<u64>,
    output: Option<u64>,
    missing_tokens: u64,
    providers: BTreeMap<Option<String>, u64>,
    requested_models: BTreeMap<Option<String>, u64>,
    recorded_models: BTreeMap<Option<String>, u64>,
    purposes: BTreeMap<Option<String>, u64>,
}

impl SessionAccumulator {
    fn finish(self, agent: Option<String>, session_id: String) -> AnalyticsSession {
        AnalyticsSession {
            agent,
            session_id,
            parent_session_ids: self.parents.into_iter().collect(),
            first_ts: self.first_ts.unwrap_or_default(),
            last_ts: self.last_ts,
            requests: self.requests.finish().requests,
            input_tokens: self.input,
            output_tokens: self.output,
            missing_tokens: self.missing_tokens,
            providers: counts(self.providers),
            requested_models: counts(self.requested_models),
            recorded_models: counts(self.recorded_models),
            purposes: counts(self.purposes),
        }
    }
}

fn valid_filter(value: Option<&str>, max: usize) -> bool {
    value.is_none_or(|value| {
        !value.trim().is_empty() && value.len() <= max && !value.chars().any(char::is_control)
    })
}

impl Ledger {
    pub fn analytics_sessions(
        &self,
        start: &str,
        end: &str,
        filter: AnalyticsSessionFilter<'_>,
        now: u64,
    ) -> Result<AnalyticsSessionPage, AnalyticsError> {
        // Composite child identities can contain both a 256-byte root and child ID.
        if !(1..=100).contains(&filter.limit)
            || !valid_filter(filter.agent, 256)
            || !valid_filter(filter.session_id, 1024)
            || filter
                .before
                .is_some_and(|(ts, rowid)| ts > i64::MAX as u64 || rowid <= 0)
        {
            return Err(AnalyticsError::Invalid);
        }
        let transaction = self.conn.unchecked_transaction()?;
        let window = self.analytics_window(start, end, now)?;
        let count: u64 = self.conn.query_row(
            "SELECT COUNT(*) FROM (SELECT 1 FROM decisions WHERE ts>=?1 AND ts<?2 LIMIT 100001)",
            params![window.start_ts, window.end_ts],
            |row| row.get(0),
        )?;
        if count > 100_000 {
            return Err(AnalyticsError::TooLarge);
        }
        let mut sessions = BTreeMap::<(Option<String>, String), SessionAccumulator>::new();
        {
            let mut stmt = self.conn.prepare(
                "SELECT rowid,ts,agent,session_id,parent_session_id,purpose,provider,model,
                        served_model,outcome,attempts,duration_ms,input_tokens,output_tokens
                 FROM decisions WHERE ts>=?1 AND ts<?2 AND session_id IS NOT NULL
                   AND (?3 IS NULL OR agent=?3) AND (?4 IS NULL OR session_id=?4)",
            )?;
            let mut rows = stmt.query(params![
                window.start_ts,
                window.end_ts,
                filter.agent,
                filter.session_id
            ])?;
            while let Some(row) = rows.next()? {
                let session_id: String = row.get(3)?;
                if session_id.trim().is_empty() {
                    continue;
                }
                let agent: Option<String> = row.get(2)?;
                let item = sessions.entry((agent, session_id)).or_default();
                let ts: u64 = row.get(1)?;
                item.first_ts = Some(item.first_ts.map_or(ts, |first| first.min(ts)));
                item.last_ts = item.last_ts.max(ts);
                item.last_rowid = item.last_rowid.max(row.get(0)?);
                if let Some(parent) = text(row.get::<_, Option<String>>(4)?.as_deref()) {
                    item.parents.insert(parent);
                }
                let provider = text(row.get::<_, Option<String>>(6)?.as_deref());
                let requested = text(row.get::<_, Option<String>>(7)?.as_deref());
                let recorded = text(row.get::<_, Option<String>>(8)?.as_deref());
                let purpose = text(row.get::<_, Option<String>>(5)?.as_deref());
                *item.providers.entry(provider.clone()).or_default() += 1;
                *item.requested_models.entry(requested).or_default() += 1;
                *item.recorded_models.entry(recorded.clone()).or_default() += 1;
                *item.purposes.entry(purpose).or_default() += 1;
                let attempts: Option<String> = row.get(10)?;
                item.requests.decision(&Decision {
                    agent: None,
                    provider,
                    model: recorded,
                    outcome: row.get::<_, Option<String>>(9)?.unwrap_or_default(),
                    attempts: recorded_attempts(attempts.as_deref()).map(|items| items.len()),
                    duration: row.get(11)?,
                });
                let input: Option<u64> = row.get(12)?;
                let output: Option<u64> = row.get(13)?;
                super::add_optional(&mut item.input, input);
                super::add_optional(&mut item.output, output);
                item.missing_tokens += u64::from(input.is_none() || output.is_none());
            }
        }
        let mut sessions: Vec<_> = sessions
            .into_iter()
            .filter(|(_, item)| {
                filter
                    .before
                    .is_none_or(|before| (item.last_ts, item.last_rowid) < before)
            })
            .collect();
        sessions.sort_by_key(|(_, item)| std::cmp::Reverse((item.last_ts, item.last_rowid)));
        let next = if sessions.len() > filter.limit as usize {
            sessions.truncate(filter.limit as usize);
            sessions
                .last()
                .map(|(_, item)| format!("{}:{}", item.last_ts, item.last_rowid))
        } else {
            None
        };
        let sessions = sessions
            .into_iter()
            .map(|((agent, session_id), item)| item.finish(agent, session_id))
            .collect();
        transaction.commit()?;
        Ok(AnalyticsSessionPage {
            window,
            sessions,
            next,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nullable_and_empty_agents_are_distinct_identities() {
        let ledger = Ledger::open(":memory:").unwrap();
        let now = 2_000_000_000;
        let window = ledger
            .analytics_window("2024-02-01", "2024-02-02", now)
            .unwrap();
        ledger
            .conn
            .execute(
                "INSERT INTO decisions(ts,agent,session_id) VALUES (?1,NULL,'same'),(?1,'','same')",
                [window.start_ts],
            )
            .unwrap();
        let page = ledger
            .analytics_sessions(
                "2024-02-01",
                "2024-02-02",
                AnalyticsSessionFilter::default(),
                now,
            )
            .unwrap();
        assert_eq!(page.sessions.len(), 2);
        assert_eq!(page.sessions[0].agent.as_deref(), Some(""));
        assert!(page.sessions[1].agent.is_none());
        assert!(page
            .sessions
            .iter()
            .all(|session| session.requests.total == 1));
        let report = ledger
            .analytics(
                "2024-02-01",
                "2024-02-02",
                false,
                super::super::AnalyticsContext {
                    now,
                    retention_since: 0,
                    active_inference: false,
                    pending_timestamps: &[],
                },
            )
            .unwrap();
        assert_eq!(report.activity.sessions.observed, 2);
    }
}
