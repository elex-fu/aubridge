//! Per-grant UTC calendar windows. Admission and settlement are durable before the next
//! request. Clearing receipt history must never reset these counters or reuse a grant.
use crate::{Accounting, ClientConnectionError, Ledger, UsageRecord};
use rusqlite::{params, Connection, OptionalExtension, Row, Transaction};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub(super) fn migrate(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    tx.execute_batch("CREATE TABLE client_budget_config(client TEXT PRIMARY KEY, revision INTEGER NOT NULL, policy TEXT NOT NULL);
        CREATE TABLE client_budget_daily(client TEXT NOT NULL, day INTEGER NOT NULL, calls INTEGER NOT NULL,
          tokens INTEGER NOT NULL, incomplete INTEGER NOT NULL, equivalent REAL NOT NULL, priced INTEGER NOT NULL,
          unpriced INTEGER NOT NULL, PRIMARY KEY(client,day));
        CREATE TABLE client_budget_pending(request TEXT PRIMARY KEY, client TEXT NOT NULL, day INTEGER NOT NULL);
        CREATE INDEX idx_budget_pending_day ON client_budget_pending(client,day);
        CREATE TABLE client_budget_epoch(started INTEGER NOT NULL);
        INSERT INTO client_budget_epoch VALUES(unixepoch());
        PRAGMA user_version=3;")
}
pub(super) fn check_schema(conn: &Connection) -> rusqlite::Result<()> {
    for table in [
        "client_budget_daily",
        "client_budget_config",
        "client_budget_pending",
    ] {
        conn.prepare(&format!("SELECT * FROM {table} LIMIT 0"))?;
    }
    conn.query_row("SELECT started FROM client_budget_epoch", [], |r| {
        r.get::<_, u64>(0)
    })
    .map(|_| ())
}

pub use manifest::client_budget::Policy;

#[derive(Default, Debug, Serialize)]
pub struct Window {
    pub reset_at: u64,
    pub calls: u64,
    pub remaining_calls: Option<u64>,
    pub tokens: u64,
    pub incomplete: u64,
    pub pending: u64,
    pub api_equivalent_usd: Option<f64>,
    pub unpriced: u64,
}
#[derive(Debug, Serialize)]
pub struct Report {
    pub revision: u64,
    pub policy: Policy,
    pub day: Window,
    pub week: Window,
    pub month: Window,
    pub tracking_since: u64,
    pub block: Option<Block>,
}
#[derive(Copy, Clone, Debug, PartialEq, Serialize)]
pub struct Block {
    pub code: &'static str,
    pub retry_at: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CallLimitSnapshot {
    pub day_reset_at: u64,
    pub week_reset_at: Option<u64>,
    pub month_reset_at: u64,
    pub day_calls: u64,
    pub week_calls: Option<u64>,
    pub month_calls: u64,
}

#[derive(Default)]
pub struct BudgetEditGuard<'a> {
    pub snapshot: Option<&'a CallLimitSnapshot>,
    pub preserve_weekly_calls: bool,
    pub preserve_weekly_tokens: bool,
}

impl CallLimitSnapshot {
    fn still_blocked_at(&self, report: &Report) -> bool {
        report
            .block
            .is_some_and(|block| block.code == "client-call-limit")
            && report.day.reset_at == self.day_reset_at
            && report.month.reset_at == self.month_reset_at
            && report.day.calls == self.day_calls
            && report.month.calls == self.month_calls
            && report.day.pending == 0
            && report.month.pending == 0
            && (!report.policy.has_weekly_limits()
                || (Some(report.week.reset_at) == self.week_reset_at
                    && Some(report.week.calls) == self.week_calls
                    && report.week.pending == 0))
    }
}

struct Periods {
    day: u64,
    next_week: u64,
    month: u64,
    next_month: u64,
    tracking_since: u64,
}

impl Periods {
    fn read(conn: &Connection, now: u64) -> rusqlite::Result<Self> {
        conn.query_row(
            "SELECT unixepoch(?1,'unixepoch','start of month'),
                    unixepoch(?1,'unixepoch','start of month','+1 month'),
                    unixepoch(?1,'unixepoch','start of day','+1 day','weekday 1'), started
             FROM client_budget_epoch",
            [now],
            |r| {
                Ok(Self {
                    day: now / 86400 * 86400,
                    month: r.get(0)?,
                    next_month: r.get(1)?,
                    next_week: r.get(2)?,
                    tracking_since: r.get(3)?,
                })
            },
        )
    }

    fn next_day(&self) -> u64 {
        self.day + 86400
    }

    fn week(&self) -> u64 {
        // The first week containing Unix timestamps starts before the epoch.
        self.next_week.saturating_sub(7 * 86_400)
    }
}

fn read_window(row: &Row<'_>, offset: usize) -> rusqlite::Result<Window> {
    Ok(Window {
        reset_at: row.get(offset)?,
        calls: row.get(offset + 1)?,
        tokens: row.get(offset + 2)?,
        incomplete: row.get(offset + 3)?,
        api_equivalent_usd: row.get(offset + 4)?,
        unpriced: row.get(offset + 5)?,
        pending: row.get(offset + 6)?,
        remaining_calls: None,
    })
}

fn build_report(
    config: Option<(u64, String)>,
    windows: [Window; 3],
    tracking_since: u64,
    now: u64,
) -> rusqlite::Result<Report> {
    let (revision, policy): (_, Policy) = match config {
        Some((rev, json)) => (
            rev,
            serde_json::from_str(&json).map_err(|_| rusqlite::Error::InvalidQuery)?,
        ),
        None => (0, Policy::default()),
    };
    if !policy.valid() {
        return Err(rusqlite::Error::InvalidQuery);
    }
    let [mut day, mut week, mut month] = windows;
    let mut block: Option<Block> = None;
    let mut waiting = false;
    // A week can extend past month end. Use the latest exhausted window's reset.
    for (w, tokens, calls) in [
        (&mut month, policy.monthly_tokens, policy.monthly_calls),
        (&mut week, policy.weekly_tokens, policy.weekly_calls),
        (&mut day, policy.daily_tokens, policy.daily_calls),
    ] {
        w.remaining_calls = calls.map(|cap| cap.saturating_sub(w.calls.saturating_add(w.pending)));
        let code = if calls.is_some_and(|n| w.calls >= n) {
            "client-call-limit"
        } else if policy.stop_at_tokens && tokens.is_some_and(|n| w.tokens >= n) {
            "client-token-limit"
        } else if policy.stop_at_tokens && tokens.is_some() && w.incomplete > 0 {
            "client-usage-unknown"
        } else {
            waiting |= w.pending > 0
                && ((tokens.is_some() && policy.stop_at_tokens) || w.remaining_calls == Some(0));
            continue;
        };
        if block.is_none_or(|active| w.reset_at > active.retry_at) {
            block = Some(Block {
                code,
                retry_at: w.reset_at,
            });
        }
    }
    if block.is_none() && waiting {
        block = Some(Block {
            code: "client-usage-pending",
            retry_at: now + 3,
        });
    }
    Ok(Report {
        revision,
        policy,
        day,
        week,
        month,
        tracking_since,
        block,
    })
}

fn report(conn: &Connection, client: &str, now: u64) -> rusqlite::Result<Report> {
    let config = conn
        .query_row(
            "SELECT revision,policy FROM client_budget_config WHERE client=?1",
            [client],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let periods = Periods::read(conn, now)?;
    let window = |start: u64, end: u64| {
        conn.query_row(
            "SELECT ?3, IFNULL(SUM(calls),0), IFNULL(SUM(tokens),0), IFNULL(SUM(incomplete),0),
                    CASE WHEN SUM(priced)>0 THEN SUM(equivalent) END, IFNULL(SUM(unpriced),0),
                    (SELECT COUNT(*) FROM client_budget_pending WHERE client=?1 AND day>=?2 AND day<?3)
             FROM client_budget_daily WHERE client=?1 AND day>=?2 AND day<?3",
            params![client, start, end],
            |r| read_window(r, 0),
        )
    };
    build_report(
        config,
        [
            window(periods.day, periods.next_day())?,
            window(periods.week(), periods.next_week)?,
            window(periods.month, periods.next_month)?,
        ],
        periods.tracking_since,
        now,
    )
}

impl Ledger {
    pub fn client_budgets(&self, now: u64) -> rusqlite::Result<BTreeMap<String, Report>> {
        let periods = Periods::read(&self.conn, now)?;
        // The per-client day indexes bound each lookup to the requested UTC window.
        let mut statement = self.conn.prepare(
            "WITH periods (slot, start_day, end_day) AS (VALUES (0,?1,?2), (1,?3,?4), (2,?5,?6))
             SELECT c.id, p.slot, p.end_day, IFNULL(SUM(d.calls),0),
                    IFNULL(SUM(d.tokens),0), IFNULL(SUM(d.incomplete),0),
                    CASE WHEN SUM(d.priced)>0 THEN SUM(d.equivalent) END, IFNULL(SUM(d.unpriced),0),
                    (SELECT COUNT(*) FROM client_budget_pending
                     WHERE client=c.id AND day>=p.start_day AND day<p.end_day)
               FROM client_connections c CROSS JOIN periods p
               LEFT JOIN client_budget_daily d ON d.client=c.id AND d.day>=p.start_day AND d.day<p.end_day
               GROUP BY c.id, p.slot",
        )?;
        let mut rows = statement.query(params![
            periods.day,
            periods.next_day(),
            periods.week(),
            periods.next_week,
            periods.month,
            periods.next_month
        ])?;
        let mut windows = BTreeMap::<String, [Window; 3]>::new();
        while let Some(row) = rows.next()? {
            let periods = windows.entry(row.get(0)?).or_default();
            periods[row.get::<_, usize>(1)?] = read_window(row, 2)?;
        }
        let mut configs = self.conn.prepare(
            "SELECT c.id, b.revision, b.policy FROM client_connections c
             LEFT JOIN client_budget_config b ON b.client=c.id",
        )?;
        let mut rows = configs.query([])?;
        let mut reports = BTreeMap::new();
        while let Some(row) = rows.next()? {
            let id: String = row.get(0)?;
            let config = match row.get(1)? {
                Some(revision) => Some((revision, row.get(2)?)),
                None => None,
            };
            let windows = windows.remove(&id).ok_or(rusqlite::Error::InvalidQuery)?;
            reports.insert(
                id,
                build_report(config, windows, periods.tracking_since, now)?,
            );
        }
        Ok(reports)
    }
    pub fn client_budget(&self, client: &str, now: u64) -> rusqlite::Result<Report> {
        self.conn.query_row(
            "SELECT 1 FROM client_connections WHERE id=?1",
            [client],
            |_| Ok(()),
        )?;
        report(&self.conn, client, now)
    }
    pub fn set_client_budget(
        &mut self,
        client: &str,
        revision: u64,
        policy: &Policy,
        now: u64,
    ) -> Result<Report, ClientConnectionError> {
        self.set_client_budget_if_current(
            client,
            revision,
            policy,
            BudgetEditGuard::default(),
            || now,
        )
    }

    pub fn set_client_budget_if_current(
        &mut self,
        client: &str,
        revision: u64,
        policy: &Policy,
        guard: BudgetEditGuard<'_>,
        clock: impl FnOnce() -> u64,
    ) -> Result<Report, ClientConnectionError> {
        let tx = self
            .conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let now = clock();
        let active: Option<bool> = tx
            .query_row(
                "SELECT disabled_at IS NULL AND paused=0 AND (expires_at IS NULL OR expires_at > ?2)
                 FROM client_connections WHERE id=?1",
                params![client, now],
                |r| r.get(0),
            )
            .optional()?;
        if active.is_none() {
            return Err(ClientConnectionError::NotFound);
        }
        let current = report(&tx, client, now)?;
        if active != Some(true)
            || !policy.valid()
            || current.revision != revision
            || guard.preserve_weekly_calls && current.policy.weekly_calls != policy.weekly_calls
            || guard.preserve_weekly_tokens && current.policy.weekly_tokens != policy.weekly_tokens
            || guard
                .snapshot
                .is_some_and(|expected| !expected.still_blocked_at(&current))
        {
            return Err(ClientConnectionError::Conflict);
        }
        let json = serde_json::to_string(policy).map_err(|_| rusqlite::Error::InvalidQuery)?;
        tx.execute("INSERT INTO client_budget_config VALUES(?1,?2,?3) ON CONFLICT(client) DO UPDATE SET revision=excluded.revision,policy=excluded.policy",params![client,revision+1,json])?;
        let current = report(&tx, client, now)?;
        tx.commit()?;
        Ok(current)
    }
    pub fn begin_client_request(
        &mut self,
        client: &str,
        id: &str,
        now: u64,
    ) -> rusqlite::Result<Option<Block>> {
        let tx = self
            .conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        if tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM client_budget_config WHERE client=?1)",
            [client],
            |r| r.get::<_, bool>(0),
        )? {
            if let Some(block) = report(&tx, client, now)?.block {
                return Ok(Some(block));
            }
        }
        tx.execute(
            "INSERT INTO client_budget_pending(request,client,day) VALUES(?1,?2,?3)",
            params![id, client, now / 86400 * 86400],
        )?;
        tx.commit()?;
        Ok(None)
    }
    pub fn settle_client_budget(
        &mut self,
        id: &str,
        sent: bool,
        unknown: bool,
        usage: &[UsageRecord],
    ) -> rusqlite::Result<()> {
        let tx = self
            .conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let (client, day): (String, u64) = tx.query_row(
            "SELECT client,day FROM client_budget_pending WHERE request=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        if sent {
            let mut tokens = 0u64;
            let mut usd = 0.0;
            let mut priced = 0;
            let mut unpriced = usize::from(unknown);
            let mut incomplete = unknown;
            for u in usage {
                let cache = if u.input_includes_cache == Some(false) {
                    u.cache_read_tokens
                        .unwrap_or(0)
                        .saturating_add(u.cache_write_tokens.unwrap_or(0))
                } else {
                    0
                };
                tokens = tokens
                    .saturating_add(u.input_tokens.unwrap_or(0))
                    .saturating_add(u.output_tokens.unwrap_or(0))
                    .saturating_add(cache);
                incomplete |= u.accounting != Accounting::Reported
                    || u.input_tokens.is_none()
                    || u.output_tokens.is_none();
                if let Some(e) = u.estimate() {
                    usd += e.api_equivalent_usd;
                    priced += 1;
                    unpriced += usize::from(e.partial_usage);
                } else {
                    unpriced += 1;
                }
            }
            tx.execute(
                "INSERT INTO client_budget_daily VALUES(?1,?2,1,?3,?4,?5,?6,?7)
                ON CONFLICT(client,day) DO UPDATE SET calls=calls+1,tokens=tokens+excluded.tokens,
                incomplete=incomplete+excluded.incomplete,equivalent=equivalent+excluded.equivalent,
                priced=priced+excluded.priced,unpriced=unpriced+excluded.unpriced",
                params![client, day, tokens, incomplete, usd, priced, unpriced],
            )?;
        }
        tx.execute("DELETE FROM client_budget_pending WHERE request=?1", [id])?;
        tx.commit()
    }
}

