import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {setTimeout as delay} from "node:timers/promises";

export async function verifyWeekBudgetActions({start, record, shot}) {
  const src = await start("week-budget-source");
  const dst = await start("week-budget-target");
  await src.authorize();
  const page = src.page;
  const btn = (scope, name) => scope.getByRole("button", {name, exact:true});
  const create = (id, name) => src.admin("client-connections", {id, name});
  const weekly = await create("week-chat", "每周聊天");
  const tokens = await create("week-tokens", "每周阅读");
  const unknown = await create("week-pending", "每周长回复");
  const budgetPath = grant => "client-connections/" + grant.connection.id + "/budget";
  const budget = grant => src.admin(budgetPath(grant));
  const setLimits = async (grant, limits) => {
    const report = await budget(grant);
    return src.admin(budgetPath(grant), {
      expected_revision:report.revision,
      policy:{weekly_calls:null,weekly_tokens:null,...report.policy,...limits},
    });
  };
  const send = (h, grant) => h.req("/v1/chat/completions", grant.secret, {
    model:"sonnet", messages:[{role:"user",content:"Reply HELLO."}], max_tokens:32,
  });
  const reply = async (h, grant) => {
    const r = await send(h,grant);
    assert.equal(r.status, 200);
    assert.equal((await r.json()).choices[0].message.content, "HELLO");
  };
  const denied = async (h, grant, code) => {
    const before = h.count();
    const r = await send(h,grant);
    assert.equal(r.status, 429);
    assert.ok((await r.text()).includes(code), "Expected " + code);
    assert.equal(h.count(), before, "Blocked sends must not reach the provider");
    return r;
  };
  const card = grant => page.locator(".client-registry li").filter({has:page.getByText(grant.connection.name,{exact:true})});
  const dialog = page.getByRole("dialog");
  const section = dialog.getByRole("region",{name:"此应用的用量保护",exact:true});
  const close = async () => { await btn(dialog,"关闭").click(); await dialog.waitFor({state:"hidden"}); };

  await src.open();
  await card(weekly).getByRole("button",{name:/^查看连接/}).click();
  await btn(dialog,"用量保护").click();
  await btn(section,"设置用量保护").click();
  for (const [label, value] of [
    ["每日请求次数上限",8], ["每周请求次数上限",1], ["每月请求次数上限",12],
    ["每日 token 提醒值",700], ["每周 token 提醒值",500], ["每月 token 提醒值",900],
  ]) await section.getByLabel(label,{exact:true}).fill(String(value));
  await btn(section,"保存用量保护").click();
  await section.getByText(/已保存，只影响这个应用/).waitFor();
  await close();
  const configured = await budget(weekly);
  assert.equal(configured.policy.weekly_calls,1);
  assert.equal(configured.policy.weekly_tokens,500);
  const reset = new Date(configured.week.reset_at * 1000);
  assert.equal(reset.getUTCDay(),1);
  assert.equal(reset.toISOString().slice(11),"00:00:00.000Z");
  const secondsToReset = configured.week.reset_at - Math.floor(Date.now()/1000);
  assert.ok(secondsToReset > 0 && secondsToReset <= 7 * 86400);
  await reply(src, weekly);
  const block = await denied(src, weekly, "client-call-limit");
  const rid = block.headers.get("x-aubridge-request-id");
  assert.ok(rid);
  const retry = Number(block.headers.get("retry-after"));
  assert.ok(retry > 0 && Math.abs(configured.week.reset_at - Date.now()/1000 - retry) < 5);
  const used = await budget(weekly);
  assert.equal(used.block.retry_at, configured.week.reset_at);
  assert.equal(used.week.calls,1);
  assert.equal(used.week.remaining_calls,0);
  assert.equal(used.day.remaining_calls,7);
  assert.equal(used.month.remaining_calls,11);
  await btn(page,"刷新连接状态").click();
  await btn(card(weekly),"处理用量提醒").waitFor();
  await page.getByText("按错误信息找回执",{exact:true}).click();
  await page.getByLabel("错误信息或请求编号").fill(rid);
  await btn(page,"查找对应回执").click();
  await btn(page,"打开这条应用回执").click();
  const repair = dialog.getByRole("region",{name:"本次限额处理"});
  await repair.getByText(/周限额周期还可用 0 次/).waitFor();
  await btn(repair,"按当前用量再留 1 次").click();
  await repair.getByText("每周请求次数上限 1 → 2",{exact:true}).waitFor();
  await shot(page,"weekly-429-adjustment");
  await btn(repair,"保存用量保护").click();
  await repair.getByText(/已保存，只影响这个应用/).waitFor();
  await close();
  assert.deepEqual((await budget(weekly)).policy, {...configured.policy,weekly_calls:2});
  await reply(src, weekly);
  await denied(src, weekly, "client-call-limit");
  assert.equal(src.count(),2);
  record("weekly_calls", {
    original_key_sequence:[200,429,200,429], charged_calls:2, upstream_dispatches:2,
    reset_at_utc:reset.toISOString(), weekly_retry_after_matched:true,
    exact_429_receipt_used:true, day_and_month_limits_preserved:true,
  });

  // The fixture reports the same usage on each completed response.
  const perReply = used.week.tokens;
  assert.ok(perReply > 4);
  await setLimits(tokens,{weekly_tokens:Math.floor(perReply/0.85),stop_at_tokens:false});
  await reply(src,tokens);
  await btn(page,"刷新连接状态").click();
  await card(tokens).getByText(/周限额周期 token.*80%/).waitFor();
  await reply(src,tokens);
  await reply(src,tokens);
  const hard = await setLimits(tokens,{stop_at_tokens:true});
  assert.equal(hard.week.calls,3);
  assert.equal(hard.week.tokens,perReply*3);
  assert.equal(hard.block.retry_at,hard.week.reset_at);
  await denied(src,tokens,"client-token-limit");
  await btn(page,"刷新连接状态").click();
  await btn(card(tokens),"处理用量提醒").click();
  await btn(section,"设置用量保护").waitFor();
  assert.equal(await btn(section,"按当前用量再留 1 次").count(),0);
  await shot(page,"weekly-token-limit");
  await btn(section,"设置用量保护").click();
  await section.getByLabel("每周 token 提醒值",{exact:true}).fill("0");
  await btn(section,"保存用量保护").click();
  await section.getByText(/已保存，只影响这个应用/).waitFor();
  await btn(section,"刷新用量").click();
  await section.getByText(/周期重置后仍会暂停/).waitFor();
  const zero = await budget(tokens);
  assert.equal(zero.policy.weekly_tokens,0);
  assert.equal(zero.block.code,"client-token-limit");
  await denied(src,tokens,"client-token-limit");
  await shot(page,"weekly-zero-token-limit");
  await close();

  // A hard weekly token ceiling serializes dispatch until the previous result settles.
  await setLimits(unknown,{weekly_tokens:500,stop_at_tokens:true});
  const held = path.join(src.home,"test-hold"), noUsage = path.join(src.home,"test-no-usage");
  fs.writeFileSync(held,""); fs.writeFileSync(noUsage,"");
  const before = src.count();
  const pending = send(src,unknown);
  try {
    for (let n=0; n<100 && src.count()===before; n++) await delay(25);
    assert.equal(src.count(),before+1);
    const report = await budget(unknown);
    assert.equal(report.week.pending,1);
    await denied(src,unknown,"client-usage-pending");
  } finally { fs.unlinkSync(held); }
  try { assert.equal((await pending).status,200); }
  finally { fs.unlinkSync(noUsage); }
  const incomplete = await budget(unknown);
  assert.equal(incomplete.week.incomplete,1);
  assert.equal(incomplete.block.retry_at,incomplete.week.reset_at);
  await denied(src,unknown,"client-usage-unknown");
  assert.equal(src.count()-before,1);
  record("weekly_tokens", {
    eighty_percent_warning:true, advisory_allows_three_replies:true, hard_stop:429,
    zero_threshold_stays_blocked_after_reset_message:true,
    held_second_send:"client-usage-pending", incomplete_next_send:"client-usage-unknown",
    pending_unknown_case_upstream_dispatches:1, independent_from_other_app_limits:true,
  });

  const archive = path.join(src.home,"Downloads","weekly-settings.json");
  await src.admin("work-config/export",{path:archive,selected_app_ids:[weekly.connection.id]});
  const archived = JSON.parse(fs.readFileSync(archive,"utf8"));
  assert.equal(archived.version,4);
  const saved = archived.payload.manual_apps;
  assert.equal(saved.length,1);
  assert.deepEqual(saved[0].policy, {...configured.policy,weekly_calls:2});
  await dst.open();
  await btn(dst.page,"设置").click();
  await dst.page.locator("#settings-category-backup").click();
  await btn(dst.page,"从归档恢复").click();
  await dst.page.getByLabel("要恢复的归档绝对路径").fill(archive);
  await btn(dst.page,"预览归档").click();
  const preview = dst.page.getByRole("dialog",{name:"预览工作配置恢复"});
  const apps = preview.getByRole("region",{name:"手工应用重连预览"});
  await apps.getByText(/每周 2 次请求/).waitFor();
  await apps.getByText(/每周 500 个 token/).waitFor();
  await shot(dst.page,"weekly-restore-preview");
  await btn(preview,"确认并暂存").click();
  await btn(dst.page,"继续确认恢复来源").click();
  await btn(dst.page,"一次应用已确认的工作配置").click();
  await dst.page.getByRole("region",{name:"待重连的手工应用"}).getByText(weekly.connection.id,{exact:true}).waitFor();
  const restored = await dst.admin("work-config");
  const reissued = await dst.admin("work-config/reconnect-app",{
    app_id:weekly.connection.id,target_revision:restored.target_revision,confirm_fresh_usage:true,
  });
  const restoredBudget = await dst.admin(budgetPath(reissued));
  assert.deepEqual(restoredBudget.policy, saved[0].policy);
  assert.equal(restoredBudget.week.calls,0);
  await dst.authorize();
  await reply(dst,reissued); await reply(dst,reissued);
  await denied(dst,reissued,"client-call-limit");
  assert.equal(dst.count(),2);
  assert.equal((await budget(weekly)).week.calls,2);
  record("weekly_restore",{
    archive_version:archived.version, weekly_calls:2, weekly_tokens:500, old_daily_monthly_limits_preserved:true,
    preview_showed_weekly_limits:true, explicit_reissue_reset_counters:true,
    restored_key_sequence:[200,200,429], original_weekly_usage_unchanged:true,
  });
  const protectedPolicy = await budget(weekly);
  const legacy = {...protectedPolicy.policy,daily_calls:9};
  delete legacy.weekly_calls;
  delete legacy.weekly_tokens;
  const legacyWrite = await src.req("/admin/"+budgetPath(weekly),src.session.admin_token,{
    expected_revision:protectedPolicy.revision,policy:legacy,
  });
  assert.equal(legacyWrite.status,409);
  assert.deepEqual((await budget(weekly)).policy,protectedPolicy.policy);
  await card(weekly).getByRole("button",{name:/^查看连接/}).click();
  await btn(dialog,"用量保护").click();
  await btn(section,"设置用量保护").click();
  await section.getByLabel("每周请求次数上限",{exact:true}).fill("");
  await section.getByLabel("每周 token 提醒值",{exact:true}).fill("");
  await btn(section,"保存用量保护").click();
  await section.getByText(/已保存，只影响这个应用/).waitFor();
  await close();
  const cleared = await budget(weekly);
  assert.equal(cleared.policy.weekly_calls ?? null,null);
  assert.equal(cleared.policy.weekly_tokens ?? null,null);
  assert.equal(cleared.policy.daily_calls,8);
  assert.equal(cleared.block,null);
  await reply(src,weekly);
  record("weekly_legacy_edit",{
    old_form_update:legacyWrite.status, retained_weekly_protection:true,
    explicit_clear_allowed:true, preserved_day_month_policy:true, original_key_after_clear:200,
  });
}
