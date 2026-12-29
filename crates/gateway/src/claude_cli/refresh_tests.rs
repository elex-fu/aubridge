use super::*;
use std::{future::Future, pin::Pin, sync::atomic::AtomicUsize, task::Poll};
use tokio::sync::oneshot;

fn login(subject: &str) -> Option<auth::Login> {
    Some(auth::Login {
        subject: subject.into(),
        env: BTreeMap::new(),
    })
}

async fn poll_once<F: Future>(mut future: Pin<&mut F>) -> Poll<F::Output> {
    std::future::poll_fn(|cx| Poll::Ready(future.as_mut().poll(cx))).await
}

#[tokio::test]
async fn overlapping_refreshes_share_completion_but_later_refresh_probes_again() {
    let channel = Channel::default();
    let probes = AtomicUsize::new(0);
    let (release, blocked) = oneshot::channel();
    let first = channel.refresh_with(|| true, async {
        probes.fetch_add(1, Ordering::SeqCst);
        blocked.await.unwrap();
        login("first")
    });
    tokio::pin!(first);
    assert!(poll_once(first.as_mut()).await.is_pending());
    let second = channel.refresh_with(|| true, async {
        probes.fetch_add(1, Ordering::SeqCst);
        login("second")
    });
    tokio::pin!(second);
    assert!(poll_once(second.as_mut()).await.is_pending());
    release.send(()).unwrap();
    first.await.unwrap();
    second.await.unwrap();
    assert_eq!(probes.load(Ordering::SeqCst), 1);
    assert_eq!(channel.binding().unwrap().0, "first");

    channel
        .refresh_with(|| true, async {
            probes.fetch_add(1, Ordering::SeqCst);
            login("later")
        })
        .await
        .unwrap();
    assert_eq!(probes.load(Ordering::SeqCst), 2);
    assert_eq!(channel.binding().unwrap().0, "later");
}

#[tokio::test]
async fn pause_cancels_probe_and_waiter_before_resume_refreshes() {
    struct Dropped<'a>(&'a AtomicUsize);
    impl Drop for Dropped<'_> {
        fn drop(&mut self) {
            self.0.fetch_add(1, Ordering::SeqCst);
        }
    }

    let channel = Channel::default();
    let probes = AtomicUsize::new(0);
    let dropped = AtomicUsize::new(0);
    let (_release, blocked) = oneshot::channel::<()>();
    let first = channel.refresh_with(|| true, async {
        probes.fetch_add(1, Ordering::SeqCst);
        let _dropped = Dropped(&dropped);
        blocked.await.unwrap();
        login("stale")
    });
    tokio::pin!(first);
    assert!(poll_once(first.as_mut()).await.is_pending());
    let waiting = channel.refresh_with(|| true, async {
        probes.fetch_add(1, Ordering::SeqCst);
        login("stale-waiter")
    });
    tokio::pin!(waiting);
    assert!(poll_once(waiting.as_mut()).await.is_pending());

    channel.cancel_all();
    assert_eq!(
        poll_once(waiting.as_mut()).await,
        Poll::Ready(Err("claude-login-changed"))
    );
    assert_eq!(
        poll_once(first.as_mut()).await,
        Poll::Ready(Err("claude-login-changed"))
    );
    assert_eq!(dropped.load(Ordering::SeqCst), 1);
    assert_eq!(probes.load(Ordering::SeqCst), 1);
    assert!(!channel.ready());

    channel
        .refresh_with(|| true, async { login("resumed") })
        .await
        .unwrap();
    assert_eq!(channel.binding().unwrap().0, "resumed");
}

