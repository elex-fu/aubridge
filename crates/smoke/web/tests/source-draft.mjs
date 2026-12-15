import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

export async function runDraftSource({page, base, session, provider, catalogReads, received, shot, slowReadStarted, finishSlowRead}) {
  const btn = (scope, name) => scope.getByRole("button", {name, exact: true});
  const open = async () => {
    await btn(page, "添加模型源").click();
    await btn(page, "手动添加自定义来源").click();
    return page.getByRole("form", {name:"添加模型源"});
  };
  await btn(page, "返回").click();
  let form = await open();
  const address = form.getByLabel("上游地址", {exact:true});
  const id = form.getByLabel("源 ID", {exact:true});
  const models = form.getByLabel("模型 ID", {exact:true});
  const key = form.getByLabel("API Key", {exact:true});
  await address.fill(base + "/models");
  await btn(form, "使用目录的基础地址").click();
  assert.equal(await address.inputValue(), base);
  assert.equal(await id.inputValue(), "local");
  await id.fill("Open Router");
  await form.getByRole("alert").filter({hasText:"小写英文字母"}).waitFor();
  await id.fill("openrouter");
  await form.getByRole("alert").filter({hasText:"已被使用"}).waitFor();
  await id.fill("my-source");
  await address.fill(base + "/tenant");
  assert.equal(await id.inputValue(), "my-source");
  await address.fill(base);
  await btn(form, "使用建议名称 local").click();

  const chatsBefore = received.length;
  await form.getByLabel("来源类别", {exact:true}).selectOption("subscription");
  await key.fill("abk1_" + "x".repeat(64));
  assert.ok(await btn(form, "读取模型目录").isDisabled());
  const preview = (body, token) => fetch(session.endpoint+"/admin/model-catalog/preview", {
    method:"POST", headers:{"Content-Type":"application/json", ...(token && {Authorization:"Bearer "+token})}, body:JSON.stringify(body)
  });
  const body={base, protocol:"chat", key:"abk1_"+"x".repeat(64)};
  assert.equal((await preview(body)).status,401);
  assert.equal((await preview(body,session.admin_token)).status,400);
  assert.equal(catalogReads.length,0);
  await key.fill("wrong-credential");
  await btn(form, "读取模型目录").click();
  await form.getByRole("alert").filter({hasText:"可重试或手动填写"}).waitFor();
  assert.equal(await provider("local"), undefined);
  await key.fill("local-catalog-credential");
  await btn(form, "读取模型目录").click();
  await form.getByRole("checkbox",{name:"source-first",exact:true}).check();
  await form.getByRole("checkbox",{name:"source-second",exact:true}).check();
  assert.equal(await models.inputValue(),"source-first, source-second");
  assert.equal(await provider("local"), undefined);
  const oldResults = form.getByRole("checkbox",{name:"source-first",exact:true});
  await address.fill(base + "/tenant");
  assert.equal(await oldResults.count(),0);
  await address.fill(base + "/slow");
  await btn(form, "读取模型目录").click();
  await Promise.race([slowReadStarted, delay(12000, undefined, {ref:false}).then(() => { throw Error("Draft directory request did not reach the local source"); })]);
  const lateReply=page.waitForResponse(response=>response.url().endsWith("/admin/model-catalog/preview"));
  await address.fill(base);
  finishSlowRead();
  await lateReply;
  assert.equal(await oldResults.count(),0);
  await btn(form, "读取模型目录").click(); await oldResults.waitFor();
  assert.ok(await oldResults.isChecked());
  await shot("draft-source-catalog");
  await btn(form, "保存模型源").click();
  await page.getByRole("heading",{name:"管理模型源 · local",exact:true}).waitFor();
  assert.deepEqual((await provider("local")).models,["source-first","source-second"]);
  await btn(page,"返回").click();
  form=await open();
  await form.getByLabel("上游地址",{exact:true}).fill(base);
  assert.equal(await form.getByLabel("源 ID",{exact:true}).inputValue(),"local-2");
  assert.equal(received.length,chatsBefore);
  assert.deepEqual(catalogReads.map(r=>r.authenticated),[false,true,true,true]);
  assert.deepEqual(catalogReads.map(r=>r.path),["/v1/models","/v1/models","/v1/slow/models","/v1/models"]);
  return {catalog_path:"/v1/models", directory_http:[401,200,200,200], stale_inflight_result_discarded:true, selected_models:2,
    pre_save_provider_writes:0, chat_dispatches:0, wrong_destination_guard:true, input_change_hides_previous_catalog:true,
    automatic_id:"local", second_id:"local-2", duplicate_and_invalid_id_blocked:true, explicit_name_preserved:true};
}

