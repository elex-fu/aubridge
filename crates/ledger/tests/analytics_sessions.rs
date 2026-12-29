//! Observed session receipts are scoped before grouping or pagination.
use ledger::{
    AnalyticsError, AnalyticsSessionFilter, CompletedRequest, DecisionRecord, Ledger, UsageRecord,
};

const START: &str = "2024-02-01";
const END: &str = "2024-02-02";
const NOW: u64 = 2_000_000_000;

fn row(ts: u64, agent: &str, session: Option<&str>) -> CompletedRequest {
    CompletedRequest {
        decision: DecisionRecord {
            ts,
            agent: agent.into(),
            session_id: session.map(str::to_owned),
            model: "requested".into(),
            served_model: Some("recorded".into()),
            provider: "source".into(),
            outcome: "ok".into(),
            attempts: "[]".into(),
            ..Default::default()
        },
        usage: vec![],
    }
}

#[test]
fn date_scoped_receipts_keep_agent_and_child_sessions_distinct() {
    let ledger = Ledger::open(":memory:").unwrap();
    let window = ledger.analytics_window(START, END, NOW).unwrap();
    let ts = window.start_ts;
    let mut first = row(ts, "codex", Some("shared"));
    first.decision.input_tokens = Some(0);
    first.decision.output_tokens = Some(3);
    first.decision.duration_ms = Some(0);
    first.decision.purpose = Some("normal".into());
    first.usage = vec![UsageRecord {
        ts,
        agent: "codex".into(),
        input_tokens: Some(99_999),
        output_tokens: Some(99_999),
        ..Default::default()
    }];
    let mut second = row(ts + 10, "codex", Some("shared"));
    second.decision.outcome = "upstream_error".into();
    second.decision.input_tokens = Some(7);
    second.decision.duration_ms = Some(9_999);
    second.decision.provider = "fallback".into();
    second.decision.served_model = None;
    second.decision.attempts = r#"[{"id":"first"},{"id":"fallback"}]"#.into();
    let mut other_agent = row(ts + 20, "claude", Some("shared"));
    other_agent.decision.outcome = "cancelled".into();
    let mut child = row(ts + 30, "codex", Some("child"));
    child.decision.parent_session_id = Some("shared".into());
    let mut before = row(ts - 1, "codex", Some("shared"));
    before.decision.parent_session_id = Some("outside".into());
    before.decision.input_tokens = Some(999);
    ledger
        .record_requests(&[
            first,
            second,
            other_agent,
            child,
            before,
            row(window.end_ts, "codex", Some("shared")),
            row(ts, "codex", None),
            row(ts, "codex", Some("")),
            row(ts, "codex", Some(" \t")),
        ])
        .unwrap();
    let page = ledger
        .analytics_sessions(START, END, AnalyticsSessionFilter::default(), NOW)
        .unwrap();
    assert_eq!(page.sessions.len(), 3);
    assert!(page.next.is_none());
    let session = page
        .sessions
        .iter()
        .find(|session| session.agent.as_deref() == Some("codex") && session.session_id == "shared")
        .unwrap();
    assert_eq!((session.first_ts, session.last_ts), (ts, ts + 10));
    assert!(session.parent_session_ids.is_empty());
    assert_eq!(session.requests.total, 2);
    assert_eq!(session.requests.ok, 1);
    assert_eq!(session.requests.failed, 1);
    assert_eq!(session.requests.success_rate, Some(0.5));
    assert_eq!(session.requests.retried_requests, 1);
    assert_eq!(session.requests.duration.p50_ms, Some(0));
    assert_eq!(session.requests.duration.p95_ms, Some(0));
    assert_eq!(session.input_tokens, Some(7));
    assert_eq!(session.output_tokens, Some(3));
    assert_eq!(session.missing_tokens, 1);
    assert_eq!(session.providers.len(), 2);
    assert_eq!(
        session.requested_models[0].key.as_deref(),
        Some("requested")
    );
    assert_eq!(session.requested_models[0].count, 2);
    assert!(session
        .recorded_models
        .iter()
        .any(|group| group.key.is_none()));
    let child = page
        .sessions
        .iter()
        .find(|s| s.session_id == "child")
        .unwrap();
    assert_eq!(child.parent_session_ids, ["shared"]);
    assert_eq!(child.requests.total, 1);
    assert_eq!(child.input_tokens, None);
    assert_eq!(child.output_tokens, None);
    let cancelled = page
        .sessions
        .iter()
        .find(|s| s.agent.as_deref() == Some("claude"))
        .unwrap();
    assert_eq!(cancelled.requests.success_rate, None);
}

