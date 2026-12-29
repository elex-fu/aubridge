//! Bounded, local-calendar summaries of retained ledger facts.
use super::{Accounting, Ledger, UsageRecord};
use rusqlite::params;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

mod activity;
mod sessions;
pub use activity::AnalyticsActivity;
pub use sessions::{AnalyticsSession, AnalyticsSessionFilter, AnalyticsSessionPage};

pub struct AnalyticsContext<'a> {
    pub now: u64,
    pub retention_since: u64,
    pub active_inference: bool,
    pub pending_timestamps: &'a [u64],
}

#[derive(Debug)]
pub enum AnalyticsError {
    Invalid,
    TooLarge,
    Storage,
}
impl From<rusqlite::Error> for AnalyticsError {
    fn from(_: rusqlite::Error) -> Self {
        Self::Storage
    }
}
impl std::fmt::Display for AnalyticsError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Invalid => "invalid analytics window",
            Self::TooLarge => "analytics window too large",
            Self::Storage => "analytics unavailable",
        })
    }
}
impl std::error::Error for AnalyticsError {}

#[derive(Debug, Clone, Serialize)]
pub struct AnalyticsWindow {
    pub start: String,
    pub end: String,
    pub timezone: &'static str,
    pub start_ts: u64,
    pub end_ts: u64,
    pub observed_at: u64,
    pub in_progress: bool,
    pub scope: &'static str,
}
#[derive(Debug, Default, Clone, Serialize)]
pub struct Duration {
    pub known: u64,
    pub missing: u64,
    pub p50_ms: Option<u64>,
    pub p95_ms: Option<u64>,
}
#[derive(Debug, Default, Clone, Serialize)]
pub struct Requests {
    pub total: u64,
    pub ok: u64,
    pub failed: u64,
    pub cancelled: u64,
    pub success_rate: Option<f64>,
    pub attempt_known_requests: u64,
    pub retried_requests: u64,
    pub duration: Duration,
}
#[derive(Debug, Default, Clone, Serialize)]
pub struct Tokens {
    pub tokens: Option<u64>,
    pub known: u64,
    pub missing: u64,
}
#[derive(Debug, Default, Clone, Serialize)]
pub struct Cache {
    pub read_tokens: Option<u64>,
    pub write_tokens: Option<u64>,
    pub hit_read_tokens: u64,
    pub hit_input_tokens: u64,
    pub hit_rate: Option<f64>,
    pub unknown_records: u64,
}
#[derive(Debug, Default, Clone, Serialize)]
pub struct Price {
    pub priced: u64,
    pub valued: u64,
    pub usd: Option<f64>,
    pub partial_valued: u64,
    pub fallback_valued: u64,
}
#[derive(Debug, Default, Clone, Serialize)]
pub struct Prices {
    pub directory: Price,
    pub declared: Price,
    pub legacy: Price,
    pub benchmark: Price,
}
#[derive(Debug, Default, Clone, Serialize)]
pub struct Usage {
    pub records: u64,
    pub reported: u64,
    pub partial: u64,
    pub estimated: u64,
    /// Provider-reported input. It remains known even without cache metadata.
    pub reported_input: Tokens,
    /// Normalized input for cache analysis, only when the cache convention is known.
    pub input: Tokens,
    pub output: Tokens,
    pub cache: Cache,
    pub prices: Prices,
}
#[derive(Debug, Default, Clone, Serialize)]
pub struct Metrics {
    pub requests: Requests,
    pub usage: Usage,
}
#[derive(Debug, Clone, Serialize)]
pub struct Day {
    pub date: String,
    pub metrics: Metrics,
}
#[derive(Debug, Clone, Serialize)]
pub struct GroupRow {
    pub key: Option<String>,
    pub other: bool,
    pub requests: Requests,
    pub usage: Usage,
}
#[derive(Debug, Default, Serialize)]
pub struct Groups {
    pub agents: Vec<GroupRow>,
    pub providers: Vec<GroupRow>,
    pub models: Vec<GroupRow>,
}
#[derive(Debug, Serialize)]
pub struct Change {
    pub rate: Option<f64>,
    pub reason: Option<&'static str>,
}
#[derive(Debug, Serialize)]
pub struct Comparison {
    pub window: AnalyticsWindow,
    pub summary: Metrics,
    pub requests_change: Change,
    pub directory_usd_change: Change,
}
/// Counts completed gateway receipts, including refusals. Independent usage rows are not joined here.
#[derive(Debug, Serialize)]
pub struct AppReceipts {
    pub id: String,
    pub report_id: String,
    pub name: Option<String>,
    pub requests: u64,
    pub ok: u64,
    pub input: Option<u64>,
    pub output: Option<u64>,
    pub missing_tokens: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub failure_reasons: Option<Vec<FailureCount>>,
}
#[derive(Debug, Serialize)]
pub struct FailureCount {
    pub reason: String,
    pub label: &'static str,
    pub count: u64,
}
#[derive(Debug, Serialize)]
pub struct LocalApplicationUsage {
    pub today: Vec<AppReceipts>,
    pub month: Vec<AppReceipts>,
}
#[derive(Debug, Serialize)]
pub struct ReceiptExport {
    pub report_id: String,
    pub count: usize,
    pub csv: String,
}

