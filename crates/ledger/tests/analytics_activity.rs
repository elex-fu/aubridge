//! Deterministic retained facts, including incomplete older receipts.
use ledger::{
    AnalyticsContext, AnalyticsSessionFilter, CompletedRequest, DecisionRecord, Ledger, UsageRecord,
};
use serde_json::{json, Value};

const NOW: u64 = 2_000_000_000;

fn report(ledger: &Ledger) -> Value {
    serde_json::to_value(
        ledger
            .analytics(
                "2024-03-01",
                "2024-03-02",
                false,
                AnalyticsContext {
                    now: NOW,
                    retention_since: 0,
                    active_inference: false,
                    pending_timestamps: &[],
                },
            )
            .unwrap(),
    )
    .unwrap()
}

fn count(rows: &Value, key: Option<&str>) -> u64 {
    rows.as_array()
        .unwrap()
        .iter()
        .find(|row| row["other"] == false && row["key"].as_str() == key)
        .map(|row| row["count"].as_u64().unwrap())
        .unwrap_or_default()
}

#[test]
fn request_activity_preserves_evidence_and_independent_usage() {
    let ledger = Ledger::open(":memory:").unwrap();
    let window = ledger
        .analytics_window("2024-03-01", "2024-03-02", NOW)
        .unwrap();
    let base = DecisionRecord {
        ts: window.start_ts,
        agent: "agent-a".into(),
        session_id: Some("same-id".into()),
        model: "requested-alias".into(),
        provider: "p2".into(),
        served_model: Some("recorded-model".into()),
        outcome: "ok".into(),
        duration_ms: Some(90),
        first_content_ms: Some(10),
        request_path: Some("/v1/messages".into()),
        attempts: json!([
            {"id":"p1","status":429,"reason":"rate-limited","protocol":"chat"},
            {"id":"p2","status":200,"chosen":true,"model":"recorded-model","model_evidence":"reported","protocol":"anthropic"}
        ]).to_string(),
        skipped: Some(json!([{"id":"p3","reason":"budget-exhausted"}]).to_string()),
        ..Default::default()
    };
    let records = vec![
        base.clone(),
        DecisionRecord {
            outcome: "stream-error".into(),
            request_path: Some("/v1/chat/completions".into()),
            attempts: json!([{"id":"p2","status":200,"chosen":true,"model":"recorded-model","model_evidence":"requested","reason":"stream-error","protocol":"chat"}]).to_string(),
            skipped: Some("[]".into()),
            duration_ms: Some(900),
            ..base.clone()
        },
        DecisionRecord {
            agent: "agent-b".into(),
            served_model: None,
            outcome: "invalid_request".into(),
            request_path: None,
            attempts: "[{\"status\":200}]".into(),
            skipped: Some("{}".into()),
            duration_ms: None,
            first_content_ms: None,
            ..base.clone()
        },
        DecisionRecord {
            session_id: None,
            outcome: "cancelled".into(),
            request_path: Some("/v1/responses/compact".into()),
            attempts: json!([{"id":"p2","chosen":true,"model":"recorded-model","model_evidence":"conflict","reason":"cancelled","protocol":"responses"}]).to_string(),
            skipped: None,
            ..base.clone()
        },
        DecisionRecord {
            session_id: Some("  ".into()),
            model: String::new(),
            served_model: None,
            outcome: "no-candidate".into(),
            request_path: Some("/v1/aubridge/verify-model".into()),
            attempts: "[]".into(),
            skipped: Some("[{\"id\":\"p4\"}]".into()),
            ..base.clone()
        },
        DecisionRecord { ts: window.end_ts, ..base },
    ];
    ledger
        .record_requests(
            &records
                .into_iter()
                .map(|decision| CompletedRequest {
                    decision,
                    usage: vec![],
                })
                .collect::<Vec<_>>(),
        )
        .unwrap();
    // Usage from an earlier failed attempt is still independently included.
    ledger
        .record(&UsageRecord {
            ts: window.start_ts,
            agent: "unlinked".into(),
            provider: "p1".into(),
            model: "usage-model".into(),
            input_tokens: Some(50),
            output_tokens: Some(4),
            ..Default::default()
        })
        .unwrap();
    let value = report(&ledger);
    assert_eq!(value["summary"]["requests"]["total"], 5);
    assert_eq!(value["summary"]["requests"]["duration"]["p95_ms"], 90);
    assert_eq!(value["summary"]["usage"]["reported_input"]["tokens"], 50);
    let activity = &value["activity"];
    assert_eq!(
        activity["sessions"],
        json!({"observed":2,"identified_requests":3,"missing_id_requests":2})
    );
    assert_eq!(
        activity["model_evidence"],
        json!({"reported":1,"requested":1,"conflict":1,"unknown":2})
    );
    let routing = &activity["routing"];
    assert_eq!(routing["known_requests"], 4);
    assert_eq!(routing["unknown_requests"], 1);
    assert_eq!(routing["attempts"], 4);
    assert_eq!(routing["retried_requests"], 1);
    assert_eq!(routing["retry_attempts"], 1);
    assert_eq!(routing["provider_switch_requests"], 1);
    assert_eq!(routing["skipped_known_requests"], 3);
    assert_eq!(routing["skipped_unknown_requests"], 2);
    assert_eq!(routing["skipped_candidates"], 2);
    assert_eq!(count(&routing["attempt_outcomes"], Some("ok")), 0);
    assert_eq!(count(&routing["attempt_outcomes"], None), 0);
    assert_eq!(count(&routing["attempt_outcomes"], Some("http:200")), 1);
    assert_eq!(count(&routing["attempt_outcomes"], Some("stream-error")), 1);
    assert_eq!(count(&routing["attempt_protocols"], Some("chat")), 2);
    assert_eq!(count(&routing["skipped_reasons"], None), 1);
    assert_eq!(activity["coverage"]["recorded_model_missing"], 2);
    assert_eq!(activity["coverage"]["request_path_missing"], 1);
    assert_eq!(activity["coverage"]["request_id_missing"], 5);
    assert_eq!(activity["coverage"]["duration_missing"], 1);
    for field in [
        "protocols",
        "outcomes",
        "requested_models",
        "recorded_models",
    ] {
        let total: u64 = activity[field]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row["requests"]["total"].as_u64().unwrap())
            .sum();
        assert_eq!(total, 5, "{field}");
    }
}