#[cfg(test)]
mod tests {
    mod weekly;
    use super::*;
    fn setup(db: &mut Ledger) {
        for (id, h) in [("a", "1"), ("b", "2")] {
            db.create_client(id, "同名", &h.repeat(64), 1).unwrap();
        }
    }
    fn tokens(n: u64) -> Policy {
        Policy {
            daily_tokens: Some(n),
            stop_at_tokens: true,
            ..Default::default()
        }
    }
    fn usage(tokens: u64) -> UsageRecord {
        UsageRecord {
            input_tokens: Some(tokens),
            output_tokens: Some(2),
            accounting: Accounting::Reported,
            input_includes_cache: Some(true),
            ..Default::default()
        }
    }

    #[test]
    fn extra_call_confirmation_cannot_raise_the_limit_in_a_new_window() {
        let mut db = Ledger::open_personal(":memory:").unwrap();
        setup(&mut db);
        // The last second of January. The next second resets both windows.
        let end = 31 * 86_400;
        let original = Policy {
            daily_calls: Some(0),
            monthly_calls: Some(0),
            ..Default::default()
        };
        let next = Policy {
            daily_calls: Some(1),
            monthly_calls: Some(1),
            ..original.clone()
        };
        let report = db.set_client_budget("a", 0, &original, end - 1).unwrap();
        let mut snapshot = CallLimitSnapshot {
            day_reset_at: report.day.reset_at,
            week_reset_at: None,
            month_reset_at: report.month.reset_at,
            day_calls: report.day.calls,
            week_calls: None,
            month_calls: report.month.calls,
        };
        let save = |db: &mut Ledger, s: &CallLimitSnapshot| {
            db.set_client_budget_if_current(
                "a",
                report.revision,
                &next,
                BudgetEditGuard {
                    snapshot: Some(s),
                    ..Default::default()
                },
                || end,
            )
        };
        assert!(matches!(
            save(&mut db, &snapshot),
            Err(ClientConnectionError::Conflict)
        ));
        let fresh = db.client_budget("a", end).unwrap();
        assert_eq!(fresh.policy, original);
        assert_eq!(fresh.revision, report.revision);
        snapshot.day_reset_at = fresh.day.reset_at;
        snapshot.month_reset_at = fresh.month.reset_at;
        snapshot.day_calls += 1;
        assert!(matches!(
            save(&mut db, &snapshot),
            Err(ClientConnectionError::Conflict)
        ));
        snapshot.day_calls = fresh.day.calls;
        let saved = save(&mut db, &snapshot).unwrap();
        assert_eq!(saved.policy, next);
        assert_eq!(saved.day.remaining_calls, Some(1));
        assert_eq!(saved.month.remaining_calls, Some(1));
        assert!(saved.block.is_none());
    }

