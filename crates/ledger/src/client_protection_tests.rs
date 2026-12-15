use super::*;

fn copy_request(hash: &str) -> CopyClientProtection<'_> {
    CopyClientProtection {
        source_id: "source",
        source_revision: 1,
        source_budget_revision: 0,
        target_id: "copy",
        target_name: "New application",
        target_hash: hash,
    }
}

#[test]
fn copy_preserves_the_reviewed_rules_and_absolute_deadline_with_independent_usage() {
    let mut db = Ledger::open_personal(":memory:").unwrap();
    let policy = Policy {
        daily_tokens: Some(300),
        weekly_tokens: Some(1500),
        monthly_tokens: Some(4500),
        daily_calls: Some(3),
        weekly_calls: Some(15),
        monthly_calls: Some(45),
        monthly_usd_alert: Some(0.25),
        stop_at_tokens: true,
    };
    let source = ManualApp {
        id: "source".into(),
        name: "Old application".into(),
        disabled: false,
        paused: false,
        archived: true,
        free_only: true,
        expires_at: Some(100),
        allowed_models: Some(vec!["model-a".into(), "model-b".into()]),
        policy: policy.clone(),
    };
    let old = "a".repeat(64);
    let fresh = "b".repeat(64);
    db.create_protected_client(&source, &old, 1).unwrap();
    db.begin_client_request("source", "sent", 2).unwrap();
    db.settle_client_budget("sent", true, false, &[]).unwrap();
    db.record_requests(&[crate::CompletedRequest {
        decision: crate::DecisionRecord {
            client_id: Some("source".into()),
            request_id: Some("sent".into()),
            ts: 2,
            outcome: "ok".into(),
            attempts: "[]".into(),
            ..Default::default()
        },
        usage: vec![],
    }])
    .unwrap();
    let copy = db
        .copy_client_protection(
            CopyClientProtection {
                source_budget_revision: 1,
                ..copy_request(&fresh)
            },
            Some(99),
        )
        .unwrap();
    assert_eq!(
        (copy.id.as_str(), copy.name.as_str()),
        ("copy", "New application")
    );
    assert!(copy.free_only && !copy.archived && copy.active_at(99) && !copy.active_at(100));
    assert_eq!(copy.expires_at, source.expires_at);
    assert_eq!(copy.allowed_models, source.allowed_models);
    assert_eq!(
        (copy.revision, copy.created_at, copy.rotated_at),
        (1, 99, None)
    );
    let before = db.client_budget("source", 99).unwrap();
    let after = db.client_budget("copy", 99).unwrap();
    assert_eq!((before.day.calls, after.day.calls), (1, 0));
    assert_eq!(before.policy, policy);
    assert_eq!(after.policy, policy);
    let receipts = db.latest_client_receipts().unwrap();
    assert_eq!(receipts.len(), 1);
    assert_eq!(receipts["source"].request_id, "sent");
    let rows = db.client_records().unwrap();
    assert_eq!(rows[0].secret_hash.as_ref(), Some(&old));
    assert_eq!(rows[1].secret_hash.as_ref(), Some(&fresh));
    db.set_client_budget("copy", after.revision, &Policy::default(), 99)
        .unwrap();
    assert_eq!(db.client_budget("source", 99).unwrap().policy, policy);
}

