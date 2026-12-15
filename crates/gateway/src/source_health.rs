//! Independent facts; health never generates an inference request.
use manifest::schema::Manifest;
use serde_json::{json, Value};

use super::{ConnectionVersion, GatewayState};
use crate::usage_policy::CostAccess;
use std::collections::BTreeMap;
use std::sync::{Arc, RwLock};

#[derive(Default)]
pub(crate) struct Observations(RwLock<BTreeMap<String, Observation>>);

struct Observation {
    version: ConnectionVersion,
    subject: String,
    last_check: Option<Value>,
    last_real_success_at: Option<u64>,
}

impl Observations {
    fn record(
        &self,
        id: &str,
        version: &ConnectionVersion,
        subject: &str,
        update: impl FnOnce(&mut Observation),
    ) {
        let mut entries = self.0.write().expect("source observations lock");
        let entry = entries.entry(id.into()).or_insert_with(|| Observation {
            version: version.clone(),
            subject: subject.into(),
            last_check: None,
            last_real_success_at: None,
        });
        if !Arc::ptr_eq(&entry.version, version) || entry.subject != subject {
            *entry = Observation {
                version: version.clone(),
                subject: subject.into(),
                last_check: None,
                last_real_success_at: None,
            };
        }
        update(entry);
    }
}

impl GatewayState {
    /// Call only after the existing bound connection guard accepts this receipt.
    pub(crate) fn record_source_success(
        &self,
        id: &str,
        version: &ConnectionVersion,
        subject: &str,
        now: u64,
    ) {
        self.source_health.record(id, version, subject, |entry| {
            entry.last_real_success_at = Some(now)
        });
    }

    pub(crate) fn record_source_check(
        &self,
        id: &str,
        version: &ConnectionVersion,
        subject: &str,
        status: &str,
        model: &str,
        now: u64,
    ) {
        self.source_health.record(id, version, subject, |entry| {
            entry.last_check = Some(json!({
                "status":status,"model":model,"observed_at":now,"scope":"explicit_source_inference"
            }))
        });
    }

