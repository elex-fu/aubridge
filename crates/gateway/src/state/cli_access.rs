use super::GatewayState;
use agents::{AgentWiring, ManagedCredential};
use std::path::{Component, Path, PathBuf};

const UNAVAILABLE: &str = "registered_cli_unavailable";

impl GatewayState {
    pub(crate) fn magpie_config_root(&self) -> Option<&Path> {
        self.user_config_roots
            .as_ref()
            .map(|(_, xdg)| xdg.as_path())
    }

    pub(crate) fn with_user_config_roots(mut self, home: PathBuf, xdg_config: PathBuf) -> Self {
        self.user_config_roots = Some((home, xdg_config));
        self
    }

    pub(crate) fn require_legacy_wiring_locked(&self, id: &str) -> Result<(), &'static str> {
        if self.registered_only() || self.has_managed_client_locked(id) {
            Err(UNAVAILABLE)
        } else {
            Ok(())
        }
    }

    fn verified_key_locked(&self, w: &dyn AgentWiring) -> Option<String> {
        if !self.managed_target_is_private(w.id()) {
            return None;
        }
        match w.managed_credential().ok()? {
            ManagedCredential::Owned(key) if self.active_managed_key(w.id(), &key) => Some(key),
            _ => None,
        }
    }

    pub(super) fn cli_access_locked(&self, w: &dyn AgentWiring) -> &'static str {
        if self.require_legacy_wiring_locked(w.id()).is_ok() {
            "legacy"
        } else if self.verified_key_locked(w).is_some() {
            "registered"
        } else {
            "unavailable"
        }
    }

    pub(super) fn require_cli_editable_locked(&self, id: &str) -> Result<(), &'static str> {
        if self.require_legacy_wiring_locked(id).is_ok() {
            return Ok(());
        }
        self.cli_credential_locked(id).map(|_| ())
    }

    pub(crate) fn cli_credential_locked(&self, id: &str) -> Result<String, &'static str> {
        let paths = self.agents_paths().ok_or("wiring_unavailable")?;
        let w = agents::wirings(paths, self.port(), vec![])
            .into_iter()
            .find(|w| w.id() == id)
            .ok_or("unknown_agent")?;
        if self.require_legacy_wiring_locked(id).is_ok() {
            return w
                .wired()
                .then(|| format!("aubridge-{id}"))
                .ok_or("not_wired");
        }
        if w.wired() {
            if let Some(key) = self.verified_key_locked(w.as_ref()) {
                return Ok(key);
            }
        }
        Err(UNAVAILABLE)
    }

    pub(crate) fn cli_credential(&self, id: &str) -> Result<String, &'static str> {
        let _guard = self.agents_io.lock().map_err(|_| UNAVAILABLE)?;
        self.cli_credential_locked(id)
    }

    /// A per-project path is valid for legacy placeholders. An application bearer
    /// may only be installed in a user configuration, even when its contents match.
    pub(crate) fn managed_target_is_private(&self, id: &str) -> bool {
        self.check_agent_target(id, false)
    }

    pub(crate) fn can_create_agent_target(&self, id: &str) -> bool {
        self.check_agent_target(id, true)
    }

    fn check_agent_target(&self, id: &str, creating: bool) -> bool {
        let Some(p) = self.agents_paths() else {
            return false;
        };
        let profile = p.codex_config.with_file_name("aubridge.config.toml");
        let files: &[&Path] = match id {
            "claude-code" => &[&p.claude_settings],
            // The oldest install has only an inline config.toml and its stash.
            // Its adapter restores the default and exclusively creates the profile.
            "codex" => &[&profile, &p.codex_config],
            "gemini" => &[&p.gemini_env, &p.gemini_settings],
            "opencode" => &[&p.opencode_config],
            _ => return false,
        };
        if !files
            .iter()
            .all(|path| safe_config_file(path, creating || id == "codex", creating))
        {
            return false;
        }
        let Some((home, xdg)) = &self.user_config_roots else {
            return true; // Explicitly injected paths, e.g. isolated embedded installations.
        };
        let Some(dir) = files[0].parent() else {
            return false;
        };
        match id {
            "opencode" => dir == xdg.join("opencode"),
            "claude-code" => dir == home.join(".claude") || private_directory(dir),
            "codex" => dir == home.join(".codex") || private_directory(dir),
            "gemini" => {
                p.gemini_env.parent() == p.gemini_settings.parent()
                    && dir.file_name().is_some_and(|s| s == ".gemini")
                    && (dir == home.join(".gemini") || dir.parent().is_some_and(private_directory))
            }
            _ => false,
        }
    }
}

