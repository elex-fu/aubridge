import assert from "node:assert/strict";
import path from "node:path";

export async function verifyConnectionExpiry({start, record, shot}) {
  const host = await start("connection-expiry");
  await host.authorize();
  const page = host.page;
  await page.clock.install();
  await host.open();
  const btn = (target, name) => target.getByRole("button", {name, exact:true});
  const dialog = page.getByRole("dialog");
  const card = name => page.locator(".client-registry li").filter({has:page.getByText(name, {exact:true})});
  const settings = name => card(name).getByRole("button", {name:/^查看连接/}).click();
  const close = async () => {await btn(dialog, "关闭").click(); await dialog.waitFor({state:"hidden"});};
  const create = async (name, days) => {
    await btn(page, "连接其他应用").click();
    await dialog.getByLabel("应用名称").fill(name);
    await btn(dialog, "自定义保护").click();
    const lifetime = dialog.getByRole("combobox", {name:/^Key 有效期/});
    assert.equal(await lifetime.inputValue(), "");
    if (days) await lifetime.selectOption(String(days));
    if (days === 1) await shot(page, "expiry-create");
    const created = page.waitForResponse(r => r.url().endsWith("/admin/client-connections") && r.request().method()==="POST");
    await btn(dialog, "创建应用访问凭据").click();
    const response = await created;
    assert.ok(response.ok());
    const {connection, secret} = await response.json();
    assert.equal(connection.expires_at ?? null, days ? connection.created_at + days*86400 : null);
    assert.equal((await host.req("/v1/models", secret)).status, 200);
    await dialog.getByText(days ? /Key 有效期 · 到期时间/ : /Key 有效期 · 长期有效/).waitFor();
    await btn(dialog, "我已填入应用").click();
    await close();
    return {connection, secret};
  };
  const short = await create("当日体验", 1);
  const weekly = await create("每周实验", 7);
  const long = await create("日常写作", null);
  await settings(short.connection.name);
  await btn(dialog, "换发访问凭据").click();
  await dialog.getByText(/换发保留原有效期/).waitFor();
  const rotated = page.waitForResponse(r => r.url().endsWith("/rotate") && r.request().method()==="POST");
  await btn(dialog, "确认换发").click();
  const rotateResult = await (await rotated).json();
  assert.equal(rotateResult.connection.expires_at, short.connection.expires_at);
  assert.equal((await host.req("/v1/models", short.secret)).status, 401);
  assert.equal((await host.req("/v1/models", rotateResult.secret)).status, 200);
  // Advance the browser clock only. The gateway enforces its cutoff in a separate test.
  const remaining = await page.evaluate(at => at * 1000 - Date.now(), short.connection.expires_at);
  await page.clock.fastForward(remaining + 1000);
  await dialog.getByText("已到期", {exact:true}).waitFor();
  assert.equal(await btn(dialog, "复制访问凭据").count(), 0);
  assert.equal(await btn(dialog, "换发访问凭据").count(), 0);
  await btn(dialog, "重新连接并领取新凭据").click();
  await btn(dialog, "自定义保护").click();
  assert.equal(await dialog.getByRole("combobox", {name:/^Key 有效期/}).inputValue(), "1");
  await close();
  const filter = page.getByLabel("显示范围");
  await filter.selectOption("active");
  assert.equal(await card(short.connection.name).count(), 0);
  await card(weekly.connection.name).waitFor();
  await card(long.connection.name).waitFor();
  await filter.selectOption("expired");
  await card(short.connection.name).getByText("手工连接 · 已到期", {exact:true}).waitFor();
  assert.equal(await page.locator(".client-registry li").count(), 1);
  await shot(page, "expiry-filter");
  await settings(short.connection.name);
  await btn(dialog, "单独停用此连接").click();
  await btn(dialog, "确认停用").click();
  await dialog.getByText("已停用", {exact:true}).waitFor();
  await close();
  await filter.selectOption("disabled");
  await card(short.connection.name).waitFor();
  assert.equal((await host.req("/v1/models", rotateResult.secret)).status, 401);
  record("app_key_expiry_ui", {
    created_lifetimes_days:[1,7,null], rotated_deadline_preserved:true, old_key_after_rotation:401,
    new_key_before_deadline:200, browser_clock_crossed_deadline:true, issued_dialog_hid_key:true,
    expired_filtered_from_active:true, expired_filter_hits:1, reconnect_draft_lifetime_days:1,
    explicit_disable_after_ui_expiry:true, disabled_key_http:401,
  });
  await checkRestoredExpiry({origin:host, start, record, shot});
}

