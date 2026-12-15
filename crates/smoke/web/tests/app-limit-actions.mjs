import assert from "node:assert/strict";
import {setTimeout as delay} from "node:timers/promises";

export async function verifyAppLimitActions({start, record, shot}) {
  const host = await start("app-limit-actions");
  await host.authorize();
  const p = host.page;
  const button = (root, name) => root.getByRole("button", {name, exact:true});
  const create = async (id, name) => host.admin("client-connections", {id, name});
  const base = grant => "client-connections/" + grant.connection.id;
  const budget = grant => host.admin(base(grant) + "/budget");
  const setLimits = async (grant, limits) => {
    const report = await budget(grant);
    return host.admin(base(grant) + "/budget", {expected_revision:report.revision, policy:{...report.policy, ...limits}});
  };
  const send = grant => host.req("/v1/chat/completions", grant.secret, {model:"sonnet", messages:[{role:"user", content:"Reply HELLO."}], max_tokens:32});
  const card = grant => p.locator(".client-registry li").filter({has:p.getByText(grant.connection.name, {exact:true})});

  const a = await create("alert-test-chat", "写作助手");
  const b = await create("alert-test-archive", "归档助手");
  const c = await create("alert-test-off", "停用助手");
  const d = await create("alert-test-clean", "普通助手");
  const e = await create("alert-test-near", "临近上限助手");
  const f = await create("alert-test-token", "双重限额助手");
  await setLimits(a, {daily_calls:1, monthly_calls:1, monthly_tokens:1200, monthly_usd_alert:0.5});
  await setLimits(b, {daily_calls:0});
  await setLimits(c, {daily_calls:0});
  await setLimits(e, {daily_calls:5});
  await setLimits(f, {monthly_calls:0, daily_tokens:0, stop_at_tokens:true});
  await host.admin(base(b) + "/archive", {expected_revision:b.connection.revision, archived:true});
  await host.admin(base(c) + "/disable", {expected_revision:c.connection.revision});
  assert.equal((await send(a)).status, 200);
  assert.equal((await send(a)).status, 429);
  for (let n=0; n<4; n++) assert.equal((await send(e)).status, 200);
  for (let n=0; n<80; n++) {
    const registry=await host.admin("client-connections?calendar=true");
    if (registry.latest_receipts?.[a.connection.id] && registry.calendar_usage?.today.some(item=>item.id===e.connection.id && item.ok===4)) break;
    if (n===79) assert.fail("Initial application receipts did not settle");
    await delay(150);
  }
  await host.open();
  await p.getByLabel("查找应用").fill(d.connection.name);
  await button(p, "用量提醒（4）").click();
  await card(b).getByText("已归档", {exact:true}).waitFor();
  await card(e).getByText(/已达到提醒值的 80%/).waitFor();
  assert.equal(await p.getByLabel("查找应用").inputValue(), "");
  assert.equal(await p.locator(".client-registry li").count(), 4);
  assert.equal(await card(d).count(), 0);
  assert.equal(await card(c).count(), 0);
  assert.equal(await p.locator(".client-registry li").last().locator("strong").first().textContent(), e.connection.name);
  await shot(p, "app-usage-alerts");
  const size = p.viewportSize();
  await p.setViewportSize({width:720, height:750});
  const detailsBox = await card(a).getByRole("button", {name:/^查看连接/}).boundingBox();
  const alertBox = await button(card(a), "处理用量提醒").boundingBox();
  assert.ok(detailsBox && alertBox && detailsBox.y + detailsBox.height <= alertBox.y);
  await p.setViewportSize(size);
  const dialog = p.getByRole("dialog");
  const section = dialog.getByRole("region", {name:"此应用的用量保护", exact:true});
  const close = async () => {await button(dialog, "关闭").click(); await dialog.waitFor({state:"hidden"});};
  const quick = button(section, "按当前用量再留 1 次");
  await button(card(f), "处理用量提醒").click();
  await button(section, "设置用量保护").waitFor();
  assert.equal(await quick.count(), 0);
  await close();
  await button(card(a), "处理用量提醒").click();
  await quick.waitFor();
  assert.ok(await section.getByRole("heading").evaluate(el => el === document.activeElement));
  record("app_alert_list", {matching:4, includes_active_archived:true, includes_eighty_percent:true, excludes_disabled:true, excludes_normal:true, blocked_first:true, narrow_actions_separate:true, budget_heading_focused:true, token_hard_stop_hides_shortcut:true});

  await quick.click();
  await section.getByText("每日请求次数上限 1 → 2", {exact:true}).waitFor();
  await section.getByText("每月请求次数上限 1 → 2", {exact:true}).waitFor();
  await section.getByText(/新的次数上限在以后周期继续生效/).waitFor();
  await shot(p, "app-limit-proposal");
  const before = await budget(a);
  // A period change leaves the policy revision unchanged. The write itself must reject that proposal.
  const stale = await host.req("/admin/" + base(a) + "/budget", host.session.admin_token, {
    expected_revision:before.revision,
    expected_call_limit:{
      day_reset_at:before.day.reset_at - 86400, month_reset_at:before.month.reset_at,
      day_calls:before.day.calls, month_calls:before.month.calls,
    },
    policy:{...before.policy, daily_calls:2, monthly_calls:2},
  });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).code, "client-budget-changed");
  assert.equal((await budget(a)).revision, before.revision);
  await button(section, "取消修改").click();
  assert.deepEqual((await budget(a)).policy, before.policy);
  assert.equal((await send(a)).status, 429);

  await quick.click();
  const updated = await setLimits(a, {monthly_tokens:1500});
  await button(section, "保存用量保护").click();
  await section.getByText(/用量或上限已经变化/).waitFor();
  assert.deepEqual((await budget(a)).policy, updated.policy);
  await quick.click();
  await button(section, "保存用量保护").click();
  await section.getByText(/已保存，只影响这个应用/).waitFor();
  const after = await budget(a);
  assert.deepEqual(after.policy, {...updated.policy, daily_calls:2, monthly_calls:2});
  await shot(p, "app-limit-saved");
  const dispatches = host.count();
  const response = await send(a);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).choices[0].message.content, "HELLO");
  assert.equal((await send(a)).status, 429);
  assert.equal((await send(b)).status, 429);
  assert.equal(host.count()-dispatches, 1);
  record("app_limit_proposal", {cancel_kept_policy:true, stale_preview_refused:true, stale_window_http:stale.status, daily_before:1, daily_after:2, monthly_before:1, monthly_after:2, kept_token_and_cost_limits:true, original_key_sequence:[429,200,429], successful_reply:"HELLO", other_key_remained_blocked:true, new_upstream_dispatches:1});
}
