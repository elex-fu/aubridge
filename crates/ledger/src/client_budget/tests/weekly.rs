use super::*;

const DAY: u64 = 86_400;

#[test]
fn weekly_uses_existing_daily_buckets_and_resets_on_monday() {
    let mut db = Ledger::open_personal(":memory:").unwrap();
    setup(&mut db);
    // Sun Jan 4 and Mon Jan 5, 1970. These calls predate the weekly policy.
    for (id, at) in [("sunday", 4 * DAY - 1), ("monday", 4 * DAY)] {
        assert_eq!(db.begin_client_request("a", id, at).unwrap(), None);
        db.settle_client_budget(id, true, false, &[usage(3)])
            .unwrap();
    }
    let limits = Policy {
        weekly_calls: Some(2),
        weekly_tokens: Some(3),
        ..Default::default()
    };
    let r = db.set_client_budget("a", 0, &limits, 5 * DAY).unwrap();
    assert_eq!((r.day.calls, r.week.calls, r.month.calls), (0, 1, 2));
    assert_eq!(
        (r.week.tokens, r.week.remaining_calls, r.week.reset_at),
        (5, Some(1), 11 * DAY)
    );
    assert!(r.block.is_none()); // Token reminder only.
    assert_eq!(
        serde_json::to_value(&db.client_budgets(5 * DAY).unwrap()["a"]).unwrap(),
        serde_json::to_value(&r).unwrap()
    );

    let hard = Policy {
        stop_at_tokens: true,
        ..limits
    };
    db.set_client_budget("a", r.revision, &hard, 5 * DAY)
        .unwrap();
    assert_eq!(
        db.begin_client_request("a", "refused", 11 * DAY - 1)
            .unwrap(),
        Some(Block {
            code: "client-token-limit",
            retry_at: 11 * DAY
        })
    );
    let fresh = db.client_budget("a", 11 * DAY).unwrap();
    assert_eq!(
        (fresh.week.calls, fresh.week.tokens, fresh.week.reset_at),
        (0, 0, 18 * DAY)
    );
    assert_eq!(fresh.month.calls, 2);
    assert!(db
        .begin_client_request("a", "new-week", 11 * DAY)
        .unwrap()
        .is_none());
}

#[test]
fn concurrent_weekly_reservations_and_unknown_tokens_survive_restart() {
    let path =
        std::env::temp_dir().join(format!("aub-weekly-reopen-{}.sqlite", std::process::id()));
    let mut first = Ledger::open_personal(&path).unwrap();
    setup(&mut first);
    let policy = Policy {
        weekly_calls: Some(1),
        weekly_tokens: Some(100),
        stop_at_tokens: true,
        ..Default::default()
    };
    first.set_client_budget("a", 0, &policy, DAY).unwrap();
    let mut second = Ledger::open_personal(&path).unwrap();
    let barrier = std::sync::Barrier::new(2);
    let admit = |db: &mut Ledger, id: &'static str| {
        barrier.wait();
        (id, db.begin_client_request("a", id, DAY).unwrap())
    };
    let results = std::thread::scope(|scope| {
        let one = scope.spawn(|| admit(&mut first, "one"));
        let two = admit(&mut second, "two");
        [one.join().unwrap(), two]
    });
    let admitted = results.iter().find(|(_, block)| block.is_none()).unwrap().0;
    assert_eq!(
        results.iter().filter(|(_, block)| block.is_none()).count(),
        1
    );
    assert!(results
        .iter()
        .any(|(_, block)| block.is_some_and(|b| b.code == "client-usage-pending")));
    drop((first, second));
    let mut db = Ledger::open_personal(&path).unwrap();
    let next_day = db.client_budget("a", 2 * DAY).unwrap();
    assert_eq!(
        (
            next_day.day.pending,
            next_day.week.pending,
            next_day.week.remaining_calls
        ),
        (0, 1, Some(0))
    );
    assert_eq!(next_day.block.unwrap().code, "client-usage-pending");
    db.settle_client_budget(admitted, true, true, &[]).unwrap();
    assert_eq!(
        db.begin_client_request("a", "limited", 2 * DAY).unwrap(),
        Some(Block {
            code: "client-call-limit",
            retry_at: 4 * DAY
        })
    );
    db.set_client_budget(
        "a",
        1,
        &Policy {
            weekly_calls: Some(2),
            ..policy
        },
        2 * DAY,
    )
    .unwrap();
    db.clear_request_history(&[]).unwrap();
    assert_eq!(db.client_budget("a", 2 * DAY).unwrap().week.incomplete, 1);
    assert_eq!(
        db.begin_client_request("a", "incomplete", 2 * DAY).unwrap(),
        Some(Block {
            code: "client-usage-unknown",
            retry_at: 4 * DAY
        })
    );
    assert!(db
        .begin_client_request("b", "independent", 2 * DAY)
        .unwrap()
        .is_none());
    assert!(db
        .begin_client_request("a", "monday", 4 * DAY)
        .unwrap()
        .is_none());
    // Token hard-stop reserves one in-flight reply even with two weekly calls available.
    assert_eq!(
        db.begin_client_request("a", "concurrent", 4 * DAY)
            .unwrap()
            .unwrap()
            .code,
        "client-usage-pending"
    );
    drop(db);
    std::fs::remove_file(path).unwrap();
}