#[test]
fn same_second_cursor_pages_identities_and_filters_without_losing_receipts() {
    let ledger = Ledger::open(":memory:").unwrap();
    let ts = ledger.analytics_window(START, END, NOW).unwrap().start_ts;
    ledger
        .record_requests(&[
            row(ts + 1, "a", Some("shared")),
            row(ts + 1, "b", Some("shared")),
            row(ts + 1, "c", Some("last")),
            row(ts, "a", Some("shared")),
        ])
        .unwrap();
    let first = ledger
        .analytics_sessions(
            START,
            END,
            AnalyticsSessionFilter {
                limit: 2,
                ..Default::default()
            },
            NOW,
        )
        .unwrap();
    assert_eq!(first.sessions.len(), 2);
    assert_eq!(first.sessions[0].agent.as_deref(), Some("a"));
    assert_eq!(first.sessions[0].requests.total, 2);
    let (cursor_ts, cursor_id) = first.next.as_ref().unwrap().split_once(':').unwrap();
    let second = ledger
        .analytics_sessions(
            START,
            END,
            AnalyticsSessionFilter {
                limit: 2,
                before: Some((cursor_ts.parse().unwrap(), cursor_id.parse().unwrap())),
                ..Default::default()
            },
            NOW,
        )
        .unwrap();
    assert_eq!(second.sessions.len(), 1);
    assert_eq!(second.sessions[0].agent.as_deref(), Some("b"));
    assert!(second.next.is_none());
    let exact = ledger
        .analytics_sessions(
            START,
            END,
            AnalyticsSessionFilter {
                agent: Some("a"),
                session_id: Some("shared"),
                ..Default::default()
            },
            NOW,
        )
        .unwrap();
    assert_eq!(exact.sessions.len(), 1);
    assert_eq!(exact.sessions[0].requests.total, 2);
}

#[test]
fn malformed_attempts_are_unknown_and_zero_tokens_are_preserved() {
    let ledger = Ledger::open(":memory:").unwrap();
    let ts = ledger.analytics_window(START, END, NOW).unwrap().start_ts;
    let rows: Vec<_> = ["broken", "{}", "[{}]", "[]", r#"[{"id":"a"}]"#]
        .into_iter()
        .map(|attempts| {
            let mut value = row(ts, "a", Some("s"));
            value.decision.attempts = attempts.into();
            value.decision.input_tokens = Some(0);
            value.decision.output_tokens = Some(0);
            value
        })
        .collect();
    ledger.record_requests(&rows).unwrap();
    let page = ledger
        .analytics_sessions(START, END, AnalyticsSessionFilter::default(), NOW)
        .unwrap();
    let session = &page.sessions[0];
    assert_eq!(session.requests.total, 5);
    assert_eq!(session.requests.attempt_known_requests, 2);
    assert_eq!(session.requests.retried_requests, 0);
    assert_eq!(session.requests.duration.known, 0);
    assert_eq!(session.requests.duration.missing, 5);
    assert_eq!(session.input_tokens, Some(0));
    assert_eq!(session.output_tokens, Some(0));
    assert_eq!(session.missing_tokens, 0);
}

#[test]
fn rejects_invalid_filters_cursors_and_intervals() {
    let ledger = Ledger::open(":memory:").unwrap();
    let overlong_agent = "a".repeat(257);
    let overlong_session = "s".repeat(1025);
    for filter in [
        AnalyticsSessionFilter {
            limit: 0,
            ..Default::default()
        },
        AnalyticsSessionFilter {
            limit: 101,
            ..Default::default()
        },
        AnalyticsSessionFilter {
            agent: Some(" "),
            ..Default::default()
        },
        AnalyticsSessionFilter {
            agent: Some(&overlong_agent),
            ..Default::default()
        },
        AnalyticsSessionFilter {
            session_id: Some("x\ny"),
            ..Default::default()
        },
        AnalyticsSessionFilter {
            session_id: Some(&overlong_session),
            ..Default::default()
        },
        AnalyticsSessionFilter {
            before: Some((0, 0)),
            ..Default::default()
        },
        AnalyticsSessionFilter {
            before: Some((u64::MAX, 1)),
            ..Default::default()
        },
    ] {
        assert!(matches!(
            ledger.analytics_sessions(START, END, filter, NOW),
            Err(AnalyticsError::Invalid)
        ));
    }
    assert!(matches!(
        ledger.analytics_sessions(END, START, AnalyticsSessionFilter::default(), NOW),
        Err(AnalyticsError::Invalid)
    ));
}

#[test]
fn oversized_window_fails_even_if_session_filter_matches_nothing() {
    let unique = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let path = std::env::temp_dir().join(format!(
        "aubridge-analytics-sessions-{}-{unique}.sqlite",
        std::process::id()
    ));
    {
        let ledger = Ledger::open(&path).unwrap();
        let ts = ledger.analytics_window(START, END, NOW).unwrap().start_ts;
        let conn = rusqlite::Connection::open(&path).unwrap();
        conn.execute(
            "WITH RECURSIVE rows(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM rows WHERE n<100001)
             INSERT INTO decisions(ts,agent,session_id) SELECT ?1,'a','s' FROM rows",
            [ts],
        )
        .unwrap();
        assert!(matches!(
            ledger.analytics_sessions(
                START,
                END,
                AnalyticsSessionFilter {
                    agent: Some("missing"),
                    ..Default::default()
                },
                NOW
            ),
            Err(AnalyticsError::TooLarge)
        ));
    }
    std::fs::remove_file(path).unwrap();
}
