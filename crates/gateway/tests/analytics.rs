use gateway::{app, state::GatewayState};
use std::{collections::BTreeMap, sync::Arc};

async fn server(ledger: Option<ledger::Ledger>) -> (String, tokio::task::JoinHandle<()>) {
    let mut state = GatewayState::from_manifests(BTreeMap::new(), "analytics-test");
    if let Some(ledger) = ledger {
        state = state.with_ledger(ledger);
    }
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let task = tokio::spawn(async move {
        axum::serve(listener, app(Arc::new(state))).await.unwrap();
    });
    (endpoint, task)
}

#[tokio::test]
async fn analytics_auth_strict_query_and_empty_are_distinct() {
    let (endpoint, task) = server(Some(ledger::Ledger::open(":memory:").unwrap())).await;
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let query = "start=2020-01-01&end=2020-01-02";
    for key in [None, Some("analytics-test"), Some("analytics-test-codex")] {
        let mut request = client.get(format!("{endpoint}/admin/analytics?{query}"));
        if let Some(key) = key {
            request = request.bearer_auth(key);
        }
        assert_eq!(request.send().await.unwrap().status(), 401);
    }
    for query in [
        "",
        "start=2020-01-01",
        "start=2020-1-01&end=2020-01-02",
        "start=2020-02-30&end=2020-03-02",
        "start=2020-01-01&end=2020-01-01",
        "start=2020-01-01&end=2020-02-02",
        "start=9999-01-01&end=9999-01-02",
        "start=2020-01-01&end=2020-01-02&compare=next",
        "start=2020-01-01&end=2020-01-02&provider=secret",
        "start=2020-01-01&end=2020-01-02&start=2020-01-01",
        "start=2020-01-01&end=2020-01-02&compare=previous&compare=previous",
    ] {
        let response = client
            .get(format!("{endpoint}/admin/analytics?{query}"))
            .bearer_auth("analytics-test-admin")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 400, "query={query}");
    }
    let response = client
        .get(format!(
            "{endpoint}/admin/analytics?{query}&compare=previous"
        ))
        .bearer_auth("analytics-test-admin")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    let body: serde_json::Value = response.json().await.unwrap();
    assert_eq!(body["summary"]["requests"]["total"], 0);
    assert!(body["summary"]["requests"]["success_rate"].is_null());
    assert_eq!(body["window"]["scope"], "retained_ledger");
    assert_eq!(
        body["comparison"]["requests_change"]["reason"],
        "retention_unknown"
    );
    task.abort();
    let (endpoint, task) = server(None).await;
    let response = client
        .get(format!("{endpoint}/admin/analytics?{query}"))
        .bearer_auth("analytics-test-admin")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 503);
    let body = response.text().await.unwrap();
    assert!(!body.contains("SELECT") && !body.contains("sqlite"));
    task.abort();
}

