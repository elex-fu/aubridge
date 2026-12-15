import assert from "node:assert/strict";

export async function verifyFirstCallProtection({ start, chat, btn, until, record, shot }) {
  const host = await start("first-call-protection");
  await host.authorize();
  await host.admin("client-connections", {id:"receipt-other",name:"试用应用"});
  await host.open();
  const {page} = host;
  await btn(page,"连接其他应用").click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("应用名称").fill("试用应用");
  await btn(dialog,"自定义保护").click();
  const cap = dialog.getByLabel("签发时的每日请求次数上限");
  for (const bad of ["-1", "1.2", "1000000000001"]) {
    await cap.fill(bad);
    assert.ok(await btn(dialog,"创建应用访问凭据").isDisabled());
  }
  await cap.fill("1");
  await dialog.getByLabel("Key 有效期", {exact:true}).selectOption("1");
  await btn(dialog,"添加或查看来源").click();
  await btn(page,"返回应用连接").click();
  assert.equal(await cap.inputValue(),"1");
  const response = page.waitForResponse(r => r.url().endsWith("/admin/client-connections") && r.request().method()==="POST");
  await btn(dialog,"创建应用访问凭据").click();
  const {connection,secret} = await (await response).json();
  assert.equal(connection.expires_at - connection.created_at,86400);
  const budget = () => host.admin("client-connections/"+connection.id+"/budget");
  assert.equal((await budget()).policy.daily_calls,1);
  assert.equal((await budget()).day.calls,0);
  assert.equal((await host.req("/v1/models",secret)).status,200);
  // Dispatch directly from the simulated external client while the one-time Key dialog is still open.
  const first = await chat(host,secret,"aubridge");
  assert.equal(first.status,200);
  assert.equal((await first.json()).choices[0].message.content,"HELLO");
  const denied = await chat(host,secret,"aubridge");
  assert.equal(denied.status,429);
  const id = denied.headers.get("x-aubridge-request-id");
  assert.ok(id && host.count()===1);
  await btn(dialog,"我已填入应用").click();
  await btn(dialog,"关闭").click();
  await until(async()=>(await host.admin("gateway?request_id="+id)).requests?.length===1,"exact denial in ledger");
  await page.getByText("按错误信息找回执",{exact:true}).click();
  const input = page.getByLabel("错误信息或请求编号");
  const terms = [];
  page.on("request",r => {if (r.url().includes("request_id=")) terms.push(r.url());});
  const find = async text => {await input.fill(text); await btn(page,"查找对应回执").click(); assert.equal(await input.inputValue(),"");};
  await find("401 invalid key");
  await page.getByText(/没有识别到以 req_/).waitFor();
  await find("req_ffff_ffff_ffff");
  await page.getByText(/本机没有找到这条回执/).waitFor();
  const firstId=first.headers.get("x-aubridge-request-id");
  await find("details "+firstId+" / "+id);
  await btn(page,id).click();
  await btn(page,"打开这条应用回执").waitFor();
  await find("HTTP 429 Authorization: Bearer "+secret+" 测试消息请勿保存； request id: "+id);
  await btn(page,"打开这条应用回执").click();
  const receipt = dialog.getByRole("region",{name:"本次调用详情"});
  await receipt.getByText(id,{exact:true}).waitFor();
  await receipt.getByRole("region",{name:"本次限额处理"}).waitFor();
  await shot(page,"first-cap-exact-receipt");
  assert.ok(terms.length>1 && terms.every(url=>!url.includes(secret) && !url.includes("Bearer")));
  assert.equal(host.count(),1);
  assert.equal((await budget()).day.calls,1);
  await btn(dialog,"关闭").click();
  await btn(page,"连接其他应用").click();
  await dialog.getByLabel("应用名称").fill("只配置暂不发消息");
  await btn(dialog,"自定义保护").click();
  await dialog.getByLabel("签发时的每日请求次数上限").fill("0");
  const zeroCreated = page.waitForResponse(r => r.url().endsWith("/admin/client-connections") && r.request().method()==="POST");
  await btn(dialog,"创建应用访问凭据").click();
  const zero = await (await zeroCreated).json();
  assert.equal((await host.req("/v1/models",zero.secret)).status,200);
  assert.equal((await chat(host,zero.secret,"aubridge")).status,429);
  assert.equal(host.count(),1);
  record("initial_limit_and_error_lookup",{initial_daily_calls:1, first:200, next:429,
    one_upstream_dispatch:true, draft_survived_source_navigation:true, temporary_expiry_retained:true,
    zero_limit_allowed_models_and_rejected_first_message:true,
    duplicate_name_matched_by_id:true, unknown_and_missing_handled:true, multiple_ids_selectable:true,
    paste_cleared:true, only_id_queried:true, exact_denial_offered_repair:true});
}
