//! A saved grant covers every public inference route and survives gateway restart.
use std::{collections::BTreeMap, path::Path, sync::Arc};

use gateway::state::GatewayState;
use reqwest::{Client, StatusCode};
use serde_json::{json, Value};

async fn start(path: &Path) -> (String, tokio::task::JoinHandle<()>) {
    let state = GatewayState::from_manifests(BTreeMap::new(), "aubridge")
        .with_admin_token("test-management".into())
        .with_ledger(ledger::Ledger::open_personal(path).unwrap());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        axum::serve(listener, gateway::app(Arc::new(state)))
            .await
            .unwrap()
    });
    (base, server)
}

async fn register(client: &Client, base: &str, id: &str) -> Value {
    let response = client
        .post(format!("{base}/admin/client-connections"))
        .bearer_auth("test-management")
        .json(&json!({"id": id, "name": "同名的应用"}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::CREATED);
    assert_eq!(response.headers()["cache-control"], "no-store");
    response.json().await.unwrap()
}

async fn check_access(client: &Client, base: &str, a: &str, b: &str) {
    for (path, method, header) in [
        ("/v1/models", "GET", "authorization"),
        ("/v1beta/models", "GET", "x-goog-api-key"),
        ("/v1/messages", "POST", "x-api-key"),
        ("/v1/messages/count_tokens", "POST", "x-api-key"),
        ("/v1/chat/completions", "POST", "authorization"),
        ("/v1/responses", "POST", "authorization"),
        ("/v1/responses/compact", "POST", "authorization"),
        ("/v1beta/models/m:generateContent", "POST", "x-goog-api-key"),
        (
            "/v1beta/models/m:streamGenerateContent",
            "POST",
            "x-goog-api-key",
        ),
        ("/v1beta/models/m:countTokens", "POST", "x-goog-api-key"),
    ] {
        let value = if header == "authorization" {
            format!("Bearer {a}")
        } else {
            a.into()
        };
        let result = client
            .request(method.parse().unwrap(), format!("{base}{path}"))
            .header(header, value)
            .send()
            .await
            .unwrap();
        assert_eq!(result.status(), StatusCode::UNAUTHORIZED, "{path}");
    }
    for (key, status) in [
        (b, StatusCode::OK),
        ("aubridge", StatusCode::UNAUTHORIZED),
        ("aubridge-codex", StatusCode::UNAUTHORIZED),
        ("test-management", StatusCode::UNAUTHORIZED),
    ] {
        let response = client
            .get(format!("{base}/v1/models"))
            .bearer_auth(key)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), status);
    }
    assert_eq!(
        client
            .get(format!("{base}/admin/client-connections"))
            .bearer_auth(b)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
}

#[tokio::test]
async fn disabling_a_keeps_b_and_rejects_the_original_a_on_every_protocol_after_restart() {
    let dir = std::env::temp_dir().join(format!("aubridge-revocation-{}", std::process::id()));
    std::fs::create_dir(&dir).unwrap();
    let db = dir.join("ledger.sqlite");
    let client = Client::builder().no_proxy().build().unwrap();
    let (base, server) = start(&db).await;
    let a = register(&client, &base, "client-a").await;
    let b = register(&client, &base, "client-b").await;
    let secret_a = a["secret"].as_str().unwrap();
    let secret_b = b["secret"].as_str().unwrap();
    assert!(secret_a != secret_b);
    assert_eq!(
        client
            .get(format!("{base}/v1/models"))
            .bearer_auth(secret_a)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    let response = client
        .post(format!("{base}/admin/client-connections/client-a/disable"))
        .bearer_auth("test-management")
        .json(&json!({"expected_revision": a["connection"]["revision"]}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    check_access(&client, &base, secret_a, secret_b).await;
    server.abort();
    assert!(server.await.unwrap_err().is_cancelled());
    let (base, replacement) = start(&db).await;
    check_access(&client, &base, secret_a, secret_b).await;
    replacement.abort();
    assert!(replacement.await.unwrap_err().is_cancelled());
    std::fs::remove_dir_all(dir).unwrap();
}