#[tokio::test]
async fn completed_old_probe_cannot_write_after_lifecycle_changes() {
    let channel = Channel::default();
    let (release, blocked) = oneshot::channel();
    let stale = channel.refresh_with(|| true, async {
        blocked.await.unwrap();
        channel.cancel_all();
        login("stale")
    });
    tokio::pin!(stale);
    assert!(poll_once(stale.as_mut()).await.is_pending());
    release.send(()).unwrap();
    assert_eq!(stale.await, Err("claude-login-changed"));
    assert!(!channel.ready());

    channel
        .refresh_with(|| true, async { login("resumed") })
        .await
        .unwrap();
    assert_eq!(channel.binding().unwrap().0, "resumed");
}

#[tokio::test(start_paused = true)]
async fn lock_wait_is_included_in_refresh_timeout() {
    let channel = Channel::default();
    let lock = channel.probe.lock().await;
    let probes = AtomicUsize::new(0);
    let refresh = channel.refresh_with(|| true, async {
        probes.fetch_add(1, Ordering::SeqCst);
        std::future::pending().await
    });
    tokio::pin!(refresh);
    assert!(poll_once(refresh.as_mut()).await.is_pending());
    tokio::time::advance(std::time::Duration::from_secs(9)).await;
    drop(lock);
    assert!(poll_once(refresh.as_mut()).await.is_pending());
    assert_eq!(probes.load(Ordering::SeqCst), 1);
    tokio::time::advance(std::time::Duration::from_secs(1)).await;
    assert_eq!(
        poll_once(refresh.as_mut()).await,
        Poll::Ready(Err("claude-auth-timeout"))
    );
}

#[tokio::test]
async fn overlapping_failed_refreshes_share_the_failed_result() {
    let channel = Channel::default();
    *channel.login.lock().unwrap() = login("existing");
    let (release, blocked) = oneshot::channel();
    let first = channel.refresh_with(|| true, async {
        blocked.await.unwrap();
        None
    });
    tokio::pin!(first);
    assert!(poll_once(first.as_mut()).await.is_pending());
    let second = channel.refresh_with(|| true, async {
        panic!("overlapping caller must reuse the failed completed probe")
    });
    tokio::pin!(second);
    assert!(poll_once(second.as_mut()).await.is_pending());
    release.send(()).unwrap();
    assert_eq!(first.await, Err("missing-credential"));
    assert_eq!(second.await, Err("missing-credential"));
    assert!(!channel.ready());
}

#[tokio::test(start_paused = true)]
async fn queued_refresh_timeout_stops_dispatch_without_clearing_shared_login() {
    let root = std::env::temp_dir().join(format!(
        "aubridge-cli-refresh-dispatch-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&root).unwrap();
    let config = root.join("config.json");
    std::fs::write(&config, r#"{"claude_cli_enabled":true}"#).unwrap();
    let manifest = registry::claude_cli();
    let mut state = crate::state::GatewayState::from_manifests(
        BTreeMap::from([(ID.to_owned(), manifest.clone())]),
        "test",
    )
    .with_settings(config, root.join("stash"));
    state.claude_cli.program = Some(root.join("must-not-run"));
    *state.claude_cli.login.lock().unwrap() = login("existing");
    let (_, old_epoch) = state.claude_cli.binding().unwrap();
    let lock = state.claude_cli.probe.lock().await;
    // If dispatch incorrectly continues, it deterministically fails here before spawning a CLI.
    let slot = state.subscription_slot(ID, manifest.kind).unwrap();
    let available = slot.available_permits() as u32;
    let _occupied = slot.acquire_many_owned(available).await.unwrap();

    let check = crate::upstream::check_provider(&state, ID, None);
    tokio::pin!(check);
    assert!(poll_once(check.as_mut()).await.is_pending());
    tokio::time::advance(std::time::Duration::from_secs(10)).await;
    let result = serde_json::to_value(check.await.unwrap()).unwrap();
    assert_eq!(result["status"], "claude-auth-timeout");
    assert_eq!(state.claude_cli.binding().unwrap().0, "existing");
    assert!(Arc::ptr_eq(
        &old_epoch,
        &state.claude_cli.binding().unwrap().1
    ));
    drop(lock);
    std::fs::remove_dir_all(root).unwrap();
}