#[test]
fn activity_breakdowns_are_bounded_without_losing_unknown_or_overflow() {
    let ledger = Ledger::open(":memory:").unwrap();
    let at = ledger
        .analytics_window("2024-03-01", "2024-03-02", NOW)
        .unwrap()
        .start_ts;
    let requests: Vec<_> = (0..30)
        .map(|index| CompletedRequest {
            decision: DecisionRecord {
                ts: at,
                model: format!("model-{index:02}"),
                outcome: "ok".into(),
                attempts: json!([{"id":"source","reason":format!("reason-{index:02}")}])
                    .to_string(),
                ..Default::default()
            },
            usage: vec![],
        })
        .collect();
    ledger.record_requests(&requests).unwrap();
    let value = report(&ledger);
    let models = value["activity"]["requested_models"].as_array().unwrap();
    assert_eq!(models.len(), 21);
    assert_eq!(models.last().unwrap()["other"], true);
    assert_eq!(models.last().unwrap()["requests"]["total"], 10);
    let reasons = value["activity"]["routing"]["attempt_outcomes"]
        .as_array()
        .unwrap();
    assert_eq!(reasons.len(), 21);
    assert_eq!(reasons.last().unwrap()["count"], 10);
    assert_eq!(value["activity"]["model_evidence"]["unknown"], 30);
}

#[test]
fn selected_model_evidence_requires_one_matching_recorded_attempt() {
    let ledger = Ledger::open(":memory:").unwrap();
    let at = ledger
        .analytics_window("2024-03-01", "2024-03-02", NOW)
        .unwrap()
        .start_ts;
    let attempts = [
        json!([{"id":"source","model":"model","chosen":true}]),
        json!([{"id":"source","model":"different","chosen":true,"model_evidence":"reported"}]),
        json!([{"id":"other-source","model":"model","chosen":true,"model_evidence":"reported"}]),
        json!([
            {"id":"source","model":"model","chosen":true,"model_evidence":"reported"},
            {"id":"other-source","model":"model","chosen":true,"model_evidence":"reported"}
        ]),
    ];
    let requests: Vec<_> = attempts
        .into_iter()
        .map(|attempts| CompletedRequest {
            decision: DecisionRecord {
                ts: at,
                model: "model".into(),
                served_model: Some("model".into()),
                provider: "source".into(),
                outcome: "ok".into(),
                attempts: attempts.to_string(),
                ..Default::default()
            },
            usage: vec![],
        })
        .collect();
    ledger.record_requests(&requests).unwrap();
    assert_eq!(
        report(&ledger)["activity"]["model_evidence"],
        json!({
            "reported":0,"requested":0,"conflict":0,"unknown":4,
        })
    );
}

