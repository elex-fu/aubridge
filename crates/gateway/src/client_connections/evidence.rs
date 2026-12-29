//! A check is evidence for one source/configuration, never for a bare model ID.
use super::*;
use crate::state::ConnectionVersion;
use ledger::ModelCheckReceipt;
use manifest::schema::Manifest;
use serde_json::Value;
use std::sync::Mutex;

struct Binding {
    version: ConnectionVersion,
    cli_epoch: Option<Arc<()>>,
    id: String,
}

#[derive(Default)]
pub(crate) struct Bindings(Mutex<BTreeMap<String, Binding>>);

impl Bindings {
    pub(crate) fn route(
        &self,
        manifest: &Manifest,
        model: &str,
        version: &ConnectionVersion,
        subject: &str,
        cli_epoch: Option<&Arc<()>>,
    ) -> Option<String> {
        let mut entries = self.0.lock().ok()?;
        let same = entries.get(&manifest.id).is_some_and(|b| {
            Arc::ptr_eq(&b.version, version)
                && match (&b.cli_epoch, cli_epoch) {
                    (Some(a), Some(b)) => Arc::ptr_eq(a, b),
                    (None, None) => true,
                    _ => false,
                }
        });
        if !same {
            entries.insert(
                manifest.id.clone(),
                Binding {
                    version: version.clone(),
                    cli_epoch: cli_epoch.cloned(),
                    id: crate::runtime::random_token().ok()?,
                },
            );
        }
        let binding = entries.get(&manifest.id)?;
        let mut facts = manifest.model_facts.get(model).cloned();
        if let Some(facts) = &mut facts {
            facts.observed_at = None;
        }
        // Persist only an opaque digest. The random generation changes on restart,
        // credential replacement and CLI restart. No key/account/endpoint is exposed.
        Some(verifier(
            &json!([
                binding.id,
                subject,
                manifest.provider,
                manifest.kind,
                model,
                facts,
                manifest.context_windows.get(model),
                manifest.models_without_tools.contains(model)
            ])
            .to_string(),
        ))
    }
}

fn chosen(row: &ModelCheckReceipt) -> Option<Value> {
    let entries: Vec<Value> = serde_json::from_str(&row.attempts).ok()?;
    let mut selected = entries.into_iter().filter(|a| a["chosen"] == true);
    let entry = selected.next()?;
    if selected.next().is_some()
        || entry["id"].as_str()? != row.provider
        || entry["requested_model"].as_str()?.is_empty()
    {
        return None;
    }
    Some(entry)
}

fn checked_attempt(row: &ModelCheckReceipt) -> Option<Value> {
    if let Some(attempt) = chosen(row) {
        return Some(attempt);
    }
    let mut attempts: Vec<Value> = serde_json::from_str(&row.attempts).ok()?;
    // A verification sends to exactly one source. Failed attempts have no chosen provider.
    if attempts.len() != 1 {
        return None;
    }
    let attempt = attempts.pop()?;
    if attempt["id"].as_str()?.is_empty()
        || attempt["requested_model"].as_str()? != row.model
        || !attempt["model_check"].is_object()
    {
        return None;
    }
    Some(attempt)
}

fn current(state: &GatewayState, row: &ModelCheckReceipt, attempt: &Value) -> bool {
    let now = crate::upstream::unix_now();
    let Some(provider) = attempt["id"].as_str() else {
        return false;
    };
    if now < row.ts || now - row.ts > 86400 || state.provider_paused(provider) {
        return false;
    }
    let Some(manifest) = state.manifest(provider) else {
        return false;
    };
    let Some(model) = attempt["requested_model"].as_str() else {
        return false;
    };
    if !manifest.free_models.iter().any(|m| m == model)
        || state.directory_availability(&manifest, model) == Some(false)
    {
        return false;
    }
    let Ok((_, version)) = state.dispatch_credential(&manifest) else {
        return false;
    };
    let connection = if crate::claude_cli::owns(&manifest) {
        state
            .claude_cli
            .binding()
            .map(|(subject, epoch)| (subject, Some(epoch)))
    } else {
        state
            .current_quota_subject(&manifest)
            .map(|subject| (subject, None))
    };
    let Some((subject, epoch)) = connection else {
        return false;
    };
    let binding = state
        .model_bindings
        .route(&manifest, model, &version, &subject, epoch.as_ref());
    binding.is_some() && binding.as_deref() == attempt["route_binding"].as_str()
}

