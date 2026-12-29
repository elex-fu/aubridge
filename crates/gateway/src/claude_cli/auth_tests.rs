use super::*;
use std::os::unix::fs::PermissionsExt;
use tokio::task::JoinHandle;

struct ProbeFixture {
    root: PathBuf,
    task: Option<JoinHandle<Option<Login>>>,
    cleanup: bool,
}

impl ProbeFixture {
    fn new(script: &str) -> Self {
        let root = std::env::temp_dir().join(format!(
            "aubridge-auth-cleanup-{}",
            super::super::run::random().unwrap()
        ));
        std::fs::create_dir(&root).unwrap();
        let fixture = Self {
            root,
            task: None,
            cleanup: true,
        };
        let program = fixture.root.join("claude");
        std::fs::write(&program, script).unwrap();
        std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o700)).unwrap();
        fixture
    }

    fn start(&mut self) {
        let program = self.root.join("claude");
        self.task = Some(tokio::spawn(async move { probe(&program).await }));
    }

    async fn ready(&self) -> (u32, u32) {
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let Ok(record) = std::fs::read_to_string(self.root.join("claude.ready")) {
                    let pids: Vec<u32> = record
                        .split_whitespace()
                        .map(|pid| pid.parse().unwrap())
                        .collect();
                    if pids.len() == 2 {
                        return (pids[0], pids[1]);
                    }
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("fake probe did not record parent and child readiness")
    }

    async fn assert_terminated(&mut self, parent: u32, child: u32) {
        let terminated = tokio::time::timeout(Duration::from_secs(3), async {
            while running(parent) || running(child) {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await;
        assert!(
            terminated.is_ok(),
            "probe cleanup left processes running: parent={parent} ({}), child={child} ({})",
            running(parent),
            running(child)
        );
        self.cleanup = false;
    }
}

impl Drop for ProbeFixture {
    fn drop(&mut self) {
        if let Some(task) = &self.task {
            task.abort();
        }
        // A completed cleanup must never signal a potentially reused identifier.
        if let Some(pid) = std::fs::read_to_string(self.root.join("claude.parent"))
            .ok()
            .and_then(|pid| pid.trim().parse::<u32>().ok())
            .filter(|pid| self.cleanup && *pid > 1)
        {
            let child = std::fs::read_to_string(self.root.join("claude.ready"))
                .ok()
                .and_then(|record| record.split_whitespace().nth(1)?.parse().ok());
            let program = self.root.join("claude").to_string_lossy().into_owned();
            if fixture_group_member(pid, pid, &program)
                || child.is_some_and(|child| fixture_group_member(child, pid, "/bin/sleep 60"))
            {
                let _ = std::process::Command::new("/bin/kill")
                    .args(["-KILL", &format!("-{pid}")])
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status();
            }
        }
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

const FORKING_PROBE: &str = r#"#!/bin/sh
printf '%s\n' "$$" > "$0.parent"
/bin/sleep 60 &
child=$!
printf '%s %s\n' "$$" "$child" > "$0.ready"
wait "$child"
"#;

fn running(pid: u32) -> bool {
    let output = std::process::Command::new("/bin/ps")
        .args(["-o", "stat=", "-p", &pid.to_string()])
        .output()
        .unwrap();
    let status = String::from_utf8(output.stdout).unwrap();
    let status = status.trim();
    !status.is_empty() && !status.starts_with('Z')
}

fn fixture_group_member(pid: u32, group: u32, command: &str) -> bool {
    let Ok(output) = std::process::Command::new("/bin/ps")
        .args(["-o", "pgid=,stat=,args=", "-p", &pid.to_string()])
        .output()
    else {
        return false;
    };
    let record = String::from_utf8_lossy(&output.stdout);
    let mut fields = record.split_whitespace();
    fields.next().and_then(|value| value.parse().ok()) == Some(group)
        && fields.next().is_some_and(|status| !status.starts_with('Z'))
        && record.contains(command)
}

#[tokio::test]
async fn aborting_probe_terminates_its_process_group() {
    let mut fixture = ProbeFixture::new(FORKING_PROBE);
    fixture.start();
    let (parent, child) = fixture.ready().await;
    assert!(running(parent));
    assert!(running(child));

    let task = fixture.task.as_mut().unwrap();
    task.abort();
    assert!(matches!(task.await, Err(error) if error.is_cancelled()));
    fixture.assert_terminated(parent, child).await;
}

#[tokio::test]
async fn probe_timeout_terminates_its_process_group() {
    let mut fixture = ProbeFixture::new(FORKING_PROBE);
    fixture.start();
    let (parent, child) = fixture.ready().await;
    assert!(running(parent));
    assert!(running(child));

    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(10)).await;
    tokio::time::resume();
    let login = tokio::time::timeout(Duration::from_secs(3), fixture.task.as_mut().unwrap())
        .await
        .expect("probe timeout did not complete")
        .unwrap();
    assert!(login.is_none());
    fixture.assert_terminated(parent, child).await;
}

#[tokio::test]
async fn probe_timeout_cleans_descendants_after_leader_exits_with_stdout_open() {
    let mut fixture = ProbeFixture::new(
        r#"#!/bin/sh
printf '%s\n' "$$" > "$0.parent"
/bin/sleep 60 &
child=$!
printf '%s %s\n' "$$" "$child" > "$0.ready"
printf '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","accountUuid":"fixture-account"}'
"#,
    );
    fixture.start();
    let (parent, child) = fixture.ready().await;
    tokio::time::timeout(Duration::from_secs(3), async {
        while running(parent) {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("fake probe leader did not exit");
    assert!(running(child));
    assert!(!fixture.task.as_ref().unwrap().is_finished());

    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(10)).await;
    tokio::time::resume();
    let login = tokio::time::timeout(Duration::from_secs(3), fixture.task.as_mut().unwrap())
        .await
        .expect("descendant-held stdout prevented probe timeout")
        .unwrap();
    assert!(login.is_none());
    fixture.assert_terminated(parent, child).await;
}

#[tokio::test]
async fn successful_probe_preserves_login() {
    let mut fixture = ProbeFixture::new(
        r#"#!/bin/sh
printf '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","accountUuid":"fixture-account"}'
"#,
    );
    fixture.start();
    let login = tokio::time::timeout(Duration::from_secs(3), fixture.task.as_mut().unwrap())
        .await
        .expect("successful probe did not complete")
        .unwrap()
        .expect("valid native login was rejected");
    assert_eq!(
        login.subject,
        credentials::quota::subject_tag("claude-cli", "fixture-account")
    );
    assert!(!login
        .env
        .contains_key(&OsString::from("CLAUDE_CODE_OAUTH_TOKEN")));
    fixture.cleanup = false;
}