#[test]
fn nonblank_session_identifiers_keep_their_exact_bytes() {
    let ledger = Ledger::open(":memory:").unwrap();
    let at = ledger
        .analytics_window("2024-03-01", "2024-03-02", NOW)
        .unwrap()
        .start_ts;
    let requests: Vec<_> = ["session", " session ", "   "]
        .into_iter()
        .map(|session| CompletedRequest {
            decision: DecisionRecord {
                ts: at,
                agent: "agent".into(),
                session_id: Some(session.into()),
                attempts: "[]".into(),
                ..Default::default()
            },
            usage: vec![],
        })
        .collect();
    ledger.record_requests(&requests).unwrap();
    let page = ledger
        .analytics_sessions(
            "2024-03-01",
            "2024-03-02",
            AnalyticsSessionFilter::default(),
            NOW,
        )
        .unwrap();
    assert_eq!(page.sessions.len(), 2);
    assert_eq!(
        report(&ledger)["activity"]["sessions"],
        json!({
            "observed":2,"identified_requests":2,"missing_id_requests":1,
        })
    );
    assert!(page
        .sessions
        .iter()
        .any(|session| session.session_id == "session"));
    assert!(page
        .sessions
        .iter()
        .any(|session| session.session_id == " session "));
}

#[test]
fn native_ingress_protocols_include_gemini_and_token_counting() {
    let ledger = Ledger::open(":memory:").unwrap();
    let at = ledger
        .analytics_window("2024-03-01", "2024-03-02", NOW)
        .unwrap()
        .start_ts;
    let paths = [
        "/v1beta/models/model:generateContent",
        "/v1beta/models/model:streamGenerateContent",
        "/v1beta/models/model:countTokens",
        "/v1/messages/count_tokens",
        "/unknown",
    ];
    ledger
        .record_requests(
            &paths
                .into_iter()
                .map(|path| CompletedRequest {
                    decision: DecisionRecord {
                        ts: at,
                        request_path: Some(path.into()),
                        attempts: "[]".into(),
                        ..Default::default()
                    },
                    usage: vec![],
                })
                .collect::<Vec<_>>(),
        )
        .unwrap();
    let report = report(&ledger);
    let groups = report["activity"]["protocols"].as_array().unwrap();
    for (key, expected) in [("gemini", 3), ("messages", 1), ("other", 1)] {
        let group = groups.iter().find(|row| row["key"] == key).unwrap();
        assert_eq!(group["requests"]["total"], expected);
    }
}

#[test]
fn attempt_outcomes_preserve_explicit_reasons_before_observed_http_status() {
    let ledger = Ledger::open(":memory:").unwrap();
    let at = ledger
        .analytics_window("2024-03-01", "2024-03-02", NOW)
        .unwrap()
        .start_ts;
    let attempts = [
        json!({"id":"source","status":200}),
        json!({"id":"source","status":200,"reason":"stream-error"}),
        json!({"id":"source","status":503,"outcome":"provider-error"}),
        json!({"id":"source","status":204,"reason":" ","outcome":""}),
        json!({"id":"source","status":0}),
        json!({"id":"source","status":600}),
        json!({"id":"source","status":"200"}),
        json!({"id":"source"}),
    ];
    ledger
        .record_requests(
            &attempts
                .into_iter()
                .map(|attempt| CompletedRequest {
                    decision: DecisionRecord {
                        ts: at,
                        attempts: json!([attempt]).to_string(),
                        ..Default::default()
                    },
                    usage: vec![],
                })
                .collect::<Vec<_>>(),
        )
        .unwrap();
    let report = report(&ledger);
    let outcomes = &report["activity"]["routing"]["attempt_outcomes"];
    assert_eq!(count(outcomes, Some("http:200")), 1);
    assert_eq!(count(outcomes, Some("http:204")), 1);
    assert_eq!(count(outcomes, Some("stream-error")), 1);
    assert_eq!(count(outcomes, Some("provider-error")), 1);
    assert_eq!(count(outcomes, Some("http:503")), 0);
    assert_eq!(count(outcomes, None), 4);
    assert_eq!(count(outcomes, Some("ok")), 0);
    assert_eq!(report["summary"]["requests"]["ok"], 0);
}
