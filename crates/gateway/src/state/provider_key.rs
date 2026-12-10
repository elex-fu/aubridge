use super::{Arc, GatewayState};

impl GatewayState {
    /// Only an audited authenticated endpoint may receive a candidate credential.
    /// No body or credential is included in an error or kept after this call.
    pub(crate) async fn verify_and_replace(&self, id: &str, key: &str) -> Result<(), &'static str> {
        if key.trim().is_empty() || key.len() > 4096 {
            return Err("无效的厂商 Key");
        }
        let (manifest, version) = {
            // A candidate is tested only for the same built-in connection that
            // can later receive it. Read manifest and generation in lock order.
            let manifests = self.manifests.read().map_err(|_| "来源暂不可读")?;
            let manifest = manifests.get(id).ok_or("来源不存在")?;
            if !manifest.permissions.store_key
                || self.is_custom_provider(id)
                || self
                    .plugin_ids
                    .read()
                    .map_err(|_| "来源暂不可读")?
                    .contains(id)
            {
                return Err("此来源不支持厂商凭据验证");
            }
            let versions = self
                .connection_versions
                .read()
                .map_err(|_| "来源暂不可读")?;
            (
                manifest.clone(),
                versions.get(id).cloned().ok_or("来源不存在")?,
            )
        };
        let zhipu = crate::zhipu_price::applies(&manifest);
        let request = if id == "openrouter"
            && manifest.provider.base == "https://openrouter.ai/api/v1"
            && manifest.provider.auth == manifest::schema::AuthKind::Bearer
            && manifest.provider.protocol == manifest::schema::WireProtocol::Chat
        {
            self.http().get("https://openrouter.ai/api/v1/key")
        } else if zhipu && self.zhipu_price.view(crate::upstream::unix_now()).verified {
            self.http().post("https://open.bigmodel.cn/api/paas/v4/chat/completions").json(&serde_json::json!({
                "model":crate::zhipu_price::MODEL,"messages":[{"role":"user","content":"Reply OK."}],
                "max_tokens":8,"thinking":{"type":"disabled"},"stream":false
            }))
        } else {
            return Err("没有适用的厂商验证依据。请先核对来源或刷新官方价格。");
        };
        let response = request
            .bearer_auth(key)
            .timeout(std::time::Duration::from_secs(12))
            .send()
            .await
            .map_err(|_| "无法连接厂商，旧凭据保留")?;
        if !response.status().is_success() {
            return Err("厂商未接受验证，旧凭据保留");
        }
        let bytes = crate::stream::read_limited(response, 64 * 1024)
            .await
            .map_err(|_| "厂商回执不完整，旧凭据保留")?;
        let payload: serde_json::Value =
            serde_json::from_slice(&bytes).map_err(|_| "厂商回执无法核对，旧凭据保留")?;
        let accepted = if zhipu {
            payload["model"]
                .as_str()
                .is_some_and(|m| m.eq_ignore_ascii_case(crate::zhipu_price::MODEL))
                && payload["choices"].as_array().is_some_and(|c| !c.is_empty())
        } else {
            payload["data"]["usage"].is_number() && payload["data"]["label"].is_string()
        };
        if !accepted {
            return Err("厂商回执无法核对，旧凭据保留");
        }
        self.replace_current_key(id, key, &version)
    }
    fn replace_current_key(
        &self,
        id: &str,
        key: &str,
        version: &super::ConnectionVersion,
    ) -> Result<(), &'static str> {
        let _write = self.key_writes.lock().map_err(|_| "凭据写入暂不可用")?;
        if !self
            .connection_versions
            .read()
            .map_err(|_| "来源暂不可读")?
            .get(id)
            .is_some_and(|v| Arc::ptr_eq(v, version))
        {
            return Err("验证期间来源或凭据已变化，请重新核对");
        }
        self.store_key_locked(id, key)
            .map_err(|_| "保存失败，请重新读取钥匙串状态")
    }
    /// Retry a failed startup/plugin read. A late read must never undo a save,
    /// clear or change of source identity while the OS was asking for access.
    pub fn reload_provider_key(&self, id: &str) -> Result<&'static str, String> {
        let (manifest, version) = {
            let manifests = self.manifests.read().expect("manifests lock");
            let manifest = manifests
                .get(id)
                .filter(|m| m.permissions.store_key)
                .ok_or("来源不存在或不使用系统钥匙串")?;
            let versions = self
                .connection_versions
                .read()
                .expect("connection versions lock");
            let version = versions.get(id).ok_or("来源已变化，请刷新")?;
            if !self
                .keys
                .read()
                .expect("keys lock")
                .get(id)
                .is_some_and(Result::is_err)
            {
                return Err("该来源没有等待重试的钥匙串读取".into());
            }
            (manifest.clone(), version.clone())
        };
        let store = self.key_store.as_ref().ok_or("系统钥匙串未接入")?;
        let saved = store.get(id).map_err(|e| e.to_string())?;
        let _write = self.key_writes.lock().map_err(|_| "凭据写入暂不可用")?;
        let mut versions = self
            .connection_versions
            .write()
            .expect("connection versions lock");
        if !versions
            .get(id)
            .is_some_and(|current| Arc::ptr_eq(current, &version))
        {
            return Err("读取期间来源或凭据已变化，请刷新".into());
        }
        let mut keys = self.keys.write().expect("keys lock");
        if !keys.get(id).is_some_and(Result::is_err) {
            return Err("凭据状态已变化，请刷新".into());
        }
        match saved {
            Some(key) => {
                keys.insert(id.to_owned(), Ok(key));
            }
            None => {
                keys.remove(id);
            }
        }
        drop(keys);
        versions.insert(id.to_owned(), Arc::new(()));
        self.set_key_retry_at(id, None);
        self.baseline_external_api_key(&manifest);
        Ok(self.resolve_api_key_for(id, Some(&manifest)).1)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use credentials::{KeyRead, KeyReadError, KeyStore};
    use std::sync::{
        atomic::{AtomicBool, Ordering},
        Barrier,
    };

    #[tokio::test]
    async fn failed_or_superseded_verification_keeps_the_saved_key() {
        use credentials::KeyStore;
        let store = Arc::new(credentials::MemoryStore::default());
        let m = registry::openrouter();
        let http = reqwest::Client::builder()
            .no_proxy()
            .proxy(reqwest::Proxy::all("http://127.0.0.1:1").unwrap())
            .build()
            .unwrap();
        let state = GatewayState::from_manifests([(m.id.clone(), m)].into(), "test")
            .with_key_store(store.clone())
            .with_client(http);
        state.set_provider_key("openrouter", "previous").unwrap();
        let version = state.connection_versions.read().unwrap()["openrouter"].clone();
        assert!(state
            .verify_and_replace("openrouter", "candidate")
            .await
            .is_err());
        assert_eq!(
            store.get("openrouter").unwrap().as_deref(),
            Some("previous")
        );
        state
            .set_provider_key("openrouter", "newer-change")
            .unwrap();
        assert!(state
            .replace_current_key("openrouter", "stale-candidate", &version)
            .is_err());
        assert_eq!(
            store.get("openrouter").unwrap().as_deref(),
            Some("newer-change")
        );
        let current = state.connection_versions.read().unwrap()["openrouter"].clone();
        state
            .replace_current_key("openrouter", "verified-candidate", &current)
            .unwrap();
        assert_eq!(
            store.get("openrouter").unwrap().as_deref(),
            Some("verified-candidate")
        );
    }

    #[test]
    fn provider_key_retry_cannot_replace_a_newer_saved_key() {
        struct DelayedRead {
            first: AtomicBool,
            gate: Barrier,
        }
        impl KeyStore for DelayedRead {
            fn get(&self, _: &str) -> KeyRead {
                if self.first.swap(false, Ordering::SeqCst) {
                    return Err(KeyReadError);
                }
                self.gate.wait();
                self.gate.wait();
                Ok(Some("stale-fixture".into()))
            }
            fn set(&self, _: &str, _: &str) -> Result<(), String> {
                Ok(())
            }
            fn delete(&self, _: &str) -> Result<(), String> {
                unreachable!()
            }
        }
        let store = Arc::new(DelayedRead {
            first: AtomicBool::new(true),
            gate: Barrier::new(2),
        });
        let m = registry::openrouter();
        let state = Arc::new(
            GatewayState::from_manifests([(m.id.clone(), m)].into(), "test")
                .with_key_store(store.clone()),
        );
        let reader = std::thread::spawn({
            let state = state.clone();
            move || state.reload_provider_key("openrouter")
        });
        store.gate.wait();
        state.set_provider_key("openrouter", "new-fixture").unwrap();
        store.gate.wait();
        assert!(reader.join().unwrap().is_err());
        assert_eq!(
            state.api_key_opt("openrouter").as_deref(),
            Some("new-fixture")
        );
    }
}