#[test]
fn retry_time_uses_the_latest_reset_across_day_week_and_month() {
    let mut db = Ledger::open_personal(":memory:").unwrap();
    setup(&mut db);
    let p = Policy {
        daily_calls: Some(1),
        weekly_calls: Some(1),
        monthly_tokens: Some(2),
        stop_at_tokens: true,
        ..Default::default()
    };
    // In mid-January the month expires last, but Jan 31, 1970 is a Saturday.
    for (id, at, retry, code) in [
        ("a", 10 * DAY, 31 * DAY, "client-token-limit"),
        ("b", 30 * DAY, 32 * DAY, "client-call-limit"),
    ] {
        db.set_client_budget(id, 0, &p, at).unwrap();
        assert!(db.begin_client_request(id, id, at).unwrap().is_none());
        db.settle_client_budget(id, true, false, &[usage(0)])
            .unwrap();
        assert_eq!(
            db.client_budget(id, at).unwrap().block,
            Some(Block {
                code,
                retry_at: retry
            })
        );
        assert!(db
            .begin_client_request(id, "still-limited", retry - 1)
            .unwrap()
            .is_some());
        assert!(db
            .begin_client_request(id, &format!("retry-{id}"), retry)
            .unwrap()
            .is_none());
    }
}

#[test]
fn weekly_quick_edits_check_the_snapshot_and_keep_rules_an_older_editor_omits() {
    let mut db = Ledger::open_personal(":memory:").unwrap();
    setup(&mut db);
    let at = 5 * DAY;
    let policy = Policy {
        weekly_calls: Some(0),
        weekly_tokens: Some(40),
        ..Default::default()
    };
    let r = db.set_client_budget("a", 0, &policy, at).unwrap();
    let edit = Policy {
        weekly_calls: Some(1),
        ..policy.clone()
    };
    let mut snap = CallLimitSnapshot {
        day_reset_at: r.day.reset_at,
        day_calls: 0,
        month_reset_at: r.month.reset_at,
        month_calls: 0,
        week_reset_at: None,
        week_calls: None,
    };
    let save = |db: &mut Ledger, snap: &CallLimitSnapshot| {
        db.set_client_budget_if_current(
            "a",
            r.revision,
            &edit,
            BudgetEditGuard {
                snapshot: Some(snap),
                ..Default::default()
            },
            || at,
        )
    };
    assert!(matches!(
        save(&mut db, &snap),
        Err(ClientConnectionError::Conflict)
    ));
    snap.week_reset_at = Some(r.week.reset_at - 7 * DAY);
    snap.week_calls = Some(0);
    assert!(matches!(
        save(&mut db, &snap),
        Err(ClientConnectionError::Conflict)
    ));
    snap.week_reset_at = Some(r.week.reset_at);
    snap.week_calls = Some(1);
    assert!(matches!(
        save(&mut db, &snap),
        Err(ClientConnectionError::Conflict)
    ));
    snap.week_calls = Some(0);
    assert_eq!(save(&mut db, &snap).unwrap().week.remaining_calls, Some(1));
    for (calls, tokens) in [(true, false), (false, true)] {
        let guard = BudgetEditGuard {
            preserve_weekly_calls: calls,
            preserve_weekly_tokens: tokens,
            ..Default::default()
        };
        assert!(matches!(
            db.set_client_budget_if_current("a", r.revision + 1, &Policy::default(), guard, || at),
            Err(ClientConnectionError::Conflict)
        ));
    }
    assert_eq!(db.client_budget("a", at).unwrap().policy, edit);
}