fn app_report_id(id: &str) -> String {
    let digest = format!("{:x}", Sha256::digest(id.as_bytes()));
    format!("app-{}", &digest[..20])
}
#[derive(Debug, Serialize)]
pub struct AnalyticsReport {
    pub window: AnalyticsWindow,
    /// At least one completed decision or usage entry in this range is still queued.
    /// Pending records are never added to persisted metrics or exposed individually.
    pub pending_settlement: bool,
    pub summary: Metrics,
    pub days: Vec<Day>,
    pub groups: Groups,
    pub applications: Vec<AppReceipts>,
    /// Request-side facts, independently counted from usage records.
    pub activity: AnalyticsActivity,
    pub comparison: Option<Comparison>,
}

#[derive(Default)]
struct Accumulator {
    metrics: Metrics,
    durations: Vec<u64>,
}
struct Decision {
    agent: Option<String>,
    provider: Option<String>,
    model: Option<String>,
    outcome: String,
    attempts: Option<usize>,
    duration: Option<u64>,
}
impl Accumulator {
    fn decision(&mut self, row: &Decision) {
        let r = &mut self.metrics.requests;
        r.total += 1;
        match row.outcome.as_str() {
            "ok" => {
                r.ok += 1;
                if let Some(ms) = row.duration {
                    self.durations.push(ms);
                }
            }
            "cancelled" => r.cancelled += 1,
            _ => r.failed += 1,
        }
        if let Some(attempts) = row.attempts {
            r.attempt_known_requests += 1;
            r.retried_requests += u64::from(attempts > 1);
        }
    }
    fn usage(&mut self, row: &UsageRecord) {
        let u = &mut self.metrics.usage;
        u.records += 1;
        match row.accounting {
            Accounting::Reported => u.reported += 1,
            Accounting::Partial => u.partial += 1,
            Accounting::Estimated => u.estimated += 1,
        }
        let normalized = row.cache_input();
        add_tokens(&mut u.reported_input, row.input_tokens);
        add_tokens(&mut u.input, normalized);
        add_tokens(&mut u.output, row.output_tokens);
        add_optional(&mut u.cache.read_tokens, row.cache_read_tokens);
        add_optional(&mut u.cache.write_tokens, row.cache_write_tokens);
        if let Some(input) = normalized {
            u.cache.hit_input_tokens = u.cache.hit_input_tokens.saturating_add(input);
            u.cache.hit_read_tokens = u
                .cache
                .hit_read_tokens
                .saturating_add(row.cache_read_tokens.unwrap_or_default());
        } else {
            u.cache.unknown_records += 1;
        }
        if let Some(snapshot) = &row.price_snapshot {
            let price = match snapshot.basis.as_str() {
                "provider-directory" => Some(&mut u.prices.directory),
                "local-declaration" => Some(&mut u.prices.declared),
                "legacy-fixed-estimate" => Some(&mut u.prices.legacy),
                _ => None,
            };
            if let Some(price) = price {
                add_price(price, row.estimate());
            }
        }
        if row.benchmark_snapshot.is_some() {
            add_price(&mut u.prices.benchmark, row.benchmark_estimate());
        }
    }
    fn merge(&mut self, other: Self) {
        let a = &mut self.metrics.requests;
        let b = other.metrics.requests;
        a.total += b.total;
        a.ok += b.ok;
        a.failed += b.failed;
        a.cancelled += b.cancelled;
        a.attempt_known_requests += b.attempt_known_requests;
        a.retried_requests += b.retried_requests;
        self.durations.extend(other.durations);
        let a = &mut self.metrics.usage;
        let b = other.metrics.usage;
        a.records += b.records;
        a.reported += b.reported;
        a.partial += b.partial;
        a.estimated += b.estimated;
        merge_tokens(&mut a.reported_input, b.reported_input);
        merge_tokens(&mut a.input, b.input);
        merge_tokens(&mut a.output, b.output);
        add_optional(&mut a.cache.read_tokens, b.cache.read_tokens);
        add_optional(&mut a.cache.write_tokens, b.cache.write_tokens);
        a.cache.hit_read_tokens = a
            .cache
            .hit_read_tokens
            .saturating_add(b.cache.hit_read_tokens);
        a.cache.hit_input_tokens = a
            .cache
            .hit_input_tokens
            .saturating_add(b.cache.hit_input_tokens);
        a.cache.unknown_records += b.cache.unknown_records;
        merge_price(&mut a.prices.directory, b.prices.directory);
        merge_price(&mut a.prices.declared, b.prices.declared);
        merge_price(&mut a.prices.legacy, b.prices.legacy);
        merge_price(&mut a.prices.benchmark, b.prices.benchmark);
    }
    fn finish(mut self) -> Metrics {
        let r = &mut self.metrics.requests;
        r.success_rate =
            (r.total > r.cancelled).then(|| r.ok as f64 / (r.total - r.cancelled) as f64);
        self.durations.sort_unstable();
        r.duration.known = self.durations.len() as u64;
        r.duration.missing = r.ok - r.duration.known;
        r.duration.p50_ms = percentile(&self.durations, 50);
        r.duration.p95_ms = percentile(&self.durations, 95);
        let c = &mut self.metrics.usage.cache;
        c.hit_rate =
            (c.hit_input_tokens > 0).then(|| c.hit_read_tokens as f64 / c.hit_input_tokens as f64);
        self.metrics
    }
}
fn percentile(values: &[u64], percent: usize) -> Option<u64> {
    (!values.is_empty()).then(|| values[(values.len() * percent).div_ceil(100).saturating_sub(1)])
}
fn add_optional(total: &mut Option<u64>, value: Option<u64>) {
    if let Some(value) = value {
        *total = Some(total.unwrap_or_default().saturating_add(value));
    }
}
fn add_tokens(total: &mut Tokens, value: Option<u64>) {
    if value.is_some() {
        total.known += 1;
        add_optional(&mut total.tokens, value);
    } else {
        total.missing += 1;
    }
}
fn merge_tokens(total: &mut Tokens, value: Tokens) {
    total.known += value.known;
    total.missing += value.missing;
    add_optional(&mut total.tokens, value.tokens);
}
fn add_price(total: &mut Price, estimate: Option<super::Estimate>) {
    total.priced += 1;
    if let Some(estimate) = estimate {
        total.valued += 1;
        total.usd = Some(total.usd.unwrap_or_default() + estimate.api_equivalent_usd);
        total.partial_valued += u64::from(estimate.partial_usage);
        total.fallback_valued += u64::from(estimate.cache_rate_fallback);
    }
}
fn merge_price(total: &mut Price, value: Price) {
    total.priced += value.priced;
    total.valued += value.valued;
    total.partial_valued += value.partial_valued;
    total.fallback_valued += value.fallback_valued;
    if let Some(usd) = value.usd {
        total.usd = Some(total.usd.unwrap_or_default() + usd);
    }
}
fn key(value: String) -> Option<String> {
    (!value.is_empty()).then_some(value)
}
fn date_valid(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 10
        || bytes[4] != b'-'
        || bytes[7] != b'-'
        || !bytes
            .iter()
            .enumerate()
            .all(|(i, c)| i == 4 || i == 7 || c.is_ascii_digit())
    {
        return false;
    }
    let number = |start: usize, end: usize| value[start..end].parse::<u32>().unwrap_or_default();
    let (year, month, day) = (number(0, 4), number(5, 7), number(8, 10));
    let leap = year.is_multiple_of(4) && (!year.is_multiple_of(100) || year.is_multiple_of(400));
    let days = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if leap {
                29
            } else {
                28
            }
        }
        _ => 0,
    };
    year > 0 && day > 0 && day <= days
}

