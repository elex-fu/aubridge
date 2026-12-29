//! Application tasks reconcile persisted adapter writes before issuing another key.
//! Only the loopback admin API is called; the discovered binary is never executed.
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc, OnceLock,
};

use agents::{AgentWiring, AgentsPaths};
use gateway::state::GatewayState;
use ledger::{Ledger, PendingClientMigration};
use serde_json::{json, Value};

const ID: &str = "task-owned-connection";
const OLD: &str = "abk1_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const NEXT: &str = "abk1_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
static NEXT_FIXTURE: AtomicUsize = AtomicUsize::new(0);

fn hash(key: &str) -> String {
    credentials::quota::subject_tag("client-connection-v1", key)
}

struct Fixture {
    root: PathBuf,
    paths: AgentsPaths,
}

impl Fixture {
    fn new() -> Self {
        // This test binary owns this process environment; no CLI subprocess is run.
        static DISCOVERY: OnceLock<()> = OnceLock::new();
        DISCOVERY.get_or_init(|| {
            std::env::set_var("AUBRIDGE_CLAUDE_BIN", std::env::current_exe().unwrap());
            for name in [
                "AUBRIDGE_CODEX_BIN",
                "AUBRIDGE_OPENCODE_BIN",
                "AUBRIDGE_GEMINI_BIN",
            ] {
                std::env::set_var(name, "/nonexistent/aubridge-test-cli");
            }
        });
        let root = std::env::temp_dir().join(format!(
            "aubridge-installed-recovery-{}-{}",
            std::process::id(),
            NEXT_FIXTURE.fetch_add(1, Ordering::SeqCst)
        ));
        std::fs::create_dir_all(root.join(".claude")).unwrap();
        let paths = AgentsPaths {
            claude_settings: root.join(".claude/settings.json"),
            codex_config: root.join(".codex/config.toml"),
            opencode_config: root.join(".config/opencode/opencode.json"),
            gemini_settings: root.join(".gemini/settings.json"),
            gemini_env: root.join(".gemini/.env"),
            state_dir: root.join("state"),
        };
        std::fs::write(&paths.claude_settings, r#"{"env":{"KEEP":"original"}}"#).unwrap();
        let manifest = registry::kimi_code();
        std::fs::write(
            root.join("config.json"),
            json!({
                "cost_intent":"free_then_subscription",
                "subscription_authorizations":[{
                    "provider":manifest.id,
                    "basis":"user_declared",
                    "connection_identity":credentials::usage_policy::connection_identity(&manifest)
                }]
            })
            .to_string(),
        )
        .unwrap();
        Self { root, paths }
    }

    fn ledger(&self) -> Ledger {
        Ledger::open_personal(self.root.join("ledger.sqlite")).unwrap()
    }

    fn wiring(&self) -> Box<dyn AgentWiring> {
        agents::wirings(&self.paths, 3427, vec![])
            .into_iter()
            .find(|w| w.id() == "claude-code")
            .unwrap()
    }

    fn prepare_pending(&self, reconnect: bool, written: bool) {
        let mut ledger = self.ledger();
        if reconnect {
            let first = PendingClientMigration {
                id: ID.into(),
                kind: "claude-code".into(),
                name: "Claude Code".into(),
                secret_hash: hash(OLD),
                expected_revision: None,
            };
            ledger.stage_agent_install(&first, None, 10).unwrap();
            self.wiring().apply_registered(OLD).unwrap();
            ledger
                .finish_agent_install(ID, &first.secret_hash, 10)
                .unwrap();
            self.wiring().disconnect().unwrap();
        }
        ledger
            .stage_agent_install(
                &PendingClientMigration {
                    id: ID.into(),
                    kind: "claude-code".into(),
                    name: "Claude Code".into(),
                    secret_hash: hash(NEXT),
                    expected_revision: reconnect.then_some(1),
                },
                None,
                20,
            )
            .unwrap();
        if written {
            self.wiring().apply_registered(NEXT).unwrap();
        }
    }

    async fn start(&self) -> Running {
        let manifest = registry::kimi_code();
        let id = manifest.id.clone();
        let state = Arc::new(
            GatewayState::with_keys(
                BTreeMap::from([(id.clone(), manifest)]),
                "fixture",
                BTreeMap::from([(id, "offline-fixture-key".into())]),
            )
            .with_agents(AgentsPaths {
                claude_settings: self.paths.claude_settings.clone(),
                codex_config: self.paths.codex_config.clone(),
                opencode_config: self.paths.opencode_config.clone(),
                gemini_settings: self.paths.gemini_settings.clone(),
                gemini_env: self.paths.gemini_env.clone(),
                state_dir: self.paths.state_dir.clone(),
            })
            .with_settings(self.root.join("config.json"), self.root.join("stash"))
            .with_ledger(self.ledger()),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let app = gateway::app(state.clone());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        Running {
            base,
            state,
            server,
            client: reqwest::Client::builder().no_proxy().build().unwrap(),
        }
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

struct Running {
    base: String,
    state: Arc<GatewayState>,
    server: tokio::task::JoinHandle<()>,
    client: reqwest::Client,
}

impl Running {
    async fn row(&self) -> Value {
        let response = self
            .client
            .get(format!("{}/admin/agents/installed", self.base))
            .bearer_auth("fixture-admin")
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap();
        assert_eq!(response.headers()["cache-control"], "no-store");
        let body: Value = response.json().await.unwrap();
        assert_eq!(body["agents"].as_array().unwrap().len(), 1);
        let text = body.to_string();
        assert!(!text.contains("abk1_") && !text.contains(&hash(NEXT)));
        body["agents"][0].clone()
    }

    async fn confirm(&self, preview: &str, confirmed: bool) -> reqwest::Response {
        self.client
            .post(format!("{}/admin/agents/claude-code/connect", self.base))
            .bearer_auth("fixture-admin")
            .json(&json!({"preview_id":preview,"confirmed":confirmed}))
            .send()
            .await
            .unwrap()
    }

    async fn stop(self) {
        self.server.abort();
        let _ = self.server.await;
    }
}

fn config(path: &Path) -> Value {
    serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
}

#[tokio::test]
async fn read_only_scan_and_reconcile_a_completed_install_without_reissuing() {
    let fixture = Fixture::new();
    let running = fixture.start().await;
    let initial = running.row().await;
    assert_eq!(initial["status"], "new");
    assert!(initial["connection_id"].is_null());
    assert!(initial["connection_revision"].is_null());
    assert!(initial["observed_at"].as_u64().unwrap() > 0);
    assert!(initial["review_reason"].is_null());
    assert!(fixture.ledger().client_records().unwrap().is_empty());
    assert!(fixture
        .ledger()
        .pending_client_migrations()
        .unwrap()
        .is_empty());
    assert_eq!(
        config(&fixture.paths.claude_settings),
        json!({"env":{"KEEP":"original"}})
    );
    let preview = initial["preview_id"].as_str().unwrap();
    assert_eq!(running.confirm(preview, false).await.status(), 400);
    std::fs::write(
        &fixture.paths.claude_settings,
        r#"{"env":{"KEEP":"changed"}}"#,
    )
    .unwrap();
    assert_eq!(running.confirm(preview, true).await.status(), 409);
    assert!(fixture
        .ledger()
        .pending_client_migrations()
        .unwrap()
        .is_empty());
    let row = running.row().await;
    let preview = row["preview_id"].as_str().unwrap();
    // The caller never consumes the response body: the next action is a read.
    assert_eq!(running.confirm(preview, true).await.status(), 200);
    let connected = running.row().await;
    assert_eq!(connected["status"], "connected");
    assert_eq!(connected["connection_revision"], 1);
    assert!(connected["connection_created_at"].as_i64().unwrap() > 0);
    assert!(connected["connection_rotated_at"].is_null());
    assert!(connected["launch_command"]
        .as_str()
        .unwrap()
        .ends_with("--model aubridge"));
    assert!(connected["preview_id"].is_null());
    assert_eq!(running.confirm(preview, true).await.status(), 409);
    assert_eq!(fixture.ledger().client_records().unwrap().len(), 1);
    assert!(
        ledger::client_auth_requirements(&fixture.root)
            .unwrap()
            .registered
    );
    assert!(fixture
        .ledger()
        .pending_client_migrations()
        .unwrap()
        .is_empty());
    assert_eq!(
        config(&fixture.paths.claude_settings)["env"]["KEEP"],
        "changed"
    );
    running.stop().await;
}

#[tokio::test]
async fn written_pending_file_resumes_original_id_after_restart() {
    for reconnect in [false, true] {
        let fixture = Fixture::new();
        fixture.prepare_pending(reconnect, true);
        let running = fixture.start().await;
        let before = std::fs::read(&fixture.paths.claude_settings).unwrap();
        let row = running.row().await;
        assert_eq!(row["status"], "resume");
        assert_eq!(row["connection_id"], ID);
        assert_eq!(
            row["connection_revision"],
            if reconnect { json!(1) } else { Value::Null }
        );
        assert!(!running.state.is_valid_key(Some(NEXT)));
        let preview = row["preview_id"].as_str().unwrap();
        let response = running.confirm(preview, true).await;
        assert_eq!(response.status(), 200, "{}", response.text().await.unwrap());
        let row = running.row().await;
        assert_eq!(row["status"], "connected");
        assert_eq!(row["connection_id"], ID);
        assert_eq!(row["connection_revision"], if reconnect { 2 } else { 1 });
        assert_eq!(
            std::fs::read(&fixture.paths.claude_settings).unwrap(),
            before
        );
        assert!(running.state.is_valid_key(Some(NEXT)));
        assert!(!running.state.is_valid_key(Some(OLD)));
        assert_eq!(fixture.ledger().client_records().unwrap().len(), 1);
        assert!(fixture
            .ledger()
            .pending_client_migrations()
            .unwrap()
            .is_empty());
        running.stop().await;
    }
}

#[tokio::test]
async fn pending_before_file_write_replaces_only_the_inspected_reservation() {
    for reconnect in [false, true] {
        let fixture = Fixture::new();
        fixture.prepare_pending(reconnect, false);
        let running = fixture.start().await;
        let row = running.row().await;
        assert_eq!(row["status"], if reconnect { "reconnect" } else { "new" });
        assert_eq!(row["connection_id"], ID);
        let response = running
            .confirm(row["preview_id"].as_str().unwrap(), true)
            .await;
        assert_eq!(response.status(), 200, "{}", response.text().await.unwrap());
        assert_eq!(running.row().await["connection_id"], ID);
        assert!(!running.state.is_valid_key(Some(NEXT)));
        assert_eq!(fixture.ledger().client_records().unwrap().len(), 1);
        assert!(fixture
            .ledger()
            .pending_client_migrations()
            .unwrap()
            .is_empty());
        running.stop().await;
    }
}

#[tokio::test]
async fn changed_authorization_or_config_blocks_pending_reconnect() {
    for (change, reason) in [
        ("revision", "pending_conflict"),
        ("disable", "connection_disabled"),
        ("archive", "connection_archived"),
        ("file", "config_drifted"),
    ] {
        let fixture = Fixture::new();
        fixture.prepare_pending(true, true);
        let running = fixture.start().await;
        let initial = running.row().await;
        assert_eq!(initial["status"], "resume");
        let preview = initial["preview_id"].as_str().unwrap().to_owned();
        running.stop().await;
        match change {
            "revision" => {
                fixture.ledger().set_client_cost_scope(ID, 1, true).unwrap();
            }
            "disable" => {
                fixture.ledger().mutate_client(ID, 1, None, 30).unwrap();
            }
            "archive" => {
                fixture.ledger().archive_client(ID, 1, true).unwrap();
            }
            _ => {
                let mut current = config(&fixture.paths.claude_settings);
                current["env"]["ANTHROPIC_AUTH_TOKEN"] = json!("external-edit");
                std::fs::write(&fixture.paths.claude_settings, current.to_string()).unwrap();
            }
        }
        let changed = std::fs::read(&fixture.paths.claude_settings).unwrap();
        let running = fixture.start().await;
        let row = running.row().await;
        assert_eq!(row["status"], "review");
        assert_eq!(row["review_reason"], reason);
        assert!(row["preview_id"].is_null());
        assert_eq!(running.confirm(&preview, true).await.status(), 409);
        assert_eq!(
            std::fs::read(&fixture.paths.claude_settings).unwrap(),
            changed
        );
        assert_eq!(fixture.ledger().client_records().unwrap().len(), 1);
        assert_eq!(
            fixture.ledger().pending_client_migrations().unwrap().len(),
            1
        );
        assert!(!running.state.is_valid_key(Some(NEXT)));
        running.stop().await;
    }
}

#[tokio::test]
async fn legacy_migration_cannot_consume_a_registered_reconnect_reservation() {
    let fixture = Fixture::new();
    drop(Ledger::open(fixture.root.join("ledger.sqlite")).unwrap());
    fixture.prepare_pending(true, true);
    let running = fixture.start().await;
    let migration: Value = running
        .client
        .get(format!(
            "{}/admin/client-connections/migration",
            running.base
        ))
        .bearer_auth("fixture-admin")
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(migration["mode"], "compat");
    assert_eq!(migration["can_switch"], false);
    let row = migration["agents"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["id"] == "claude-code")
        .unwrap();
    assert_eq!(row["status"], "drifted");
    let response = running
        .client
        .post(format!(
            "{}/admin/client-connections/migration/claude-code",
            running.base
        ))
        .bearer_auth("fixture-admin")
        .json(&json!({"preview_id":migration["preview_id"]}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 409);
    assert_eq!(
        fixture.ledger().pending_client_migrations().unwrap().len(),
        1
    );
    assert_eq!(running.row().await["status"], "resume");
    running.stop().await;
}
