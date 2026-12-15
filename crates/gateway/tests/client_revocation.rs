//! A saved grant covers every public inference route and survives gateway restart.
use std::{collections::BTreeMap, sync::Arc};

use gateway::state::GatewayState;
use reqwest::{Client, StatusCode};
use serde_json::{json, Value};

async fn start(ledger: ledger::Ledger) -> (String, tokio::task::JoinHandle<()>) {
    let state = GatewayState::from_manifests(BTreeMap::new(), "aubridge")
        .with_admin_token("test-management".into())
        .with_ledger(ledger);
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

#[tokio::test]
async fn reviewed_copy_and_rotation_reject_stale_budget_and_keep_independent_keys_after_restart() {
    let dir = std::env::temp_dir().join(format!("aubridge-copy-grant-{}", std::process::id()));
    std::fs::create_dir(&dir).unwrap();
    let db = dir.join("ledger.sqlite");
    let (base, server) = start(ledger::Ledger::open_personal(&db).unwrap()).await;
    let http = Client::builder().no_proxy().build().unwrap();
    let admin = |path: &str| {
        http.post(format!("{base}/admin/client-connections{path}"))
            .bearer_auth("test-management")
    };
    let source = register(&http, &base, "source").await;
    let original = source["secret"].as_str().unwrap();
    let target =
        json!({"expected_revision":1,"expected_budget_revision":0,"id":"target","name":"独立应用"});
    assert_eq!(
        http.post(format!(
            "{base}/admin/client-connections/source/copy-protection"
        ))
        .bearer_auth(original)
        .json(&target)
        .send()
        .await
        .unwrap()
        .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        admin("/source/budget")
            .json(&json!({"expected_revision":0,"policy":{"daily_calls":1,"stop_at_tokens":false}}))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    for (path, body) in [
        ("/source/copy-protection", target.clone()),
        (
            "/source/rotate",
            json!({"expected_revision":1,"expected_budget_revision":0}),
        ),
    ] {
        let response = admin(path).json(&body).send().await.unwrap();
        assert_eq!(response.status(), StatusCode::CONFLICT);
        assert!(response
            .json::<Value>()
            .await
            .unwrap()
            .get("secret")
            .is_none());
    }
    let mut fresh = target;
    fresh["expected_budget_revision"] = 1.into();
    let copy = admin("/source/copy-protection")
        .json(&fresh)
        .send()
        .await
        .unwrap();
    assert_eq!(copy.status(), StatusCode::CREATED);
    assert_eq!(copy.headers()["cache-control"], "no-store");
    let copy: Value = copy.json().await.unwrap();
    let copied = copy["secret"].as_str().unwrap();
    assert!(copied != original);
    assert_eq!(
        admin("/source/copy-protection")
            .json(&fresh)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::CONFLICT
    );
    let rotated = admin("/source/rotate")
        .json(&json!({"expected_revision":1,"expected_budget_revision":1}))
        .send()
        .await
        .unwrap();
    assert_eq!(rotated.status(), StatusCode::OK);
    let rotated: Value = rotated.json().await.unwrap();
    let replacement = rotated["secret"].as_str().unwrap();
    server.abort();
    assert!(server.await.unwrap_err().is_cancelled());
    let (base, server) = start(ledger::Ledger::open_personal(&db).unwrap()).await;
    for (key, status) in [
        (original, StatusCode::UNAUTHORIZED),
        (replacement, StatusCode::OK),
        (copied, StatusCode::OK),
    ] {
        assert_eq!(
            http.get(format!("{base}/v1/models"))
                .bearer_auth(key)
                .send()
                .await
                .unwrap()
                .status(),
            status
        );
    }
    server.abort();
    assert!(server.await.unwrap_err().is_cancelled());
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn temporary_grants_expire_across_protocols_without_restart_and_stay_expired_after_restart() {
    use std::time::{Duration, SystemTime, UNIX_EPOCH};
    let now = || {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64
    };
    let dir = std::env::temp_dir().join(format!("aubridge-expiry-{}", std::process::id()));
    std::fs::create_dir(&dir).unwrap();
    let db = dir.join("ledger.sqlite");
    let http = Client::builder().no_proxy().build().unwrap();
    let (base, server) = start(ledger::Ledger::open_personal(&db).unwrap()).await;
    let admin = |base: &str, path: &str| {
        http.post(format!("{base}/admin/client-connections{path}"))
            .bearer_auth("test-management")
    };
    for days in [0, 2, 365] {
        let response = admin(&base, "")
            .json(&json!({"id":"invalid","name":"invalid","lifetime_days": days}))
            .send()
            .await
            .unwrap();
        assert!(response.status().is_client_error());
    }
    let permanent = register(&http, &base, "permanent").await;
    assert!(permanent["connection"]["expires_at"].is_null());
    let permanent_key = permanent["secret"].as_str().unwrap();
    for (id, days) in [("one-day", 1), ("one-week", 7)] {
        let before = now();
        let issued = admin(&base, "")
            .json(&json!({"id":id,"name":id,"lifetime_days":days}))
            .send()
            .await
            .unwrap();
        assert_eq!(issued.status(), StatusCode::CREATED);
        let issued: Value = issued.json().await.unwrap();
        let deadline = issued["connection"]["expires_at"].as_i64().unwrap();
        assert!((before..=now()).contains(&(deadline - days * 86_400)));
    }
    let rotated = admin(&base, "/one-day/rotate")
        .json(&json!({"expected_revision":1}))
        .send()
        .await
        .unwrap();
    assert_eq!(rotated.status(), StatusCode::OK);
    let rotated: Value = rotated.json().await.unwrap();
    assert_eq!(
        rotated["connection"]["expires_at"].as_i64().unwrap(),
        rotated["connection"]["created_at"].as_i64().unwrap() + 86_400
    );
    let key = rotated["secret"].as_str().unwrap();
    server.abort();
    assert!(server.await.unwrap_err().is_cancelled());
    // Advance the isolated fixture to the end of its lifetime, then let the
    // normal wall clock cross the cutoff while the HTTP server is running.
    let deadline = now() + 3;
    rusqlite::Connection::open(&db)
        .unwrap()
        .execute(
            "UPDATE client_connections SET expires_at=?1 WHERE id='one-day'",
            [deadline],
        )
        .unwrap();
    let (base, server) = start(ledger::Ledger::open_personal(&db).unwrap()).await;
    let models = http
        .get(format!("{base}/v1/models"))
        .bearer_auth(key)
        .send()
        .await
        .unwrap();
    assert_eq!(models.status(), StatusCode::OK);
    while now() < deadline {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    check_access(&http, &base, key, permanent_key).await;
    let no_rotation = admin(&base, "/one-day/rotate")
        .json(&json!({"expected_revision":2}))
        .send()
        .await
        .unwrap();
    assert_eq!(no_rotation.status(), StatusCode::CONFLICT);
    assert!(no_rotation
        .json::<Value>()
        .await
        .unwrap()
        .get("secret")
        .is_none());
    for (path, body) in [
        (
            "/one-day/models",
            json!({"mode":"all","expected_revision":2}),
        ),
        (
            "/one-day/cost-scope",
            json!({"free_only":true,"expected_revision":2}),
        ),
    ] {
        let response = admin(&base, path).json(&body).send().await.unwrap();
        assert_eq!(response.status(), StatusCode::CONFLICT, "{path}");
    }
    server.abort();
    assert!(server.await.unwrap_err().is_cancelled());
    let (base, server) = start(ledger::Ledger::open_personal(&db).unwrap()).await;
    check_access(&http, &base, key, permanent_key).await;
    let disabled = admin(&base, "/one-day/disable")
        .json(&json!({"expected_revision":2}))
        .send()
        .await
        .unwrap();
    assert_eq!(disabled.status(), StatusCode::OK);
    let disabled: Value = disabled.json().await.unwrap();
    assert!(disabled["connection"]["disabled_at"].is_number());
    assert_eq!(
        disabled["connection"]["expires_at"].as_i64(),
        Some(deadline)
    );
    server.abort();
    assert!(server.await.unwrap_err().is_cancelled());
    std::fs::remove_dir_all(dir).unwrap();
}

async fn check_access(client: &Client, base: &str, a: &str, b: &str) {
    for (path, method, header) in [
        ("/v1/models", "GET", "authorization"),
        ("/v1/aubridge/connection", "GET", "authorization"),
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
async fn paused_key_stays_blocked_after_restart_and_only_resumes_before_its_deadline() {
    let dir = std::env::temp_dir().join(format!("aubridge-pause-{}", std::process::id()));
    std::fs::create_dir(&dir).unwrap();
    let db = dir.join("ledger.sqlite");
    let client = Client::builder().no_proxy().build().unwrap();
    let (base, server) = start(ledger::Ledger::open_personal(&db).unwrap()).await;
    let a = register(&client, &base, "temporary-pause").await;
    let b = register(&client, &base, "continuous").await;
    let secret = a["secret"].as_str().unwrap();
    let other = b["secret"].as_str().unwrap();
    let set = |base: &str, rev: i64, paused: bool| {
        client
            .post(format!(
                "{base}/admin/client-connections/temporary-pause/pause"
            ))
            .bearer_auth("test-management")
            .json(&json!({"expected_revision":rev,"paused":paused}))
            .send()
    };
    let paused = set(&base, 1, true).await.unwrap();
    assert_eq!(paused.status(), StatusCode::OK);
    let paused = paused.json::<Value>().await.unwrap();
    assert_eq!(paused["connection"]["paused"], true);
    assert!(paused.get("secret").is_none());
    check_access(&client, &base, secret, other).await;
    server.abort();
    assert!(server.await.unwrap_err().is_cancelled());
    let (base, server) = start(ledger::Ledger::open_personal(&db).unwrap()).await;
    check_access(&client, &base, secret, other).await;
    assert_eq!(
        set(&base, 1, false).await.unwrap().status(),
        StatusCode::CONFLICT
    );
    assert_eq!(set(&base, 2, false).await.unwrap().status(), StatusCode::OK);
    assert_eq!(
        client
            .get(format!("{base}/v1/models"))
            .bearer_auth(secret)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    assert_eq!(set(&base, 3, true).await.unwrap().status(), StatusCode::OK);
    server.abort();
    assert!(server.await.unwrap_err().is_cancelled());
    rusqlite::Connection::open(&db)
        .unwrap()
        .execute(
            "UPDATE client_connections SET expires_at=1 WHERE id='temporary-pause'",
            [],
        )
        .unwrap();
    let (base, server) = start(ledger::Ledger::open_personal(&db).unwrap()).await;
    assert_eq!(
        set(&base, 4, false).await.unwrap().status(),
        StatusCode::CONFLICT
    );
    check_access(&client, &base, secret, other).await;
    server.abort();
    assert!(server.await.unwrap_err().is_cancelled());
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn disabling_a_keeps_b_and_rejects_the_original_a_on_every_protocol_after_restart() {
    let dir = std::env::temp_dir().join(format!("aubridge-revocation-{}", std::process::id()));
    std::fs::create_dir(&dir).unwrap();
    let db = dir.join("ledger.sqlite");
    let client = Client::builder().no_proxy().build().unwrap();
    let (base, server) = start(ledger::Ledger::open_personal(&db).unwrap()).await;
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
    let (base, replacement) = start(ledger::Ledger::open_personal(&db).unwrap()).await;
    check_access(&client, &base, secret_a, secret_b).await;
    replacement.abort();
    assert!(replacement.await.unwrap_err().is_cancelled());
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn inspecting_a_key_returns_only_its_own_registered_connection_even_in_compat_mode() {
    let (base, server) = start(ledger::Ledger::open(":memory:").unwrap()).await;
    let client = Client::builder().no_proxy().build().unwrap();
    let inspect = format!("{base}/v1/aubridge/connection");
    let public_models = format!("{base}/v1/models");
    for legacy in ["aubridge", "aubridge-codex"] {
        assert_eq!(
            client
                .get(&public_models)
                .bearer_auth(legacy)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );
        assert_eq!(
            client
                .get(&inspect)
                .bearer_auth(legacy)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::UNAUTHORIZED
        );
    }
    assert_eq!(
        client
            .get(&inspect)
            .bearer_auth("test-management")
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    for id in ["client-one", "client-two"] {
        let grant = register(&client, &base, id).await;
        let response = client
            .get(&inspect)
            .bearer_auth(grant["secret"].as_str().unwrap())
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()["cache-control"], "no-store");
        assert_eq!(
            response.json::<Value>().await.unwrap(),
            json!({"client_id": id, "models":["aubridge"]})
        );
    }
    server.abort();
    assert!(server.await.unwrap_err().is_cancelled());
}