fn safe_config_file(path: &Path, allow_absent: bool, creating: bool) -> bool {
    if !path.is_absolute() || path.components().any(|c| matches!(c, Component::ParentDir)) {
        return false;
    }
    match path.symlink_metadata() {
        Ok(meta) if meta.is_file() => {
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                if meta.nlink() != 1 {
                    return false;
                }
            }
        }
        Err(e) if allow_absent && e.kind() == std::io::ErrorKind::NotFound => {}
        _ => return false,
    }
    path.ancestors().skip(1).all(|dir| {
        // /tmp and /var are system aliases on macOS, including in the temp HOME.
        let system_alias =
            cfg!(target_os = "macos") && matches!(dir.to_str(), Some("/tmp" | "/var"));
        let directory = match dir.symlink_metadata() {
            Ok(m) => m.is_dir() || system_alias,
            Err(e) => creating && e.kind() == std::io::ErrorKind::NotFound,
        };
        directory
            && dir
                .join(".git")
                .symlink_metadata()
                .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
    })
}

fn private_directory(path: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        path.symlink_metadata()
            .is_ok_and(|m| m.is_dir() && m.permissions().mode() & 0o077 == 0)
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn state(home: &Path) -> GatewayState {
        let config = home.join(".config");
        GatewayState::from_manifests(Default::default(), "aubridge")
            .with_agents(agents::AgentsPaths {
                claude_settings: home.join(".claude/settings.json"),
                codex_config: home.join(".codex/config.toml"),
                opencode_config: config.join("opencode/opencode.json"),
                gemini_settings: home.join(".gemini/settings.json"),
                gemini_env: home.join(".gemini/.env"),
                state_dir: home.join("state"),
            })
            .with_user_config_roots(home.to_owned(), config)
    }

    #[test]
    fn oldest_codex_inline_config_can_be_migrated_and_its_profile_repaired_after_cutover() {
        let home = std::env::temp_dir().join(crate::runtime::random_token().unwrap());
        fs::create_dir_all(home.join(".codex")).unwrap();
        fs::create_dir(home.join("state")).unwrap();
        let original = "model = \"user-model\"\n";
        let inline = format!(
            "# aubridge: active provider\nmodel_provider = \"aubridge\"\n{original}\n\
             # aubridge: managed block, disconnect restores original\n[model_providers.aubridge]\n\
             name = \"aubridge\"\nbase_url = \"http://127.0.0.1:3427/v1\"\nenv_key = \"AUBRIDGE_TOKEN\"\n\
             wire_api = \"chat\"\n\n# aubridge: set as active provider\nmodel_provider = \"aubridge\"\n"
        );
        let config = home.join(".codex/config.toml");
        fs::write(&config, inline).unwrap();
        fs::write(
            home.join("state/codex.stash.txt"),
            format!("{original}\n---mtime---\n8"),
        )
        .unwrap();
        let old = state(&home);
        let wiring = old.codex_wiring().unwrap();
        assert!(old.managed_target_is_private("codex"));
        assert!(
            matches!(wiring.managed_credential().unwrap(), ManagedCredential::Owned(k) if k=="aubridge-codex")
        );
        let key = format!("abk1_{}", crate::runtime::random_token().unwrap());
        let hash = credentials::quota::subject_tag("client-connection-v1", &key);
        let mut db = ledger::Ledger::open(home.join("ledger.sqlite")).unwrap();
        db.stage_client_migration("owned", "codex", "Codex", &hash, None)
            .unwrap();
        wiring
            .replace_managed_credential("aubridge-codex", &key)
            .unwrap();
        db.finish_client_migration("owned", &hash, 10).unwrap();
        let compat = state(&home).with_ledger(db);
        assert_eq!(compat.cli_credential("codex").unwrap(), key);
        assert!(compat.set_agent_wired("codex", true, None).is_ok());
        let overview = compat.agents_overview().unwrap();
        let row = overview.iter().find(|row| row["id"] == "codex").unwrap();
        assert_eq!(row["access"], "registered");
        assert!(row["token"].is_null());
        assert!(!serde_json::to_string(row).unwrap().contains(&key));
        assert_eq!(fs::read_to_string(&config).unwrap(), original);
        drop(compat);

        let mut db = ledger::Ledger::open(home.join("ledger.sqlite")).unwrap();
        db.set_client_mode("compat", "registered").unwrap();
        let strict = state(&home).with_ledger(db);
        strict.set_port(13543);
        strict.repair_codex_port().unwrap();
        assert_eq!(strict.cli_credential("codex").unwrap(), key);
        strict.set_agent_model("codex", crate::AUTO_MODEL).unwrap();
        assert_eq!(strict.cli_credential("codex").unwrap(), key);
        assert!(!strict
            .agent_config("codex")
            .unwrap()
            .to_string()
            .contains(&key));
        drop(strict);

        let mut db = ledger::Ledger::open(home.join("ledger.sqlite")).unwrap();
        db.mutate_client("owned", 1, None, 20).unwrap();
        let disabled = state(&home).with_ledger(db);
        assert_eq!(disabled.cli_credential("codex"), Err(UNAVAILABLE));
        assert!(disabled.set_agent_wired("codex", true, None).is_err());
        assert!(disabled
            .set_agent_model("codex", crate::AUTO_MODEL)
            .is_err());
        disabled.repair_codex_port().unwrap();
        assert!(fs::read_to_string(home.join(".codex/aubridge.config.toml"))
            .unwrap()
            .contains("127.0.0.1:13543"));
        let preview = disabled.agent_disconnect_preview("codex").unwrap();
        disabled
            .set_agent_wired("codex", false, Some(&preview))
            .unwrap();
        assert!(!home.join(".codex/aubridge.config.toml").exists());
        assert_eq!(fs::read_to_string(config).unwrap(), original);
        drop(disabled);
        fs::remove_dir_all(home).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn bearer_targets_reject_project_files_and_links_even_before_profile_creation() {
        use std::os::unix::fs::symlink;
        let home = std::env::temp_dir().join(crate::runtime::random_token().unwrap());
        fs::create_dir_all(home.join(".codex")).unwrap();
        let st = state(&home);
        let profile = home.join(".codex/aubridge.config.toml");
        let external = home.join("outside");
        fs::write(&external, "unchanged").unwrap();
        assert!(st.managed_target_is_private("codex"));
        symlink(&external, &profile).unwrap();
        assert!(!st.managed_target_is_private("codex"));
        fs::remove_file(&profile).unwrap();
        fs::hard_link(&external, &profile).unwrap();
        assert!(!st.managed_target_is_private("codex"));
        fs::remove_file(&profile).unwrap();
        fs::create_dir(home.join(".git")).unwrap();
        assert!(!st.managed_target_is_private("codex"));
        let target = home.join(".config/opencode/opencode.json");
        fs::create_dir_all(target.parent().unwrap()).unwrap();
        fs::write(&target, "{}").unwrap();
        assert!(!st.managed_target_is_private("opencode"));
        fs::remove_dir(home.join(".git")).unwrap();
        assert!(st.managed_target_is_private("opencode"));
        let mut st = st;
        st.agents.as_mut().unwrap().opencode_config = external.clone();
        assert!(!st.managed_target_is_private("opencode"));
        assert_eq!(fs::read_to_string(external).unwrap(), "unchanged");
        fs::remove_dir_all(home).unwrap();
    }
}