fn check_summary(state: &GatewayState, row: &ModelCheckReceipt) -> Value {
    let attempt = checked_attempt(row);
    let proof = attempt.as_ref().and_then(|a| a.get("model_check"));
    json!({
        "request_id":row.request_id,"at":row.ts,"provider":attempt.as_ref().and_then(|a|a["id"].as_str()).unwrap_or(&row.provider),"model":row.model,
        "protocol":attempt.as_ref().and_then(|a|a.get("protocol")),
        "tools":proof.and_then(|p|p.get("tools")),"identity":proof.and_then(|p|p.get("identity")),
        "state":if row.outcome != "ok" {"failed"} else {proof.and_then(|p|p["state"].as_str()).unwrap_or("unknown")},
        "current":attempt.as_ref().is_some_and(|a|current(state,row,a)),
        "scope":proof.and_then(|p|p["scope"].as_str()).unwrap_or("unknown"),
    })
}

fn relation(actual: &Value, check: &Value) -> &'static str {
    if actual["id"] != check["id"] {
        return "different-source";
    }
    match (
        actual["route_binding"].as_str(),
        check["route_binding"].as_str(),
    ) {
        (Some(a), Some(b)) if !a.is_empty() && a == b => "same-route",
        (Some(_), Some(_)) => "changed-route",
        _ => "unknown",
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct QueryOptions {
    request_id: Option<String>,
    model: Option<String>,
}

fn no_store(mut response: Response) -> Response {
    response.headers_mut().insert(
        axum::http::header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("no-store"),
    );
    response
}

pub(super) async fn read(
    State(state): State<Arc<GatewayState>>,
    Path(id): Path<String>,
    Query(q): Query<QueryOptions>,
) -> Response {
    if q.request_id.is_some() == q.model.is_some()
        || q.request_id
            .as_ref()
            .or(q.model.as_ref())
            .is_none_or(|v| v.is_empty() || v.len() > 512)
    {
        return no_store(error(StatusCode::BAD_REQUEST, "invalid-evidence-query"));
    }
    let result = tokio::task::spawn_blocking(move || inspect(&state, &id, q)).await;
    no_store(match result {
        Ok(Some(value)) => Json(value).into_response(),
        _ => unavailable(),
    })
}

fn inspect(state: &GatewayState, id: &str, q: QueryOptions) -> Option<Value> {
    state.flush_router_state();
    // Finish ledger IO before acquiring any source locks. No request is dispatched.
    let (actual, check) = {
        let db = state.ledger.as_ref()?.lock().ok()?;
        if let Some(request) = q.request_id {
            let Some(actual) = db.model_receipt(id, &request).ok()? else {
                if !state.model_check_history_ready(id, None) {
                    return None;
                }
                return Some(json!({"status":"not-found"}));
            };
            if actual.request_path.as_deref() == Some("/v1/aubridge/verify-model") {
                if !state.model_check_history_ready(id, Some(&actual.model)) {
                    return None;
                }
                (None, Some(actual))
            } else {
                let Some(route) = chosen(&actual) else {
                    return Some(json!({"status":"no-route"}));
                };
                if !state.model_check_history_ready(id, route["requested_model"].as_str()) {
                    return None;
                }
                let check = db
                    .latest_model_check(
                        id,
                        route["requested_model"].as_str()?,
                        Some(&request),
                        actual.ts,
                    )
                    .ok()?;
                (Some(route), check)
            }
        } else {
            if !state.model_check_history_ready(id, q.model.as_deref()) {
                return None;
            }
            (
                None,
                db.latest_model_check(id, q.model.as_deref()?, None, crate::upstream::unix_now())
                    .ok()?,
            )
        }
    };
    let Some(check) = check else {
        return Some(json!({"status":"no-check"}));
    };
    let comparison = actual
        .as_ref()
        .map(|a| checked_attempt(&check).map_or("unknown", |c| relation(a, &c)));
    Some(json!({"status":"available","check":check_summary(state,&check),"relation":comparison}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn pending_failed_check_hides_older_success_until_storage_recovers() {
        struct Cleanup(std::path::PathBuf);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let root = std::env::temp_dir().join(format!(
            "aubridge-evidence-{}",
            crate::runtime::random_token().unwrap()
        ));
        std::fs::create_dir(&root).unwrap();
        let _cleanup = Cleanup(root.clone());
        let path = root.join("ledger.sqlite");
        let state = Arc::new(
            GatewayState::from_manifests(BTreeMap::new(), "fixture")
                .with_ledger(ledger::Ledger::open(&path).unwrap()),
        );
        let sql = rusqlite::Connection::open(&path).unwrap();
        let now = crate::upstream::unix_now();
        let completed =
            |request: &str, client: &str, model: &str, outcome: &str| ledger::CompletedRequest {
                decision: ledger::DecisionRecord {
                    request_id: Some(request.into()),
                    client_id: Some(client.into()),
                    ts: now,
                    model: model.into(),
                    provider: "source".into(),
                    outcome: outcome.into(),
                    request_path: Some("/v1/aubridge/verify-model".into()),
                    purpose: Some("model-check".into()),
                    attempts: json!([{"id":"source","chosen":true,"requested_model":model,
                        "protocol":"chat","model_check":{"state":"verified","scope":"basic"}}])
                    .to_string(),
                    ..Default::default()
                },
                usage: vec![],
            };
        for (id, client, model) in [
            ("old", "app", "m"),
            ("other", "other-app", "m"),
            ("other-model", "app", "n"),
        ] {
            state.record_request(completed(id, client, model, "ok"));
        }
        let mut business = completed("business", "app", "m", "ok");
        business.decision.model = "group-alias".into();
        business.decision.request_path = Some("/v1/messages".into());
        business.decision.purpose = None;
        state.record_request(business);
        let query = |model: &str| QueryOptions {
            model: Some(model.into()),
            request_id: None,
        };
        let request = |id: &str| QueryOptions {
            model: None,
            request_id: Some(id.into()),
        };
        assert_eq!(
            inspect(&state, "app", query("m")).unwrap()["check"]["state"],
            "verified"
        );
        sql.execute_batch("CREATE TRIGGER fail_check BEFORE INSERT ON decisions WHEN NEW.request_id='new-failure' BEGIN SELECT RAISE(FAIL,'fixture storage failure'); END;").unwrap();
        state.record_request(completed("new-failure", "app", "m", "failed"));
        assert!(
            inspect(&state, "app", query("m")).is_none(),
            "a pending failure must not leave the older passing check visible"
        );
        for id in ["old", "business", "new-failure"] {
            assert!(inspect(&state, "app", request(id)).is_none());
        }
        assert_eq!(
            inspect(&state, "other-app", query("m")).unwrap()["check"]["state"],
            "verified"
        );
        assert_eq!(
            inspect(&state, "app", query("n")).unwrap()["check"]["state"],
            "verified"
        );
        let response = read(State(state.clone()), Path("app".into()), Query(query("m"))).await;
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(response.headers()["cache-control"], "no-store");
        sql.execute_batch("DROP TRIGGER fail_check;").unwrap();
        let recovered = inspect(&state, "app", query("m")).unwrap();
        assert_eq!(recovered["check"]["request_id"], "new-failure");
        assert_eq!(recovered["check"]["state"], "failed");
        assert_eq!(
            inspect(&state, "app", request("business")).unwrap()["check"]["request_id"],
            "old"
        );
        drop(sql);
        drop(state);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn binding_changes_with_connection_account_and_capability_but_not_fetch_time() {
        let bindings = Bindings::default();
        let mut m:Manifest=serde_json::from_value(json!({"id":"a","version":"1","provider":{"base":"http://localhost/v1","auth":"bearer"},"free_models":["m"],"permissions":{"net":["localhost"],"store_key":false}})).unwrap();
        let version = Arc::new(());
        m.model_facts.insert("m".into(), Default::default());
        let first = bindings.route(&m, "m", &version, "account", None).unwrap();
        m.model_facts.get_mut("m").unwrap().observed_at = Some(123);
        assert_eq!(
            Some(first.clone()),
            bindings.route(&m, "m", &version, "account", None)
        );
        m.model_facts.get_mut("m").unwrap().tools = Some(false);
        assert_ne!(
            Some(first.clone()),
            bindings.route(&m, "m", &version, "account", None)
        );
        assert_ne!(
            bindings.route(&m, "m", &version, "account", None),
            bindings.route(&m, "m", &version, "other", None)
        );
        assert_ne!(
            bindings.route(&m, "m", &version, "account", None),
            bindings.route(&m, "m", &Arc::new(()), "account", None)
        );
        assert_eq!(
            relation(
                &json!({"id":"b","route_binding":first}),
                &json!({"id":"a","route_binding":first})
            ),
            "different-source"
        );
        assert_eq!(relation(&json!({"id":"a"}), &json!({"id":"a"})), "unknown");
    }
}
