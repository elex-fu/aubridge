use gateway::{app, state::GatewayState};
use serde_json::{json, Value};
use std::{collections::BTreeMap, sync::Arc};

async fn server(ledger: Option<ledger::Ledger>) -> (String, tokio::task::JoinHandle<()>) {
    let mut state = GatewayState::from_manifests(BTreeMap::new(), "sessions-test");
    if let Some(ledger) = ledger {
        state = state.with_ledger(ledger);
    }
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let task = tokio::spawn(async move {
        axum::serve(listener, app(Arc::new(state))).await.unwrap();
    });
    (base, task)
}

#[tokio::test]
async fn dated_sessions_require_admin_and_validate_queries_before_reading() {
    let (base, task) = server(Some(ledger::Ledger::open(":memory:").unwrap())).await;
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let query = "start=2020-01-01&end=2020-01-02";
    for token in [None, Some("sessions-test"), Some("sessions-test-codex")] {
        let mut request = client.get(format!("{base}/admin/analytics/sessions?{query}"));
        if let Some(token) = token {
            request = request.bearer_auth(token);
        }
        assert_eq!(request.send().await.unwrap().status(), 401);
    }
    for query in [
        "",
        "start=2020-01-01",
        "start=2020-01-01&end=2020-02-02",
        "start=2020-02-30&end=2020-03-01",
        "start=9999-01-01&end=9999-01-02",
        "start=2020-01-01&end=2020-01-02&before=bad",
        "start=2020-01-01&end=2020-01-02&before=1:0",
        "start=2020-01-01&end=2020-01-02&limit=0",
        "start=2020-01-01&end=2020-01-02&limit=101",
        "start=2020-01-01&end=2020-01-02&limit=1&limit=2",
        "start=2020-01-01&end=2020-01-02&agent=",
        "start=2020-01-01&end=2020-01-02&session_id=",
        "start=2020-01-01&end=2020-01-02&provider=unknown",
    ] {
        let response = client
            .get(format!("{base}/admin/analytics/sessions?{query}"))
            .bearer_auth("sessions-test-admin")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 400, "{query}");
    }
    let response = client
        .get(format!("{base}/admin/analytics/sessions?{query}"))
        .bearer_auth("sessions-test-admin")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(response.headers()["cache-control"], "no-store");
    let value: Value = response.json().await.unwrap();
    assert_eq!(value["sessions"], json!([]));
    assert!(value["next"].is_null());
    assert_eq!(value["window"]["scope"], "retained_ledger");
    task.abort();
    let (base, task) = server(None).await;
    let response = client
        .get(format!("{base}/admin/analytics/sessions?{query}"))
        .bearer_auth("sessions-test-admin")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 503);
    let body = response.text().await.unwrap();
    assert!(!body.contains("SELECT") && !body.contains("sqlite"));
    task.abort();
}

#[tokio::test]
async fn report_and_paged_sessions_agree_on_date_scoped_identities() {
    let ledger = ledger::Ledger::open(":memory:").unwrap();
    let window = ledger
        .analytics_window("2020-01-01", "2020-01-02", 2_000_000_000)
        .unwrap();
    ledger
        .record_requests(
            &(0..4)
                .map(|index| ledger::CompletedRequest {
                    decision: ledger::DecisionRecord {
                        ts: if index == 3 {
                            window.end_ts
                        } else {
                            window.start_ts
                        },
                        agent: format!("agent-{index}"),
                        session_id: (index != 2).then_some("same-session".into()),
                        outcome: "ok".into(),
                        attempts: "[]".into(),
                        ..Default::default()
                    },
                    usage: vec![],
                })
                .collect::<Vec<_>>(),
        )
        .unwrap();
    let (base, task) = server(Some(ledger)).await;
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let get = |url: String| {
        let request = client.get(url).bearer_auth("sessions-test-admin");
        async move {
            request
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap()
                .json::<Value>()
                .await
                .unwrap()
        }
    };
    let range = "start=2020-01-01&end=2020-01-02";
    let report = get(format!("{base}/admin/analytics?{range}")).await;
    assert_eq!(
        report["activity"]["sessions"],
        json!({"observed":2,"identified_requests":2,"missing_id_requests":1})
    );
    let first = get(format!("{base}/admin/analytics/sessions?{range}&limit=1")).await;
    assert_eq!(first["sessions"].as_array().unwrap().len(), 1);
    assert_eq!(first["sessions"][0]["agent"], "agent-1");
    let second = get(format!(
        "{base}/admin/analytics/sessions?{range}&limit=1&before={}",
        first["next"].as_str().unwrap()
    ))
    .await;
    assert_eq!(second["sessions"][0]["agent"], "agent-0");
    assert!(second["next"].is_null());
    let exact = get(format!(
        "{base}/admin/analytics/sessions?{range}&agent=agent-0&session_id=same-session"
    ))
    .await;
    assert_eq!(exact["sessions"].as_array().unwrap().len(), 1);
    assert_eq!(exact["sessions"][0]["requests"]["total"], 1);
    task.abort();
}