    #[test]
    fn batch_matches_details_for_unlimited_disabled_missing_and_pending_usage() {
        let mut db = Ledger::open_personal(":memory:").unwrap();
        setup(&mut db);
        db.create_client("idle", "同名", &"3".repeat(64), 1)
            .unwrap();
        let initial = Policy {
            daily_calls: Some(5),
            monthly_calls: Some(8),
            ..Default::default()
        };
        db.set_client_budget("a", 0, &initial, 60).unwrap();
        db.begin_client_request("a", "previous-day", 60).unwrap();
        db.settle_client_budget("previous-day", true, false, &[usage(14)])
            .unwrap();
        db.begin_client_request("a", "pending", 86500).unwrap();
        db.begin_client_request("b", "unknown", 86500).unwrap();
        db.settle_client_budget("unknown", true, true, &[]).unwrap();
        db.mutate_client("b", 1, None, 86501).unwrap();
        let limited = Policy {
            daily_calls: Some(0),
            ..initial
        };
        db.set_client_budget("a", 1, &limited, 86502).unwrap();

        let reports = db.client_budgets(86503).unwrap();
        assert_eq!(reports.len(), 3);
        assert_eq!(reports["a"].day.remaining_calls, Some(0));
        assert_eq!(reports["a"].month.remaining_calls, Some(6));
        assert_eq!(reports["a"].day.pending, 1);
        assert_eq!(reports["a"].month.tokens, 16);
        assert_eq!(reports["b"].day.incomplete, 1);
        assert_eq!(reports["b"].day.remaining_calls, None);
        assert_eq!(reports["b"].day.api_equivalent_usd, None);
        assert_eq!(reports["idle"].month.calls, 0);
        for (id, report) in reports {
            let detail = db.client_budget(&id, 86503).unwrap();
            assert_eq!(
                serde_json::to_value(report).unwrap(),
                serde_json::to_value(detail).unwrap()
            );
        }
    }