// Exercise the desktop's real source store. Inject only the two failure boundaries
// in the browser. The gateway integration test separately fails its secret store.
export async function verifySourceRepair({page, base, provider, received, shot}) {
  const btn = (scope, name) => scope.getByRole("button", {name, exact:true});
  const form = page.getByRole("form", {name:"添加模型源"});
  const prepare = async (id) => {
    assert.equal(await form.getByLabel("源 ID", {exact:true}).inputValue(), id);
    await form.getByLabel("来源类别", {exact:true}).selectOption("subscription");
    await form.getByLabel("模型 ID", {exact:true}).fill("repair-check");
    await form.getByLabel("API Key", {exact:true}).fill("temporary-repair-key");
    await btn(form,"保存模型源").click();
  };
  const before = received.length;
  let creates = 0, keyWrites = 0, settingsWrites = 0;
  page.on("request", request => {
    if (request.method() !== "POST") return;
    if (request.url().endsWith("/admin/keys")) keyWrites++;
    if (request.url().endsWith("/admin/settings")) settingsWrites++;
  });
  await page.route(/\/admin\/providers$/, async route => {
    if (route.request().method() !== "POST") return route.continue();
    const {key, ...draft} = route.request().postDataJSON();
    creates++;
    assert.ok(key);
    if (draft.id === "local-2") {
      const response = await route.fetch({postData: JSON.stringify(draft)});
      assert.ok(response.ok());
      return route.fulfill({response, status:400, json:{id:draft.id,code:"provider-created-key-unsaved",
        error:"来源已添加，但厂商 Key 未能保存。请在这个来源中重新填写。"}});
    }
    // Committed, but the response was lost between the gateway and the form.
    const saved = await route.fetch();
    assert.ok(saved.ok());
    await page.route(/\/admin\/providers\?sample=0$/, r=>r.abort("failed"), {times:1});
    return route.abort("failed");
  });
  await prepare("local-2");
  await page.getByRole("alert").filter({hasText:"厂商 Key 未能保存"}).waitFor();
  assert.equal((await provider("local-2")).key_set,false);
  assert.equal(creates,1);assert.equal(keyWrites,0);
  await shot("source-repair");
  await btn(page,"核对这个来源的凭据").click();
  const retry = page.getByLabel("local-2 的 API Key",{exact:true});
  assert.ok(await retry.evaluate(el=>document.activeElement===el));
  assert.equal(await retry.inputValue(),"");
  await retry.fill("explicit-repair-key"); await btn(page,"保存").click();
  await page.getByLabel("管理模型源 · local-2",{exact:true}).getByText(/厂商 Key 已保存在系统钥匙串/).waitFor();
  assert.equal((await provider("local-2")).key_source,"saved");
  assert.equal(await page.locator(".save-warning").count(),0);
  await btn(page,"返回").click();
  await btn(page,"添加模型源").click();
  await btn(page,"手动添加自定义来源").click();
  await form.getByLabel("上游地址",{exact:true}).fill(base);
  await prepare("local-3");
  await page.getByText(/无法确认 local-3 是否已保存/).waitFor();
  assert.equal(await btn(form,"保存模型源").count(),0);
  await btn(page,"重新核对来源").click();
  await page.getByRole("alert").filter({hasText:"未自动重发 Key"}).waitFor();
  assert.equal((await provider("local-3")).key_source,"saved");
  await shot("source-reconciled");
  await btn(page,"返回").click();
  const rows=page.locator(".provider-row");
  const search=page.getByLabel("搜索模型源");
  await search.fill("repair-check");assert.equal(await rows.count(),2);
  await btn(page,"已配置").click();assert.equal(await rows.count(),2);
  await search.fill("智谱");assert.equal(await rows.count(),0);
  await btn(page,"显示全部来源").click();assert.equal(await search.inputValue(),"");
  await search.fill("智谱");await rows.getByText("智谱 GLM",{exact:true}).waitFor();
  await search.fill("public-check");await btn(page,"需检查").click();
  await rows.getByText("public-check",{exact:true}).waitFor();
  await search.fill("test-chat");await rows.getByText("test-chat",{exact:true}).waitFor();
  await search.fill("");await btn(page,"全部").click();
  await btn(page,"更改全局费用范围").click();
  await btn(page,"取消修改").click();
  assert.equal(settingsWrites,0);assert.equal(received.length,before);
  assert.equal(creates,2);assert.equal(keyWrites,1);
  await shot("source-index");
  return {faults:"browser injection",committed_sources:creates,explicit_repair_writes:keyWrites,
    key_saved_after_retry:true,ack_loss_reconciled:true,read_retry_only:true,automatic_retries:0,search_alias_and_model:true,
    needs_attention:true,cancel_cost_writes:settingsWrites,chat_dispatches:received.length-before};
}