#[tokio::test]
async fn client_history_pairs_verified_client_and_request_with_all_usage() {
    let ledger = ledger::Ledger::open(":memory:").unwrap();
    let decision = |id: &str, request_id: &str| ledger::DecisionRecord {
        agent: "same-name".into(),
        client_id: Some(id.into()),
        request_id: Some(request_id.into()),
        provider: "final".into(),
        attempts: "[]".into(),
        ..Default::default()
    };
    let usage = |provider: &str, input, accounting| ledger::UsageRecord {
        request_id: Some("r1".into()),
        provider: provider.into(),
        input_tokens: input,
        accounting,
        ..Default::default()
    };
    ledger
        .record_requests(&[
            ledger::CompletedRequest {
                decision: decision("A", "r1"),
                usage: vec![
                    usage("first", None, ledger::Accounting::Partial),
                    usage("final", Some(0), ledger::Accounting::Reported),
                ],
            },
            ledger::CompletedRequest {
                decision: decision("B", "r2"),
                usage: Vec::new(),
            },
            ledger::CompletedRequest {
                decision: decision("X", "ambiguous"),
                usage: Vec::new(),
            },
            ledger::CompletedRequest {
                decision: decision("Y", "ambiguous"),
                usage: Vec::new(),
            },
        ])
        .unwrap();
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let get = |base: &str, query: &str| {
        let request = client
            .get(format!("{base}/admin/gateway?{query}"))
            .bearer_auth("analytics-test-admin");
        async move {
            request
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap()
                .json::<serde_json::Value>()
                .await
                .unwrap()
        }
    };
    let (base, task) = server(Some(ledger)).await;
    let list = get(&base, "client_id=A").await;
    assert_eq!(list["requests"].as_array().unwrap().len(), 1);
    assert_eq!(list["requests"][0]["client_id"], "A");
    assert_eq!(list["requests"][0]["request_id"], "r1");
    assert!(list.get("usage").is_none());
    assert!(list.get("admin_token").is_none());

    let exact = get(&base, "client_id=A&request_id=r1").await;
    assert_eq!(exact["history_status"], "available");
    assert!(exact.get("admin_token").is_none());
    let usage = exact["usage"].as_array().unwrap();
    assert_eq!(usage.len(), 2);
    assert_eq!(usage[0]["provider"], "first");
    assert_eq!(usage[0]["accounting"], "partial");
    assert!(usage[0]["input_tokens"].is_null());
    assert_eq!(usage[1]["provider"], "final");
    assert_eq!(usage[1]["accounting"], "reported");
    assert_eq!(usage[1]["input_tokens"], 0);

    let wrong = get(&base, "client_id=B&request_id=r1").await;
    assert_eq!(wrong["requests"], serde_json::json!([]));
    assert_eq!(wrong["usage"], serde_json::json!([]));
    let unreported = get(&base, "client_id=B&request_id=r2").await;
    assert_eq!(unreported["requests"].as_array().unwrap().len(), 1);
    assert_eq!(unreported["usage"], serde_json::json!([]));
    let ambiguous = get(&base, "client_id=X&request_id=ambiguous").await;
    assert_eq!(ambiguous["history_status"], "unavailable");
    assert!(ambiguous["usage"].is_null());
    client
        .delete(format!("{base}/admin/gateway/history"))
        .bearer_auth("analytics-test-admin")
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    let cleared = get(&base, "client_id=A&request_id=r1").await;
    assert_eq!(cleared["requests"], serde_json::json!([]));
    assert_eq!(cleared["usage"], serde_json::json!([]));
    task.abort();
    let (base, task) = server(None).await;
    let unavailable = get(&base, "client_id=A&request_id=r1").await;
    assert_eq!(unavailable["history_status"], "unavailable");
    assert!(unavailable["requests"].is_null() && unavailable["usage"].is_null());
    task.abort();
}

#[tokio::test]
async fn dated_history_filters_before_limit_and_preserves_cursor_and_legacy_query() {
    let ledger = ledger::Ledger::open(":memory:").unwrap();
    let window = ledger
        .analytics_window("2020-01-01", "2020-01-02", 2_000_000_000)
        .unwrap();
    let rows: Vec<_> = (0..26)
        .map(|index| ledger::CompletedRequest {
            decision: ledger::DecisionRecord {
                ts: if index == 25 {
                    window.end_ts
                } else {
                    window.start_ts
                },
                agent: "codex".into(),
                request_id: Some(format!("r{index}")),
                model: "model".into(),
                outcome: "ok".into(),
                attempts: "[]".into(),
                ..Default::default()
            },
            usage: vec![],
        })
        .collect();
    ledger.record_requests(&rows).unwrap();
    let (endpoint, task) = server(Some(ledger)).await;
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let base = format!("{endpoint}/admin/gateway?start=2020-01-01&end=2020-01-02&agent=codex");
    let first: serde_json::Value = client
        .get(&base)
        .bearer_auth("analytics-test-admin")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(first["requests"].as_array().unwrap().len(), 20);
    assert!(first["requests"]
        .as_array()
        .unwrap()
        .iter()
        .all(|row| row["request_id"] != "r25"));
    let cursor = first["next"].as_str().unwrap();
    let second: serde_json::Value = client
        .get(format!("{base}&before={cursor}"))
        .bearer_auth("analytics-test-admin")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(second["requests"].as_array().unwrap().len(), 5);
    assert!(second["next"].is_null());
    for query in [
        "start=2020-01-01",
        "end=2020-01-02",
        "start=bad&end=2020-01-02",
    ] {
        assert_eq!(
            client
                .get(format!("{endpoint}/admin/gateway?{query}"))
                .bearer_auth("analytics-test-admin")
                .send()
                .await
                .unwrap()
                .status(),
            400
        );
    }
    let legacy: serde_json::Value = client
        .get(format!("{endpoint}/admin/gateway?request_id=r25"))
        .bearer_auth("analytics-test-admin")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(legacy["requests"].as_array().unwrap().len(), 1);
    task.abort();
}

