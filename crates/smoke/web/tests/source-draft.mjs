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
