import assert from "node:assert/strict";

export async function verifyGrantHandoff({start, record, shot}) {
  const host = await start("grant-handoff");
  await host.authorize();
  const page = host.page;
  const sourceId = "handoff-source", sourceName = "写作助手", newName = "研读助手";
  const sourcePath = "client-connections/" + sourceId;
  const source = await host.admin("client-connections", {
    id:sourceId, name:sourceName, lifetime_days:7, allowed_models:["sonnet"],
  });
  const peer = await host.admin("client-connections", {id:"handoff-peer",name:"另一应用"});
  const budget = id => host.admin("client-connections/" + id + "/budget");
  const list = async () => (await host.admin("client-connections")).connections;
  const auth = async key => (await host.req("/v1/models", key)).status;
  const chat = (key, model) => host.req("/v1/chat/completions", key, {
    model, messages:[{role:"user",content:"Reply HELLO."}], max_tokens:16,
  });
  const setBudget = async changes => {
    const current = await budget(sourceId);
    await host.admin(sourcePath + "/budget", {expected_revision:current.revision,policy:{...current.policy,...changes}});
  };
  const setCost = async (id, free_only) => {
    const row = (await list()).find(item => item.id === id);
    await host.admin("client-connections/" + id + "/cost-scope", {expected_revision:row.revision,free_only});
  };
  const dialog = name => page.getByRole("dialog",{name,exact:true});
  const btn = (scope, name) => scope.getByRole("button",{name,exact:true});
  const show = async name => {
    await page.locator(".client-registry li").filter({
      has:page.getByText(name,{exact:true}),
    }).getByRole("button",{name:/^查看连接/}).click();
    await btn(dialog(name),"连接与 Key").click();
  };
  const submit = async (scope, name, suffix) => {
    const waiting = page.waitForResponse(r => r.url().endsWith(suffix) && r.request().method() === "POST");
    await btn(scope, name).click();
    return waiting;
  };
  const caps = {daily_calls:4,weekly_calls:8,monthly_calls:12,daily_tokens:1000,weekly_tokens:3000,
    monthly_tokens:6000,monthly_usd_alert:.75,stop_at_tokens:true};
  await setBudget(caps);
  assert.equal((await chat(source.secret,"sonnet")).status,200);
  assert.equal((await budget(sourceId)).day.calls,1);
  await host.open();
  await show(sourceName);

  const rotate = dialog("换发影响"), editor = dialog(sourceName);
  const rotateButton = btn(editor,"换发访问凭据");
  const budgetUrl = "**/admin/" + sourcePath + "/budget";
  await page.route(budgetUrl,route => route.abort());
  await rotateButton.click();
  await btn(rotate,"重新核对保护").waitFor();
  assert.ok(await btn(rotate,"确认换发").isDisabled());
  await page.unroute(budgetUrl);
  await btn(rotate,"重新核对保护").click();
  const table = rotate.getByRole("table",{name:"请求与 token 保护"});
  await table.waitFor();
  const daily = table.getByRole("row",{name:/每日/});
  assert.deepEqual((await daily.getByRole("cell").allTextContents()).slice(0,2),["4","1000"]);
  assert.match(await daily.innerText(),/1 \/ \d+/);
  assert.match(await rotate.innerText(),/旧 Key 的所有副本/);
  assert.match(await rotate.innerText(),/sonnet/);
  assert.match(await rotate.innerText(),/本机时间/);
  assert.match(await rotate.innerText(),/0\.75/);
  assert.ok(await rotate.getByText(sourceId,{exact:true}).isVisible());
  await shot(page,"rotate-impact");
  await btn(rotate,"取消").click();
  assert.equal(await auth(source.secret),200);
  await rotateButton.click();
  await table.waitFor();
  await setBudget({daily_calls:5});
  const stale = await submit(rotate,"确认换发","/rotate");
  assert.equal(stale.status(),409);
  assert.ok(!("secret" in await stale.json()));
  assert.equal(await auth(source.secret),200);
  await btn(rotate,"重新核对保护").click();
  await daily.getByText("5",{exact:true}).waitFor();
  const accepted = await submit(rotate,"确认换发","/rotate");
  assert.equal(accepted.status(),200);
  const rotation = await accepted.json();
  assert.equal(rotation.connection.id,sourceId);
  assert.equal(rotation.connection.expires_at,source.connection.expires_at);
  assert.equal(await auth(source.secret),401);
  assert.equal(await auth(rotation.secret),200);
  assert.equal(await auth(peer.secret),200);
  assert.equal((await budget(sourceId)).day.calls,1);
  await btn(dialog("填写 写作助手 的连接信息"),"我已填入应用").click();
  await btn(editor,"连接与 Key").click();
  record("rotation_impact",{previewed_id:sourceId,protected_periods:3,retained_usage:1,unavailable_snapshot_disabled:true,
    cancel_original_http:200,stale_budget_http:409,original_after_replace_http:401,replacement_http:200,independent_peer_http:200});

  const copy = dialog("复用保护新建应用"), copyButton = btn(editor,"复用保护新建应用");
  const copyTable = copy.getByRole("table",{name:"请求与 token 保护"});
  await copyButton.click();
  await copyTable.waitFor();
  assert.ok(await btn(copy,"签发独立 Key").isDisabled());
  await copy.getByLabel("新应用名称").fill(sourceName);
  assert.ok(await btn(copy,"签发独立 Key").isDisabled());
  await copy.getByLabel("新应用名称").fill(newName);
  await setCost(sourceId,true);
  const outdated = await submit(copy,"签发独立 Key","/copy-protection");
  assert.equal(outdated.status(),409);
  assert.ok(!("secret" in await outdated.json()));
  assert.equal((await list()).filter(row => row.name === newName).length,0);
  await btn(copy,"重新核对保护").click();
  await copy.getByText(/仅使用确认免费的模型/).waitFor();
  await shot(page,"copy-protection");
  const copied = await submit(copy,"签发独立 Key","/copy-protection");
  assert.equal(copied.status(),201);
  const child = await copied.json(), childId = child.connection.id;
  assert.notEqual(childId,sourceId);
  assert.ok(child.secret && child.secret !== rotation.secret);
  assert.equal(child.connection.expires_at,source.connection.expires_at);
  assert.equal(child.connection.free_only,true);
  assert.deepEqual(child.connection.allowed_models,["sonnet"]);
  const childBudget = await budget(childId), originBudget = await budget(sourceId);
  assert.deepEqual(childBudget.policy,{...caps,daily_calls:5});
  assert.deepEqual(childBudget.policy,originBudget.policy);
  for (const window of ["day","week","month"]) {
    assert.equal(childBudget[window].calls,0);
    assert.equal(childBudget[window].tokens,0);
    assert.equal(originBudget[window].calls,1);
  }
  await btn(dialog("填写 研读助手 的连接信息"),"我已填入应用").click();
  await dialog(newName).waitFor();
  assert.equal((await chat(child.secret,"haiku")).status,403);
  await setCost(childId,false);
  assert.equal((await chat(child.secret,"sonnet")).status,200);
  assert.equal((await budget(childId)).day.calls,1);
  assert.equal((await budget(sourceId)).day.calls,1);
  assert.equal((await list()).find(row => row.id === sourceId).free_only,true);
  assert.equal(await auth(rotation.secret),200);
  assert.equal(await auth(peer.secret),200);
  record("copy_protection",{new_id:true,new_key:true,original_deadline:true,original_model_and_cost_rules:true,
    policy:childBudget.policy,child_initial_calls:0,source_calls:1,child_after_first_message:1,
    stale_source_http:409,forbidden_model_http:403,allowed_model_http:200,landed_on_new_connection:true});

  await btn(dialog(newName),"关闭").click();
  await show(sourceName);
  await copyButton.click();
  await copyTable.waitFor();
  const lostName = "已签发待找回";
  await copy.getByLabel("新应用名称").fill(lostName);
  await page.route("**/copy-protection",async route => {
    const reply = await route.fetch();
    assert.equal(reply.status(),201);
    await route.abort();
  });
  await btn(copy,"签发独立 Key").click();
  await btn(copy,"查看新连接").waitFor();
  assert.equal(await btn(copy,"签发独立 Key").count(),0);
  assert.equal((await list()).filter(row => row.name===lostName).length,1);
  await btn(copy,"查看新连接").click();
  await dialog(lostName).waitFor();
  await page.unroute("**/copy-protection");
  record("copy_lost_response",{created_once:true,recovered_by_public_id:true,landed_on_created_connection:true});
}
