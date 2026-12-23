//! Only a request admitted after the cooldown may report a recovery win.
//! The attempt owns the lease through the last stream event. Dropping a request
//! (including before response headers) releases it without recording a success.
use super::{Arc, BTreeMap, ConnectionVersion, GatewayState, Mutex};
use std::sync::Weak;

pub(crate) struct Probe {
    window: u64,
    connection: Weak<()>,
}

#[derive(Default)]
pub(super) struct Probes(Mutex<BTreeMap<String, Weak<Probe>>>);

impl GatewayState {
    // Skip a busy source before waiting for a subscription slot. A final
    // admission at dispatch still handles races with concurrently planned work.
    pub(crate) fn probe_running(&self, id: &str, window: u64) -> bool {
        let versions = self
            .connection_versions
            .read()
            .expect("connection versions lock");
        let Some(version) = versions.get(id) else {
            return false;
        };
        self.recovery_probes
            .0
            .lock()
            .expect("recovery probes")
            .get(id)
            .and_then(Weak::upgrade)
            .is_some_and(|p| p.window == window && p.connection.ptr_eq(&Arc::downgrade(version)))
    }

    pub(crate) fn admit_probe(
        &self,
        id: &str,
        version: &ConnectionVersion,
        now: u64,
    ) -> Result<Option<Arc<Probe>>, &'static str> {
        let providers = self.providers.read().expect("providers lock");
        let provider = providers.get(id).ok_or("provider-disabled")?;
        let Some(window) = provider.breaker.open_until else {
            return Ok(None);
        };
        if window > now {
            return Err("circuit-open");
        }
        let mut probes = self.recovery_probes.0.lock().expect("recovery probes");
        probes.retain(|_, lease| lease.strong_count() > 0);
        let connection = Arc::downgrade(version);
        if probes
            .get(id)
            .and_then(Weak::upgrade)
            .is_some_and(|p| p.window == window && p.connection.ptr_eq(&connection))
        {
            return Err("circuit-probing");
        }
        let lease = Arc::new(Probe { window, connection });
        probes.insert(id.into(), Arc::downgrade(&lease));
        Ok(Some(lease))
    }

    pub fn apply_breaker_failure(&self, id: &str, now: u64) {
        self.settle_breaker(id, None, false, now);
    }

    /// A completion without a probe lease can only clear a closed streak.
    pub fn apply_breaker_success(&self, id: &str) {
        self.settle_breaker(id, None, true, crate::upstream::unix_now());
    }

    // The outer update_bound_connection also verifies credentials and CLI
    // generation. Match the admission window under the same lock as the write.
    pub(crate) fn settle_breaker(
        &self,
        id: &str,
        probe: Option<&Probe>,
        success: bool,
        now: u64,
    ) -> bool {
        let mut providers = self.providers.write().expect("providers lock");
        let Some(source) = providers.get_mut(id) else {
            return false;
        };
        let b = &mut source.breaker;
        if b.open_until != probe.map(|p| p.window) {
            return false;
        }
        *b = if success {
            router::breaker::record_success(b)
        } else {
            router::breaker::record_failure(b, now)
        };
        drop(providers);
        self.mark_dirty(id);
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cancellation_frees_only_its_own_probe() {
        let manifest = serde_json::from_value(serde_json::json!({
            "id":"a","version":"1","provider":{"base":"http://127.0.0.1","auth":"bearer"},
            "free_models":["m"],"permissions":{"net":["127.0.0.1"],"store_key":false}
        }))
        .unwrap();
        let state = GatewayState::from_manifests(BTreeMap::from([("a".into(), manifest)]), "token");
        for _ in 0..5 {
            state.apply_breaker_failure("a", 0);
        }
        let current = Arc::new(());
        assert!(matches!(
            state.admit_probe("a", &current, 29),
            Err("circuit-open")
        ));
        let old = state.admit_probe("a", &Arc::new(()), 30).unwrap().unwrap();
        let first = state.admit_probe("a", &current, 30).unwrap().unwrap();
        drop(old);
        assert!(matches!(
            state.admit_probe("a", &current, 30),
            Err("circuit-probing")
        ));
        drop(first);
        let retry = state.admit_probe("a", &current, 31).unwrap().unwrap();
        state.settle_breaker("a", Some(&retry), false, 31);
        state.settle_breaker("a", Some(&retry), true, 62);
        state.apply_breaker_failure("a", 63);
        let snapshot = state.snapshot();
        assert_eq!(snapshot[0].breaker.open_until, Some(61));
        assert_eq!(snapshot[0].breaker.half_wins, 0);
    }
}