#[tokio::test]
async fn history_model_fields_and_inbound_protocol_are_exact_and_date_scoped() {
    let ledger = ledger::Ledger::open(":memory:").unwrap();
    let window = ledger
        .analytics_window("2020-01-01", "2020-01-02", 2_000_000_000)
        .unwrap();
    let facts = [
        ("messages", "alias", Some("actual"), Some("/v1/messages")),
        (
            "chat",
            "actual",
            Some("elsewhere"),
            Some("/v1/chat/completions"),
        ),
        (
            "response",
            "alias",
            Some(" actual "),
            Some("/v1/responses/compact"),
        ),
        ("verify", "alias", None, Some("/v1/aubridge/verify-model")),
        (
            "gemini",
            "alias",
            None,
            Some("/v1beta/models/m:generateContent"),
        ),
        ("other", "alias", None, Some("/unknown/path")),
        ("missing", "alias", None, None),
        ("blank", "alias", None, Some(" ")),
    ];
    for (id, requested, recorded, path) in facts {
        ledger
            .record_requests(&[ledger::CompletedRequest {
                decision: ledger::DecisionRecord {
                    ts: window.start_ts,
                    request_id: Some(id.into()),
                    model: requested.into(),
                    served_model: recorded.map(str::to_owned),
                    request_path: path.map(str::to_owned),
                    outcome: "ok".into(),
                    attempts: "[]".into(),
                    ..Default::default()
                },
                usage: vec![],
            }])
            .unwrap();
    }
    let (endpoint, task) = server(Some(ledger)).await;
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    for (query, expected) in [
        ("requested_model=actual", vec!["chat"]),
        ("served_model=actual", vec!["messages"]),
        ("served_model=%20actual%20", vec!["response"]),
        ("served_model=actual&protocol=messages", vec!["messages"]),
        ("protocol=responses", vec!["response"]),
        ("protocol=chat_completions", vec!["chat"]),
        ("protocol=verify_model", vec!["verify"]),
        ("protocol=gemini", vec!["gemini"]),
        ("protocol=other", vec!["other"]),
        ("protocol=unknown", vec!["blank", "missing"]),
        ("requested_model=actual&served_model=actual", vec![]),
    ] {
        let response = client
            .get(format!(
                "{endpoint}/admin/gateway?start=2020-01-01&end=2020-01-02&{query}"
            ))
            .bearer_auth("analytics-test-admin")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200, "{query}");
        let body: serde_json::Value = response.json().await.unwrap();
        let mut ids: Vec<_> = body["requests"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row["request_id"].as_str().unwrap())
            .collect();
        ids.sort_unstable();
        assert_eq!(ids, expected, "{query}");
    }
    let invalid = client
        .get(format!(
            "{endpoint}/admin/gateway?protocol=upstream-protocol"
        ))
        .bearer_auth("analytics-test-admin")
        .send()
        .await
        .unwrap();
    assert_eq!(invalid.status(), 400);
    task.abort();
}