const WINDOW_COUNTS_SQL: &str = "SELECT
    (SELECT COUNT(*) FROM (SELECT 1 FROM decisions WHERE ts>=?1 AND ts<?2 LIMIT 100001)),
    (SELECT COUNT(*) FROM (SELECT 1 FROM usage WHERE ts>=?1 AND ts<?2 LIMIT 100001))";

impl Ledger {
    pub fn analytics_window(
        &self,
        start: &str,
        end: &str,
        now: u64,
    ) -> Result<AnalyticsWindow, AnalyticsError> {
        if !date_valid(start) || !date_valid(end) || now > i64::MAX as u64 {
            return Err(AnalyticsError::Invalid);
        }
        let (days,start_ts,end_ts,tomorrow):(i64,Option<i64>,Option<i64>,String)=self.conn.query_row(
            "SELECT CAST(julianday(?2)-julianday(?1) AS INTEGER),unixepoch(?1||' 00:00:00','utc'),unixepoch(?2||' 00:00:00','utc'),date(?3,'unixepoch','localtime','+1 day')",
            params![start,end,now],|row|Ok((row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?)))?;
        let (Some(start_ts), Some(end_ts)) = (start_ts, end_ts) else {
            return Err(AnalyticsError::Invalid);
        };
        if !(1..=31).contains(&days)
            || start_ts < 0
            || end_ts <= start_ts
            || end > tomorrow.as_str()
        {
            return Err(AnalyticsError::Invalid);
        }
        Ok(AnalyticsWindow {
            start: start.into(),
            end: end.into(),
            timezone: "local",
            start_ts: start_ts as u64,
            end_ts: end_ts as u64,
            observed_at: now,
            in_progress: now < end_ts as u64,
            scope: "retained_ledger",
        })
    }
    pub fn analytics(
        &self,
        start: &str,
        end: &str,
        compare_previous: bool,
        context: AnalyticsContext<'_>,
    ) -> Result<AnalyticsReport, AnalyticsError> {
        let transaction = self.conn.unchecked_transaction()?;
        let window = self.analytics_window(start, end, context.now)?;
        let (summary, days, groups) = self.aggregate_window(&window)?;
        let comparison = if compare_previous {
            let previous_start: String = self.conn.query_row(
                "SELECT date(?1,printf('-%d days',CAST(julianday(?2)-julianday(?1) AS INTEGER)))",
                params![start, end],
                |row| row.get(0),
            )?;
            let previous = self.analytics_window(&previous_start, start, context.now)?;
            let (previous_summary, _, _) = self.aggregate_window(&previous)?;
            let gate = if window.in_progress || previous.in_progress {
                Some("open_period")
            } else if context.retention_since > previous.start_ts {
                Some("retention_unknown")
            } else if context.active_inference
                || context
                    .pending_timestamps
                    .iter()
                    .any(|at| *at >= previous.start_ts && *at < window.end_ts)
            {
                Some("pending_settlement")
            } else {
                None
            };
            let requests_change = change(
                summary.requests.total as f64,
                previous_summary.requests.total as f64,
                gate,
            );
            let directory_usd_change = if let Some(reason) = gate {
                Change {
                    rate: None,
                    reason: Some(reason),
                }
            } else if !complete_price(&summary.usage) || !complete_price(&previous_summary.usage) {
                Change {
                    rate: None,
                    reason: Some("incomplete_pricing"),
                }
            } else {
                change(
                    summary.usage.prices.directory.usd.unwrap_or_default(),
                    previous_summary
                        .usage
                        .prices
                        .directory
                        .usd
                        .unwrap_or_default(),
                    None,
                )
            };
            Some(Comparison {
                window: previous,
                summary: previous_summary,
                requests_change,
                directory_usd_change,
            })
        } else {
            None
        };
        let mut applications = self.application_receipts(window.start_ts, window.end_ts)?;
        let mut reasons = self.failure_counts(window.start_ts, window.end_ts)?;
        for app in &mut applications {
            app.failure_reasons = Some(reasons.remove(&app.id).unwrap_or_default());
        }
        let activity = self.activity_window(&window)?;
        transaction.commit()?;
        Ok(AnalyticsReport {
            pending_settlement: context
                .pending_timestamps
                .iter()
                .any(|at| (window.start_ts..window.end_ts).contains(at)),
            applications,
            activity,
            window,
            summary,
            days,
            groups,
            comparison,
        })
    }
    pub fn local_application_usage(&self, now: u64) -> rusqlite::Result<LocalApplicationUsage> {
        // Convert each local midnight separately so a clock change does not shift the window.
        let (month, today, tomorrow): (u64, u64, u64) = self.conn.query_row(
            "SELECT unixepoch(?1,'unixepoch','localtime','start of month','utc'),
                    unixepoch(?1,'unixepoch','localtime','start of day','utc'),
                    unixepoch(?1,'unixepoch','localtime','start of day','+1 day','utc')",
            [now],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        Ok(LocalApplicationUsage {
            today: self.application_receipts(today, tomorrow)?,
            month: self.application_receipts(month, tomorrow)?,
        })
    }
    fn application_receipts(
        &self,
        start_ts: u64,
        end_ts: u64,
    ) -> rusqlite::Result<Vec<AppReceipts>> {
        let mut stmt=self.conn.prepare("SELECT d.client_id,c.name,COUNT(*),SUM(CASE WHEN d.outcome='ok' THEN 1 ELSE 0 END),
             SUM(d.input_tokens),SUM(d.output_tokens),SUM(CASE WHEN d.input_tokens IS NULL OR d.output_tokens IS NULL THEN 1 ELSE 0 END)
             FROM decisions d LEFT JOIN client_connections c ON c.id=d.client_id
             WHERE d.ts>=?1 AND d.ts<?2 AND d.client_id IS NOT NULL GROUP BY d.client_id,c.name ORDER BY COUNT(*) DESC,d.client_id")?;
        let rows = stmt.query_map(params![start_ts, end_ts], |r| {
            let id: String = r.get(0)?;
            Ok(AppReceipts {
                report_id: app_report_id(&id),
                id,
                name: r.get(1)?,
                requests: r.get(2)?,
                ok: r.get(3)?,
                input: r.get(4)?,
                output: r.get(5)?,
                missing_tokens: r.get(6)?,
                failure_reasons: None,
            })
        })?;
        rows.collect()
    }
    fn failure_counts(
        &self,
        start: u64,
        end: u64,
    ) -> rusqlite::Result<BTreeMap<String, Vec<FailureCount>>> {
        let reason_sql = &*crate::receipt_reasons::REASON_SQL;
        let mut stmt = self.conn.prepare(&format!("SELECT client_id, {reason_sql}, COUNT(*) FROM decisions
             WHERE client_id IS NOT NULL AND ts>=?1 AND ts<?2 AND COALESCE(outcome,'') NOT IN ('ok','cancelled')
             GROUP BY 1,2 ORDER BY 1,3 DESC,2"))?;
        let mut grouped = BTreeMap::<String, Vec<FailureCount>>::new();
        let mut rows = stmt.query(params![start, end])?;
        while let Some(row) = rows.next()? {
            let reason: String = row.get(1)?;
            let label = crate::receipt_reasons::result_label(&reason);
            grouped.entry(row.get(0)?).or_default().push(FailureCount {
                reason,
                label,
                count: row.get(2)?,
            });
        }
        Ok(grouped)
    }
    /// A single SQLite SELECT keeps all export rows in the same read snapshot.
    pub fn export_app_receipts(
        &self,
        client: &str,
        start: &str,
        end: &str,
        outcome: Option<&str>,
        failure_reason: Option<&str>,
        now: u64,
    ) -> Result<ReceiptExport, AnalyticsError> {
        if client.is_empty()
            || client.len() > 64
            || !matches!(outcome, None | Some("ok" | "failed" | "cancelled"))
            || failure_reason
                .is_some_and(|r| outcome != Some("failed") || !crate::valid_failure_reason(r))
        {
            return Err(AnalyticsError::Invalid);
        }
        let range = self.analytics_window(start, end, now)?;
        let reason_sql = &*crate::receipt_reasons::REASON_SQL;
        let mut stmt = self.conn.prepare(&format!(
            "SELECT strftime('%Y-%m-%d %H:%M:%S',ts,'unixepoch','localtime'),
                    strftime('%Y-%m-%dT%H:%M:%SZ',ts,'unixepoch'),outcome,input_tokens,output_tokens
             FROM decisions WHERE client_id=?1 AND ts>=?2 AND ts<?3
               AND (?4 IS NULL OR outcome=?4 OR (?4='failed' AND COALESCE(outcome,'') NOT IN ('ok','cancelled')))
               AND (?5 IS NULL OR {reason_sql}=?5)
             ORDER BY ts DESC,rowid DESC LIMIT 100001",
        ))?;
        let mut rows = stmt.query(params![
            client,
            range.start_ts,
            range.end_ts,
            outcome,
            failure_reason
        ])?;
        let report_id = app_report_id(client);
        let mut csv = String::from("\u{feff}开始日期（含）,结束日期（不含）,对账编号,本机时间,UTC 时间,结果,已报告输入 token,已报告输出 token\r\n");
        let mut count = 0;
        while let Some(row) = rows.next()? {
            count += 1;
            if count > 100_000 {
                return Err(AnalyticsError::TooLarge);
            }
            let local: String = row.get(0)?;
            let utc: String = row.get(1)?;
            let outcome = row.get::<_, Option<String>>(2)?.unwrap_or_default();
            let label = crate::receipt_reasons::result_label(&outcome);
            let input = row
                .get::<_, Option<u64>>(3)?
                .map(|v| v.to_string())
                .unwrap_or_default();
            let output = row
                .get::<_, Option<u64>>(4)?
                .map(|v| v.to_string())
                .unwrap_or_default();
            use std::fmt::Write;
            write!(
                csv,
                "{start},{end},{report_id},{local},{utc},{label},{input},{output}\r\n"
            )
            .expect("writing to a string");
        }
        Ok(ReceiptExport {
            report_id,
            count,
            csv,
        })
    }
    fn aggregate_window(
        &self,
        window: &AnalyticsWindow,
    ) -> Result<(Metrics, Vec<Day>, Groups), AnalyticsError> {
        let counts: (u64, u64) = self.conn.query_row(
            WINDOW_COUNTS_SQL,
            params![window.start_ts, window.end_ts],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        if counts.0 > 100_000 || counts.1 > 100_000 {
            return Err(AnalyticsError::TooLarge);
        }
        let dates = self.local_dates(&window.start, &window.end)?;
        let mut daily: BTreeMap<String, Accumulator> = dates
            .into_iter()
            .map(|date| (date, Accumulator::default()))
            .collect();
        let mut total = Accumulator::default();
        let mut agents: BTreeMap<Option<String>, Accumulator> = BTreeMap::new();
        let mut providers: BTreeMap<Option<String>, Accumulator> = BTreeMap::new();
        let mut models: BTreeMap<Option<String>, Accumulator> = BTreeMap::new();
        let mut stmt=self.conn.prepare("SELECT date(ts,'unixepoch','localtime'),agent,provider,served_model,outcome,attempts,duration_ms FROM decisions WHERE ts>=?1 AND ts<?2")?;
        let rows = stmt.query_map(params![window.start_ts, window.end_ts], |row| {
            let raw: Option<String> = row.get(5)?;
            let attempts = raw
                .and_then(|raw| serde_json::from_str::<Vec<serde_json::Value>>(&raw).ok())
                .filter(|items| {
                    items.iter().all(|item| {
                        item.get("id")
                            .and_then(serde_json::Value::as_str)
                            .is_some_and(|id| !id.trim().is_empty())
                    })
                })
                .map(|items| items.len());
            Ok((
                row.get::<_, String>(0)?,
                Decision {
                    agent: row.get::<_, Option<String>>(1)?.and_then(key),
                    provider: row.get::<_, Option<String>>(2)?.and_then(key),
                    model: row.get::<_, Option<String>>(3)?.and_then(key),
                    outcome: row.get::<_, Option<String>>(4)?.unwrap_or_default(),
                    attempts,
                    duration: row.get(6)?,
                },
            ))
        })?;
        for row in rows {
            let (date, row) = row?;
            total.decision(&row);
            if let Some(day) = daily.get_mut(&date) {
                day.decision(&row);
            }
            agents.entry(row.agent.clone()).or_default().decision(&row);
            providers
                .entry(row.provider.clone())
                .or_default()
                .decision(&row);
            models.entry(row.model.clone()).or_default().decision(&row);
        }
        let usage_sql = super::value::usage_window_sql(",date(u.ts,'unixepoch','localtime')");
        let mut stmt = self.conn.prepare(&usage_sql)?;
        let rows = stmt.query_map(params![window.start_ts, window.end_ts], |row| {
            Ok((
                row.get::<_, String>(13)?,
                super::value::read_usage_record(row)?,
            ))
        })?;
        for row in rows {
            let (date, row) = row?;
            if row.price_snapshot.as_ref().is_some_and(|price| {
                !price.applies(&row.provider, &row.model) || price.basis == "user-benchmark"
            }) || row.benchmark_snapshot.as_ref().is_some_and(|price| {
                !price.applies(&row.provider, &row.model) || price.basis != "user-benchmark"
            }) {
                return Err(AnalyticsError::Storage);
            }
            total.usage(&row);
            if let Some(day) = daily.get_mut(&date) {
                day.usage(&row);
            }
            agents
                .entry(key(row.agent.clone()))
                .or_default()
                .usage(&row);
            providers
                .entry(key(row.provider.clone()))
                .or_default()
                .usage(&row);
            models
                .entry(key(row.model.clone()))
                .or_default()
                .usage(&row);
        }
        let summary = total.finish();
        validate_amounts(&summary.usage.prices)?;
        Ok((
            summary,
            daily
                .into_iter()
                .map(|(date, value)| Day {
                    date,
                    metrics: value.finish(),
                })
                .collect(),
            Groups {
                agents: groups(agents),
                providers: groups(providers),
                models: groups(models),
            },
        ))
    }
    fn local_dates(&self, start: &str, end: &str) -> rusqlite::Result<Vec<String>> {
        let mut stmt=self.conn.prepare("WITH RECURSIVE days(day) AS(SELECT ?1 UNION ALL SELECT date(day,'+1 day') FROM days WHERE date(day,'+1 day')<?2) SELECT day FROM days")?;
        let rows = stmt.query_map(params![start, end], |row| row.get(0))?;
        rows.collect()
    }
}
fn groups(mut values: BTreeMap<Option<String>, Accumulator>) -> Vec<GroupRow> {
    // Unknown provenance always retains a visible row instead of disappearing
    // into the named groups' overflow bucket.
    let unknown = values.remove(&None);
    let named_limit = if unknown.is_some() { 19 } else { 20 };
    let mut named: Vec<_> = values.into_iter().collect();
    let order = |(ka, a): &(Option<String>, Accumulator),
                 (kb, b): &(Option<String>, Accumulator)| {
        b.metrics
            .requests
            .total
            .cmp(&a.metrics.requests.total)
            .then(b.metrics.usage.records.cmp(&a.metrics.usage.records))
            .then(ka.cmp(kb))
    };
    named.sort_by(order);
    let overflow = named.split_off(named.len().min(named_limit));
    if let Some(unknown) = unknown {
        named.push((None, unknown));
    }
    named.sort_by(order);
    let mut output: Vec<_> = named
        .into_iter()
        .map(|(key, value)| {
            let metrics = value.finish();
            GroupRow {
                key,
                other: false,
                requests: metrics.requests,
                usage: metrics.usage,
            }
        })
        .collect();
    if !overflow.is_empty() {
        let mut other = Accumulator::default();
        for (_, value) in overflow {
            other.merge(value);
        }
        let metrics = other.finish();
        output.push(GroupRow {
            key: None,
            other: true,
            requests: metrics.requests,
            usage: metrics.usage,
        });
    }
    output
}

fn complete_price(value: &Usage) -> bool {
    value.records > 0
        && value.prices.directory.valued == value.records
        && value.prices.directory.partial_valued == 0
        && value.prices.directory.fallback_valued == 0
}
fn change(current: f64, previous: f64, gate: Option<&'static str>) -> Change {
    if let Some(reason) = gate {
        Change {
            rate: None,
            reason: Some(reason),
        }
    } else if previous == 0.0 {
        Change {
            rate: None,
            reason: Some("no_baseline"),
        }
    } else {
        let rate = (current - previous) / previous;
        if rate.is_finite() {
            Change {
                rate: Some(rate),
                reason: None,
            }
        } else {
            Change {
                rate: None,
                reason: Some("incomplete_pricing"),
            }
        }
    }
}
fn validate_amounts(value: &Prices) -> Result<(), AnalyticsError> {
    if [
        &value.directory,
        &value.declared,
        &value.legacy,
        &value.benchmark,
    ]
    .iter()
    .any(|price| price.usd.is_some_and(|value| !value.is_finite()))
    {
        Err(AnalyticsError::Storage)
    } else {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const NOW: u64 = 2_000_000_000;
    fn context() -> AnalyticsContext<'static> {
        AnalyticsContext {
            now: NOW,
            retention_since: 0,
            pending_timestamps: &[],
            active_inference: false,
        }
    }

    #[test]
    fn only_unsettled_records_in_the_selected_window_raise_the_hint() {
        let db = Ledger::open_personal(":memory:").unwrap();
        let start = "2024-05-01";
        let end = "2024-05-02";
        let bounds = db.analytics_window(start, end, NOW).unwrap();
        for (at, pending) in [
            (bounds.start_ts - 1, false),
            (bounds.start_ts, true),
            (bounds.end_ts - 1, true),
            (bounds.end_ts, false),
        ] {
            let report = db
                .analytics(
                    start,
                    end,
                    false,
                    AnalyticsContext {
                        pending_timestamps: &[at],
                        ..context()
                    },
                )
                .unwrap();
            assert_eq!(report.pending_settlement, pending);
            assert_eq!(report.summary.requests.total, 0);
            assert!(report.applications.is_empty());
        }
    }

    #[test]
    fn application_calendar_and_quota_keep_their_own_day_and_month_boundaries() {
        let mut db = Ledger::open_personal(":memory:").unwrap();
        let may = db
            .analytics_window("2024-05-01", "2024-05-02", NOW)
            .unwrap()
            .start_ts;
        db.create_client("notes", "Notes", &"1".repeat(64), may as i64 - 86_400)
            .unwrap();
        let mut sent = Vec::new();
        for (offset, outcome, calendar_calls) in [
            (-1, "ok", 1),
            (0, "ok", 1),
            (3 * 3600, "ok", 2),
            (8 * 3600 - 1, "client-call-limit", 3),
            (8 * 3600, "ok", 4),
            (86_400, "ok", 1),
        ] {
            let ts = (may as i64 + offset) as u64;
            let id = format!("request-{ts}");
            if outcome == "ok" {
                db.begin_client_request("notes", &id, ts).unwrap();
                db.settle_client_budget(&id, true, false, &[]).unwrap();
                sent.push(ts);
            }
            db.conn.execute("INSERT INTO decisions(ts,client_id,request_id,outcome,input_tokens,output_tokens)
                VALUES(?1,'notes',?2,?3,?4,?5)", params![ts,id,outcome,(outcome=="ok").then_some(11),(outcome=="ok").then_some(3)]).unwrap();
            let usage = db.local_application_usage(ts).unwrap();
            let today = &usage.today[0];
            assert_eq!(today.requests, calendar_calls);
            let denied = u64::from((8 * 3600 - 1..86_400).contains(&offset));
            assert_eq!(today.ok, calendar_calls - denied);
            assert_eq!(today.input, Some(today.ok * 11));
            assert_eq!(today.missing_tokens, denied);
            assert_eq!(
                usage.month[0].requests,
                if offset == 86_400 { 5 } else { calendar_calls }
            );
            let budget = db.client_budget("notes", ts).unwrap();
            assert_eq!(
                budget.day.calls,
                sent.iter().filter(|&&t| t / 86_400 == ts / 86_400).count() as u64
            );
        }
    }

    #[test]
    fn cap_rejects_either_dataset_without_truncating() {
        for table in ["decisions", "usage"] {
            let ledger = Ledger::open(":memory:").unwrap();
            let at = ledger
                .analytics_window("2024-01-01", "2024-01-02", NOW)
                .unwrap()
                .start_ts;
            ledger.conn.execute_batch(&format!("WITH RECURSIVE n(x) AS(SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<100003) INSERT INTO {table}(ts) SELECT {at} FROM n")).unwrap();
            let bounded: (u64, u64) = ledger
                .conn
                .query_row(WINDOW_COUNTS_SQL, params![at, at + 1], |row| {
                    Ok((row.get(0)?, row.get(1)?))
                })
                .unwrap();
            assert_eq!(
                if table == "decisions" {
                    bounded.0
                } else {
                    bounded.1
                },
                100001
            );
            assert!(matches!(
                ledger.analytics("2024-01-01", "2024-01-02", false, context()),
                Err(AnalyticsError::TooLarge)
            ));
            assert!(ledger.conn.is_autocommit());
        }
    }
    #[test]
    fn exact_cap_and_zero_unknown_group_are_retained() {
        let ledger = Ledger::open(":memory:").unwrap();
        let at = ledger
            .analytics_window("2024-01-01", "2024-01-02", NOW)
            .unwrap()
            .start_ts;
        ledger.conn.execute_batch(&format!("WITH RECURSIVE n(x) AS(SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<100000) INSERT INTO decisions(ts) SELECT {at} FROM n")).unwrap();
        let report = ledger
            .analytics("2024-01-01", "2024-01-02", false, context())
            .unwrap();
        assert_eq!(report.summary.requests.total, 100000);
        assert_eq!(report.summary.requests.attempt_known_requests, 0);
        assert_eq!(report.groups.agents[0].key, None);
        assert!(ledger.conn.is_autocommit());
    }
    #[test]
    fn legacy_rows_use_existing_benchmark_without_creating_price_evidence() {
        let ledger = Ledger::open(":memory:").unwrap();
        let at = ledger
            .analytics_window("2024-01-01", "2024-01-02", NOW)
            .unwrap()
            .start_ts;
        ledger.conn.execute("INSERT INTO usage(ts,agent,provider,model,input_tokens,output_tokens,accounting) VALUES(?1,'tool','legacy','glm-4.5-flash',100,10,'reported')",[at]).unwrap();
        let old = ledger.value_summary(at, at + 1).unwrap();
        let report = ledger
            .analytics("2024-01-01", "2024-01-02", false, context())
            .unwrap();
        assert_eq!(
            report.summary.usage.prices.legacy.usd,
            old.api_equivalent_usd
        );
        assert_eq!(report.summary.usage.prices.directory.priced, 0);
        assert_eq!(report.summary.usage.input.tokens, None);
        assert_eq!(report.summary.usage.reported_input.tokens, Some(100));
        assert_eq!(report.summary.usage.output.tokens, Some(10));
        assert_eq!(
            report.groups.agents[0].usage.reported_input.tokens,
            Some(100)
        );
        let rows: u64 = ledger
            .conn
            .query_row("SELECT COUNT(*) FROM usage_details", [], |row| row.get(0))
            .unwrap();
        assert_eq!(rows, 0);
    }
    #[test]
    fn storage_error_is_not_an_empty_result() {
        let ledger = Ledger::open(":memory:").unwrap();
        ledger.conn.execute("DROP TABLE usage_details", []).unwrap();
        assert!(matches!(
            ledger.analytics("2024-01-01", "2024-01-02", false, context()),
            Err(AnalyticsError::Storage)
        ));
        assert!(ledger.conn.is_autocommit());
    }
}
