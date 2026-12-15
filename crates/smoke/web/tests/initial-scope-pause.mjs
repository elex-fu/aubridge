import assert from "node:assert/strict";
import path from "node:path";

export async function verifyInitialScopeAndPause({start, record, shot}) {
  const host = await start("initial-scope-pause");
  await host.authorize();
  const page = host.page, dialog = page.getByRole("dialog");
  const button = (scope, name) => scope.getByRole("button", {name, exact:true});
  const adminWrite = (url, body) => host.req("/admin/client-connections" + url, host.session.admin_token, body);
  const chat = (key, model) => host.req("/v1/chat/completions", key, {model, messages:[{role:"user", content:"Reply HELLO."}], max_tokens:16});
  const list = () => host.admin("client-connections");
  const close = async () => {await button(dialog,"关闭").click(); await dialog.waitFor({state:"hidden"});};
  const other = await host.admin("client-connections", {id:"scope-independent", name:"独立应用"});
  for (const models of [[], ["aubridge"], ["unlisted-model"], ["sonnet","sonnet"]]) {
    const response = await adminWrite("", {id:"invalid-models", name:"无效", allowed_models:models});
    assert.equal(response.status,400);
    assert.equal("secret" in await response.json(),false);
  }
  assert.equal((await list()).connections.some(c=>c.id==="invalid-models"),false);
  await host.open();
  await button(page,"连接其他应用").click();
  await dialog.getByLabel("应用名称").fill("写作专用");
  await button(dialog,"自定义保护").click();
  await dialog.getByLabel("签发时的每日请求次数上限").fill("2");
  await button(dialog,"费用与模型").click();
  await dialog.getByRole("radio",{name:"只允许选定的具体模型"}).check();
  assert.ok(await button(dialog,"创建应用访问凭据").isDisabled());
  await dialog.getByRole("checkbox",{name:"sonnet",exact:true}).check();
  await button(dialog,"添加或查看来源").click();
  await button(page,"返回应用连接").click();
  assert.ok(await dialog.getByRole("checkbox",{name:"sonnet",exact:true}).isChecked());
  assert.equal(await dialog.getByLabel("签发时的每日请求次数上限").inputValue(),"2");
  await dialog.getByText("当前有可尝试的模型",{exact:true}).waitFor();
  const search = dialog.getByLabel("查找具体模型");
  if (await search.count()) await search.fill("sonnet");
  await dialog.getByRole("checkbox",{name:"sonnet",exact:true}).scrollIntoViewIfNeeded();
  await shot(page,"issue-limited-model");
  const creating = page.waitForResponse(r => r.url().endsWith("/admin/client-connections") && r.request().method()==="POST");
  await button(dialog,"创建应用访问凭据").click();
  const response = await creating;
  assert.equal(response.status(),201);
  const grant = await response.json(), key=grant.secret, id=grant.connection.id;
  assert.deepEqual(grant.connection.allowed_models,["sonnet"]);
  assert.equal(grant.connection.revision,1);
  await dialog.locator(".client-field").filter({hasText:"模型 ID"}).getByText("sonnet",{exact:true}).waitFor();
  const before = host.count();
  assert.equal((await chat(key,"haiku")).status,403);
  assert.equal(host.count(),before);
  const models=await (await host.req("/v1/models",key)).json();
  assert.deepEqual(models.data.map(x=>x.id),["sonnet"]);
  const google=await (await host.req("/v1beta/models",key)).json();
  assert.deepEqual(google.models.map(x=>x.name),["models/sonnet"]);
  assert.equal((await chat(key,"sonnet")).status,200);
  const quota=()=>host.admin("client-connections/"+id+"/budget");
  assert.equal((await quota()).day.calls,1);
  record("initial_scope", {allowed_models:["sonnet"], issuance_revision:1, invalid_lists_refused:4,
    draft_survived_source_navigation:true, first_disallowed_http:403, disallowed_dispatches:0,
    first_allowed_http:200, directory_protocols:2, signing_dialog_displayed_allowed_model:true,
    literal_preview_ready_before_issue:true});
  await button(dialog,"我已填入应用").click();
  await button(dialog,"连接与 Key").click();
  await button(dialog,"暂停此连接").click();
  await dialog.getByText("已暂停",{exact:true}).waitFor();
  await shot(page,"paused-details");
  assert.equal((await host.req("/v1/models",key)).status,401);
  assert.equal((await chat(key,"sonnet")).status,401);
  assert.equal((await chat(other.secret,"sonnet")).status,200);
  assert.equal((await quota()).day.calls,1);
  const stale = await adminWrite("/"+id+"/pause",{expected_revision:1,paused:false});
  assert.equal(stale.status,409);
  await close();
  await page.getByLabel("显示范围").selectOption("paused");
  const row=page.locator(".client-registry li").filter({has:page.getByText("写作专用",{exact:true})});
  await row.getByText("手工连接 · 已暂停",{exact:true}).waitFor();
  assert.equal(await page.locator(".client-registry li").count(),1);
  await row.getByRole("button",{name:/^查看连接/}).click();
  assert.equal(await button(dialog,"重新连接并领取新凭据").count(),0);
  await button(dialog,"继续使用原 Key").click();
  await button(dialog,"暂停此连接").waitFor();
  const resumed=await chat(key,"sonnet");
  assert.equal(resumed.status,200);
  assert.equal((await resumed.json()).choices[0].message.content,"HELLO");
  assert.equal((await chat(key,"sonnet")).status,429);
  assert.equal((await chat(key,"haiku")).status,403);
  await button(dialog,"暂停此连接").click();
  await button(dialog,"继续使用原 Key").waitFor();
  const destination=await start("restored-pause");
  const archive=path.join(host.home,"Downloads","paused-connection.json");
  await host.admin("work-config/export",{path:archive});
  const preview=await destination.admin("work-config/preview",{path:archive});
  const staged=await destination.admin("work-config/stage",{preview_id:preview.preview_id,selected_app_ids:[id]});
  await destination.admin("work-config/promote",{restore_id:staged.restore_id,target_revision:staged.target_revision});
  const restored=await destination.admin("work-config");
  assert.equal(restored.restored_manual_apps.find(c=>c.id===id)?.paused,true);
  const reissued=await destination.admin("work-config/reconnect-app",{app_id:id,target_revision:restored.target_revision,confirm_fresh_usage:true});
  assert.equal(reissued.connection.paused,true);
  assert.deepEqual(reissued.connection.allowed_models,["sonnet"]);
  assert.ok(reissued.secret && reissued.secret!==key);
  assert.equal((await destination.req("/v1/models",reissued.secret)).status,401);
  await destination.admin("client-connections/"+id+"/pause",{expected_revision:reissued.connection.revision,paused:false});
  assert.equal((await destination.req("/v1/models",reissued.secret)).status,200);
  assert.equal((await host.req("/v1/models",key)).status,401);
  record("paused_restore",{preserved_paused_intent:true, new_key_distinct:true, preserved_models:["sonnet"],
    target_before_explicit_resume:401, target_after_resume:200, origin_still_paused:401});
  await button(dialog,"单独停用此连接").click();
  await button(dialog,"确认停用").click();
  await dialog.getByText("已停用",{exact:true}).waitFor();
  const current=(await list()).connections.find(c=>c.id===id);
  const permanent=await adminWrite("/"+id+"/pause",{expected_revision:current.revision,paused:false});
  assert.equal(permanent.status,409);
  assert.equal((await host.req("/v1/models",key)).status,401);
  assert.equal((await host.req("/v1/models",other.secret)).status,200);
  record("pause_resume",{paused_models:401, paused_chat:401, unchanged_usage_while_paused:1,
    independent_chat_during_pause:200, stale_resume:409, paused_filter_hits:1, same_key_after_resume:200,
    original_model_restriction:403, retained_quota_reached:429, disabled_cannot_resume:409, other_key_still_valid:200});
}