#[test]
fn copy_refuses_changed_rules_inactive_connections_duplicate_hashes_and_partial_writes() {
    let mut db = Ledger::open_personal(":memory:").unwrap();
    let hash = "a".repeat(64);
    let fresh = "b".repeat(64);
    db.create_client_with_expiry("source", "Chat", &hash, 1, Some(40), None)
        .unwrap();
    assert!(matches!(
        db.copy_client_protection(copy_request(&hash), Some(2)),
        Err(ClientConnectionError::Conflict)
    ));
    assert!(matches!(
        db.copy_client_protection(copy_request(&fresh), Some(40)),
        Err(ClientConnectionError::Conflict)
    ));
    assert!(matches!(
        db.rotate_client_reviewed("source", 1, &fresh, Some(40), Some(0)),
        Err(ClientConnectionError::Conflict)
    ));
    let paused = db.set_client_paused("source", 1, true, 2).unwrap();
    assert!(matches!(
        db.copy_client_protection(
            CopyClientProtection {
                source_revision: paused.revision,
                ..copy_request(&fresh)
            },
            Some(3)
        ),
        Err(ClientConnectionError::Conflict)
    ));
    let source = db
        .set_client_paused("source", paused.revision, false, 4)
        .unwrap();
    let policy = Policy {
        daily_calls: Some(1),
        ..Policy::default()
    };
    let budget = db.set_client_budget("source", 0, &policy, 4).unwrap();
    assert!(matches!(
        db.copy_client_protection(
            CopyClientProtection {
                source_budget_revision: budget.revision,
                ..copy_request(&fresh)
            },
            Some(5)
        ),
        Err(ClientConnectionError::Conflict)
    ));
    assert!(matches!(
        db.copy_client_protection(
            CopyClientProtection {
                source_revision: source.revision,
                ..copy_request(&fresh)
            },
            Some(5)
        ),
        Err(ClientConnectionError::Conflict)
    ));
    db.conn.execute_batch("CREATE TRIGGER reject_new_budget BEFORE INSERT ON client_budget_config WHEN NEW.client='copy'
        BEGIN SELECT RAISE(ABORT,'simulated storage failure'); END").unwrap();
    let request = || CopyClientProtection {
        source_revision: source.revision,
        source_budget_revision: budget.revision,
        ..copy_request(&fresh)
    };
    assert!(matches!(
        db.copy_client_protection(request(), Some(5)),
        Err(ClientConnectionError::Storage(_))
    ));
    let disabled = db
        .mutate_client("source", source.revision, None, 5)
        .unwrap();
    assert!(matches!(
        db.copy_client_protection(
            CopyClientProtection {
                source_revision: disabled.revision,
                ..request()
            },
            Some(6)
        ),
        Err(ClientConnectionError::Conflict)
    ));
    assert_eq!(db.client_records().unwrap().len(), 1);
}

#[test]
fn reviewed_rotation_checks_the_budget_before_replacing_the_verifier() {
    let mut db = Ledger::open_personal(":memory:").unwrap();
    let old = "a".repeat(64);
    let fresh = "b".repeat(64);
    let source = db.create_client("source", "Chat", &old, 1).unwrap();
    let budget = db
        .set_client_budget(
            "source",
            0,
            &Policy {
                weekly_calls: Some(3),
                ..Default::default()
            },
            2,
        )
        .unwrap();
    assert!(matches!(
        db.rotate_client_reviewed("source", source.revision, &fresh, Some(3), Some(0)),
        Err(ClientConnectionError::Conflict)
    ));
    let existing = db.client_records().unwrap().pop().unwrap();
    assert_eq!(existing.connection, source);
    assert_eq!(existing.secret_hash, Some(old));
    let rotated = db
        .rotate_client_reviewed(
            "source",
            source.revision,
            &fresh,
            Some(3),
            Some(budget.revision),
        )
        .unwrap();
    assert_eq!((rotated.revision, rotated.rotated_at), (2, Some(3)));
    assert_eq!(
        db.client_records().unwrap()[0].secret_hash.as_ref(),
        Some(&fresh)
    );
    assert_eq!(db.client_budget("source", 3).unwrap().policy, budget.policy);
    db.create_client("other", "Other", &"c".repeat(64), 3)
        .unwrap();
    db.rotate_client_reviewed("other", 1, &"d".repeat(64), Some(4), Some(0))
        .unwrap();
    db.rotate_client_reviewed("other", 2, &"e".repeat(64), Some(5), None)
        .unwrap();
}

#[test]
fn copy_and_rotation_recheck_real_time_after_waiting_for_an_external_writer() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::{Duration, Instant};

    static WAITERS: AtomicUsize = AtomicUsize::new(0);
    fn wait_for_writer(attempt: i32) -> bool {
        if attempt == 0 {
            WAITERS.fetch_add(1, Ordering::SeqCst);
        }
        std::thread::sleep(Duration::from_millis(10));
        attempt < 1500
    }
    super::tests::with_database(|path| {
        let mut owner = Ledger::open_personal(path).unwrap();
        let mut copier = Ledger::open_personal(path).unwrap();
        let mut rotator = Ledger::open_personal(path).unwrap();
        let original = "a".repeat(64);
        owner.create_client("source", "Chat", &original, 1).unwrap();
        copier.conn.busy_handler(Some(wait_for_writer)).unwrap();
        rotator.conn.busy_handler(Some(wait_for_writer)).unwrap();
        let tx = owner
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .unwrap();
        std::thread::scope(|scope| {
            let copy = scope
                .spawn(move || copier.copy_client_protection(copy_request(&"b".repeat(64)), None));
            let rotate = scope.spawn(move || {
                rotator.rotate_client_reviewed("source", 1, &"c".repeat(64), None, Some(0))
            });
            let timeout = Instant::now() + Duration::from_secs(8);
            while WAITERS.load(Ordering::SeqCst) < 2 && Instant::now() < timeout {
                std::thread::sleep(Duration::from_millis(5));
            }
            assert_eq!(WAITERS.load(Ordering::SeqCst), 2);
            // Both operations have entered SQLite's busy handler before this deadline exists.
            let deadline = transaction_time(&tx, None).unwrap() + 1;
            tx.execute(
                "UPDATE client_connections SET expires_at=?1 WHERE id='source'",
                [deadline],
            )
            .unwrap();
            while transaction_time(&tx, None).unwrap() < deadline {
                std::thread::sleep(Duration::from_millis(10));
            }
            tx.commit().unwrap();
            assert!(matches!(
                copy.join().unwrap(),
                Err(ClientConnectionError::Conflict)
            ));
            assert!(matches!(
                rotate.join().unwrap(),
                Err(ClientConnectionError::Conflict)
            ));
        });
        let records = owner.client_records().unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].connection.revision, 1);
        assert_eq!(records[0].secret_hash.as_ref(), Some(&original));
    });
}