    #[test]
    fn token_limits_cache_and_history_clear_are_scoped_to_the_grant() {
        let mut db = Ledger::open_personal(":memory:").unwrap();
        setup(&mut db);
        db.set_client_budget("a", 0, &tokens(14), 10).unwrap();
        assert!(db.begin_client_request("a", "one", 12).unwrap().is_none());
        assert_eq!(
            db.begin_client_request("a", "two", 12)
                .unwrap()
                .unwrap()
                .code,
            "client-usage-pending"
        );
        assert!(db.begin_client_request("b", "b-one", 12).unwrap().is_none());
        let u = UsageRecord {
            cache_read_tokens: Some(3),
            cache_write_tokens: Some(1),
            input_includes_cache: Some(false),
            ..usage(8)
        };
        db.settle_client_budget("one", true, false, &[u]).unwrap();
        db.settle_client_budget(
            "b-one",
            true,
            false,
            &[UsageRecord {
                cache_read_tokens: Some(1),
                ..usage(1)
            }],
        )
        .unwrap();
        db.clear_request_history(&[]).unwrap();
        let r = db.client_budget("a", 24).unwrap();
        assert_eq!(
            (
                r.day.tokens,
                r.month.calls,
                r.day.unpriced,
                r.month.api_equivalent_usd
            ),
            (14, 1, 1, None)
        );
        assert_eq!(
            r.block.unwrap(),
            Block {
                code: "client-token-limit",
                retry_at: 86400
            }
        );
        assert_eq!(db.client_budget("b", 24).unwrap().day.tokens, 3);
        assert!(db
            .begin_client_request("a", "tomorrow", 86401)
            .unwrap()
            .is_none());
        assert!(db.set_client_budget("a", 0, &tokens(90), 24).is_err());
    }
    #[test]
    fn interrupted_requests_remain_reserved_after_reopen_and_partial_usage_never_becomes_free() {
        let tmp =
            std::env::temp_dir().join(format!("aub-budget-reopen-{}.sqlite", std::process::id()));
        {
            let mut db = Ledger::open_personal(&tmp).unwrap();
            setup(&mut db);
            db.set_client_budget(
                "a",
                0,
                &Policy {
                    monthly_tokens: Some(20),
                    stop_at_tokens: true,
                    ..Default::default()
                },
                1,
            )
            .unwrap();
            db.begin_client_request("a", "open", 86399).unwrap();
        }
        {
            let mut db = Ledger::open_personal(&tmp).unwrap();
            assert_eq!(
                db.begin_client_request("a", "later", 86401)
                    .unwrap()
                    .unwrap()
                    .code,
                "client-usage-pending"
            );
            db.settle_client_budget(
                "open",
                true,
                true,
                &[UsageRecord {
                    output_tokens: None,
                    ..usage(3)
                }],
            )
            .unwrap();
            let r = db.client_budget("a", 86402).unwrap();
            assert_eq!(
                (r.day.tokens, r.month.tokens, r.month.incomplete),
                (0, 3, 1)
            );
            assert_eq!(
                r.block.unwrap(),
                Block {
                    code: "client-usage-unknown",
                    retry_at: 2678400
                }
            );
            assert!(db
                .begin_client_request("a", "feb", 2678400)
                .unwrap()
                .is_none());
        }
        std::fs::remove_file(tmp).unwrap();
    }
    #[test]
    fn concurrent_call_cap_reserves_slots_and_warn_only_does_not_block() {
        let mut db = Ledger::open_personal(":memory:").unwrap();
        setup(&mut db);
        let p = Policy {
            daily_calls: Some(2),
            daily_tokens: Some(1),
            monthly_usd_alert: Some(0.5),
            ..Default::default()
        };
        db.set_client_budget("a", 0, &p, 1).unwrap();
        for id in ["1", "2"] {
            assert_eq!(db.begin_client_request("a", id, 2).unwrap(), None);
        }
        assert_eq!(
            db.begin_client_request("a", "3", 2).unwrap().unwrap().code,
            "client-usage-pending"
        );
        db.settle_client_budget("1", false, false, &[]).unwrap(); // refused before dispatch
        assert_eq!(db.begin_client_request("a", "3", 2).unwrap(), None);
        db.settle_client_budget("2", true, true, &[]).unwrap();
        db.settle_client_budget("3", true, false, &[usage(3)])
            .unwrap();
        assert_eq!(
            db.begin_client_request("a", "4", 2).unwrap().unwrap().code,
            "client-call-limit"
        );
        db.set_client_budget(
            "a",
            1,
            &Policy {
                daily_tokens: Some(1),
                ..Default::default()
            },
            3,
        )
        .unwrap();
        assert!(db
            .begin_client_request("a", "warn-only", 3)
            .unwrap()
            .is_none());
    }
    #[test]
    fn lost_budget_tables_do_not_silently_reset_limits() {
        let mut db = Ledger::open_personal(":memory:").unwrap();
        db.conn
            .execute("DROP TABLE client_budget_daily", [])
            .unwrap();
        let tx = db.conn.transaction().unwrap();
        assert!(crate::client_connections::migrate(&tx, "registered").is_err());
    }
}