    pub(crate) fn source_health(&self, manifest: &Manifest, now: u64) -> Value {
        let (present, read_issue) = if crate::claude_cli::owns(manifest) {
            (self.claude_cli.ready(), None)
        } else if self.is_chatgpt(manifest) {
            (self.has_chatgpt_login(), None)
        } else {
            let (key, source) = self.resolve_api_key_for(&manifest.id, Some(manifest));
            (
                key.is_some_and(|key| !key.trim().is_empty()),
                (source == "keychain_unavailable").then_some(source),
            )
        };
        let local = matches!(
            crate::route_plan::credential(self, manifest),
            Some(crate::route_plan::Credential::Local)
        );
        let source = self
            .providers
            .read()
            .expect("providers lock")
            .get(&manifest.id)
            .cloned();
        let usable = source.as_ref().is_some_and(|source| {
            (present || local) && source.key_retry_at.is_none_or(|at| at <= now)
        });
        let directory = serde_json::to_value(self.directory_view(manifest)).unwrap_or(Value::Null);
        let confirmed: Vec<_> = manifest
            .free_models
            .iter()
            .filter(|model| self.confirmed_free(manifest, model, now))
            .collect();
        // Match a newly registered application's fee checks without resolving a
        // particular client, dispatching a request or consuming any allowance.
        let policy =
            self.effective_cost_policy(CostAccess::UnissuedApplication { free_only: false });
        let model_admission: BTreeMap<_, _> = manifest
            .free_models
            .iter()
            .map(|model| {
                let reason = self.cost_block_for(&policy, manifest, model, now);
                (model, reason.unwrap_or("allowed"))
            })
            .collect();
        let identity = credentials::usage_policy::connection_identity(manifest);
        let authorized = self.subscription_transport(manifest)
            && policy
                .global
                .subscription_authorizations
                .iter()
                .any(|authorization| {
                    authorization.provider == manifest.id
                        && authorization.connection_identity == identity
                });
        let version = self
            .connection_versions
            .read()
            .expect("connection versions lock")
            .get(&manifest.id)
            .cloned();
        let subject = self.current_quota_subject(manifest);
        let observations = self
            .source_health
            .0
            .read()
            .expect("source observations lock");
        let observation = observations.get(&manifest.id).filter(|entry| {
            version
                .as_ref()
                .is_some_and(|version| Arc::ptr_eq(version, &entry.version))
                && subject.as_deref() == Some(entry.subject.as_str())
        });
        json!({
            "credential":{"present":present,"usable":usable,"required":!local,"read_issue":read_issue},
            "paused":self.provider_paused(&manifest.id),
            "last_check":observation.and_then(|entry|entry.last_check.as_ref()),
            "last_real_success_at":observation.and_then(|entry|entry.last_real_success_at),
            "directory":{
                "fetched_at":directory["fetched_at"],"checked_at":directory["checked_at"],
                "stale":directory["stale"],"issue":directory["issue"]
            },
            "quota":source.map(|source|source.quota.view(now)),
            "cost":{
                "model_admission":model_admission,
                "intent":policy.global.cost_intent,
                "basis":if !confirmed.is_empty() {"confirmed_free"} else if authorized {"authorized_subscription"} else {"unconfirmed"},
                "confirmed_free_models":confirmed,
                "price_evidence":crate::zhipu_price::applies(manifest).then(|| self.zhipu_price.view(now)),
                "connection_identity":identity,
                "subscription_eligible":self.subscription_transport(manifest),
                "subscription_billing_notice": (self.subscription_transport(manifest)
                    && manifest.provider.base=="https://api.kimi.com/coding/v1")
                    .then_some("kimi_vendor_extra_usage"),
                "authorized":authorized
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn free_models_match_the_effective_price_proof() {
        use crate::catalog::{Model, OpenRouterCatalog, Snapshot, OPENROUTER_MODELS};
        use credentials::usage_policy::CostIntent;
        let mut manifest = registry::openrouter();
        manifest.free_models = vec!["vendor/ready:free".into(), "vendor/unproven:free".into()];
        let mut state = GatewayState::from_manifests(
            BTreeMap::from([(manifest.id.clone(), manifest.clone())]),
            "test",
        );
        let catalog = OpenRouterCatalog::new(OPENROUTER_MODELS.into());
        catalog.complete(Ok(Snapshot {
            fetched_at: 100,
            models: manifest
                .free_models
                .iter()
                .enumerate()
                .map(|(index, id)| Model {
                    id: id.clone(),
                    tools: false,
                    context: None,
                    facts: Default::default(),
                    pricing_verified: index == 0,
                })
                .collect(),
        }));
        state.openrouter_catalog = Some(catalog);
        assert_eq!(
            state.source_health(&manifest, 100)["cost"]["model_admission"]["vendor/ready:free"],
            "cost-intent-required"
        );
        state.usage_policy.write().unwrap().cost_intent = Some(CostIntent::ConfirmedFreeOnly);
        let health = state.source_health(&manifest, 100);
        assert_eq!(health["cost"]["intent"], "confirmed_free_only");
        assert_eq!(
            health["cost"]["model_admission"],
            json!({"vendor/ready:free":"allowed", "vendor/unproven:free":"cost-unconfirmed-free"})
        );
        assert_eq!(
            health["cost"]["confirmed_free_models"],
            json!(["vendor/ready:free"])
        );
        let expired = state.source_health(&manifest, 100 + 86400);
        assert_eq!(expired["cost"]["confirmed_free_models"], json!([]));
        assert_eq!(
            expired["cost"]["model_admission"]["vendor/ready:free"],
            "cost-unconfirmed-free"
        );
        state
            .openrouter_catalog
            .as_ref()
            .unwrap()
            .complete(Err(crate::catalog::Issue::Network));
        let failed = state.source_health(&manifest, 101);
        assert_eq!(failed["cost"]["confirmed_free_models"], json!([]));
        assert_eq!(failed["directory"]["fetched_at"], 100);
    }

    #[test]
    fn source_cost_admission_follows_current_subscription_authorization() {
        use credentials::usage_policy::{
            connection_identity, CostIntent, SubscriptionAuthorization, SubscriptionBasis,
        };
        let manifest = registry::kimi_code();
        let state = GatewayState::from_manifests(
            BTreeMap::from([(manifest.id.clone(), manifest.clone())]),
            "test",
        );
        let model = &manifest.free_models[0];
        let admission =
            || state.source_health(&manifest, 100)["cost"]["model_admission"][model].clone();
        state.usage_policy.write().unwrap().cost_intent = Some(CostIntent::FreeThenSubscription);
        assert_eq!(admission(), "cost-subscription-not-authorized");
        state
            .usage_policy
            .write()
            .unwrap()
            .subscription_authorizations = vec![SubscriptionAuthorization {
            provider: manifest.id.clone(),
            connection_identity: connection_identity(&manifest),
            basis: SubscriptionBasis::PersonalChannel,
        }];
        assert_eq!(admission(), "allowed");
        state.usage_policy.write().unwrap().cost_intent = Some(CostIntent::ConfirmedFreeOnly);
        assert_eq!(admission(), "cost-unconfirmed-free");
    }

    #[test]
    fn source_facts_keep_checks_real_tasks_and_credential_identity_separate() {
        let manifest: Manifest =
            serde_json::from_value(json!({"id":"vendor","version":"1","kind":"free_tier",
            "provider":{"base":"https://vendor.invalid/v1","auth":"bearer","protocol":"chat"},
            "free_models":["m"],"permissions":{"net":["vendor.invalid"],"store_key":true}}))
            .unwrap();
        let state = GatewayState::with_keys(
            BTreeMap::from([("vendor".into(), manifest.clone())]),
            "fixture",
            BTreeMap::from([("vendor".into(), "synthetic-key".into())]),
        );
        let (_, version) = state.dispatch_credential(&manifest).unwrap();
        let subject = state.current_quota_subject(&manifest).unwrap();
        state.record_source_check("vendor", &version, &subject, "ok", "m", 100);
        let health = state.source_health(&manifest, 101);
        assert_eq!(health["last_check"]["observed_at"], 100);
        assert!(health["last_real_success_at"].is_null());
        assert!(health["quota"]["remaining"].is_null());
        state.record_source_success("vendor", &version, &subject, 102);
        assert_eq!(
            state.source_health(&manifest, 103)["last_real_success_at"],
            102
        );
        state
            .connection_versions
            .write()
            .unwrap()
            .insert("vendor".into(), Arc::new(()));
        let changed = state.source_health(&manifest, 104);
        assert!(changed["last_check"].is_null());
        assert!(changed["last_real_success_at"].is_null());
        assert!(!changed.to_string().contains("synthetic-key"));
    }
}
