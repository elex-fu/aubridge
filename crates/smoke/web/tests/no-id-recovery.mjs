import assert from "node:assert/strict";

export async function verifyNoIdRecovery({start, btn, record, shot}) {
  const host = await start("no-id-recovery");
  await host.authorize();
  const create = id => host.admin("client-connections", {id, name:"同名聊天软件"});
  const first = await create("no-id-first");
  const second = await create("no-id-second");
  const paused = await create("no-id-paused");
  await host.admin("client-connections/no-id-paused/pause", {expected_revision:paused.connection.revision, paused:true});
  const failure = await host.req("/v1/models", "abk1_" + "0".repeat(64));
  assert.equal(failure.status, 401);
  await host.open();
  const {page} = host;
  const summary = page.getByText("按错误信息找回执", {exact:true});
  await summary.click();
  const lookup = page.getByLabel("错误信息或请求编号");
  const pasted = "客户端状态 401 Unauthorized；原文 " + first.secret;
  const leaked = [];
  page.on("request", req => {
    if (req.url().includes(first.secret) || req.postData()?.includes(first.secret)) leaked.push(req.method());
  });
  await lookup.fill(pasted);
  await btn(page, "查找对应回执").click();
  assert.equal(await lookup.inputValue(), "");
  const picker = page.getByLabel("出错的应用连接");
  await picker.selectOption(paused.connection.id);
  await page.getByText(/这个连接已暂停。要再次使用原 Key/).waitFor();
  await picker.selectOption(second.connection.id);
  async function check(key) {
    await page.getByLabel("原应用的 API 地址").fill(host.session.endpoint + "/v1");
    await page.getByLabel("原应用的模型 ID").fill("aubridge");
    const secret = page.getByLabel("原应用的 API Key");
    await secret.fill(key);
    await btn(page, "开始核对").click();
    assert.equal(await secret.inputValue(), "");
  }
  await check(first.secret);
  await page.getByText(/属于本机的另一个连接/).waitFor();
  await check(second.secret);
  await page.getByText("属于这个连接。", {exact:false}).waitFor();
  await shot(page,"no-id-verified");
  await lookup.fill("HTTP 429 Too Many Requests");
  await btn(page, "查找对应回执").click();
  await page.getByText(/以确定是本机限额还是来源限流/).waitFor();
  assert.equal(await picker.inputValue(),"");
  await picker.selectOption(second.connection.id);
  await btn(page, "查看此连接与最近回执").click();
  await page.getByRole("dialog").getByRole("region", {name:"应用调用回执"}).waitFor();
  assert.equal(host.count(), 0);
  assert.deepEqual(leaked, []);
  record("no_id_recovery",{client_http:401, same_name_disambiguated:true, paused_key_guidance:true, mismatch_then_match:true,
    prompt_and_secret_not_in_urls_or_request_bodies:true, cleared_paste:true, no_id_429_to_app_receipts:true,
    upstream_dispatches:host.count()});
}