async function checkRestoredExpiry({origin, start, record, shot}) {
  const destination = await start("restored-key-expiry");
  const name = "恢复短期写作", secondName = "待领临时助手";
  const grants = [];
  for (const [id, title] of [["restore-expiry-a", name], ["restore-expiry-b", secondName]]) {
    grants.push(await origin.admin("client-connections", {id, name:title, lifetime_days:1}));
  }
  const ids = grants.map(grant => grant.connection.id);
  const ends = grants.map(grant => grant.connection.expires_at);
  const archivePath = path.join(origin.home, "Downloads", "short-keys.json");
  await origin.admin("work-config/export", {path:archivePath});
  const preview = await destination.admin("work-config/preview", {path:archivePath});
  const staged = await destination.admin("work-config/stage", {preview_id:preview.preview_id, selected_app_ids:ids});
  await destination.admin("work-config/promote", {restore_id:staged.restore_id, target_revision:staged.target_revision});

  const page = destination.page;
  const button = (scope, title) => scope.getByRole("button", {name:title, exact:true});
  // Only the browser clock is moved. The archive, signed grants and local gateway are real.
  const firstEnd = Math.min(...ends), lastEnd = Math.max(...ends);
  await page.clock.install({time: new Date((firstEnd - 60) * 1000)});
  await page.clock.pauseAt(new Date((firstEnd - 3) * 1000));
  await destination.open();
  await button(page, "设置").click();
  await page.locator("#settings-category-backup").click();
  const list = page.getByRole("region", {name:"待重连的手工应用"});
  await button(list, "核对并重连 " + secondName).waitFor();
  await button(list, "核对并重连 " + name).click();
  const approval = page.getByRole("dialog", {name:"核对手工应用重连"});
  await approval.getByRole("checkbox").check();
  const issuing = page.waitForResponse(r => r.url().endsWith("/admin/work-config/reconnect-app") && r.request().method()==="POST");
  await button(approval, "保留限额并签发新凭据").click();
  const issued = await (await issuing).json();
  assert.equal(issued.connection.id, ids[0]);
  assert.equal(issued.connection.expires_at, ends[0]);
  assert.equal((await destination.req("/v1/models", issued.secret)).status, 200);
  const dialog = page.getByRole("dialog", {name:"填写 " + name + " 的连接信息"});
  await button(dialog,"显示凭据").click();
  assert.ok(await dialog.evaluate((el, secret) => el.textContent.includes(secret), issued.secret));
  await button(dialog,"复制访问凭据").waitFor();
  await page.clock.fastForward((lastEnd - firstEnd + 3) * 1000);
  const expired = page.getByRole("dialog", {name:"应用 Key 已到期"});
  await expired.waitFor();
  assert.equal(await page.evaluate(secret => document.body.textContent.includes(secret), issued.secret), false);
  assert.equal(await button(page, "复制访问凭据").count(), 0);
  assert.equal(await button(page, "显示凭据").count(), 0);
  const rows = list.locator("li").filter({hasText:"凭据已到期"});
  assert.equal(await rows.count(), 2);
  await shot(page,"restored-issued-key-expired");
  await button(expired, "关闭").click();
  await list.getByRole("status").filter({hasText:"已到期 2"}).waitFor();
  assert.equal(await button(list, "核对并重连 " + secondName).count(), 0);
  assert.ok(!(await destination.admin("client-connections")).connections.some(c=>c.id===ids[1]));
  record("restored_key_cutoff_ui", {selected:ids, seconds_to_cutoff_at_open:3,
    actual_issue_and_models_http:200, visibly_revealed_before_expiry:true,
    secret_removed_from_document:true, copy_and_reveal_removed:true,
    issued_and_unissued_rows_expired_without_refresh:2, unissued_grant_absent:true});
}
