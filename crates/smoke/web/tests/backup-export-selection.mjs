import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const button = (root, name) => root.getByRole("button", {name,exact:true});
const confirmation = page => page.getByRole("dialog",{name:"确认导出工作配置"});

export async function confirmExport(page) {
  await button(page,"预览导出内容").click();
  await button(confirmation(page),"确认写入备份").click();
}

export async function verifyExportSelection({start, record, shot}) {
  const src = await start("export-selection-source"), dst = await start("export-selection-target");
  const page = src.page, dest = dst.page;
  const chosen = "export-selection-keep", omitted = "export-selection-omit", name = "同名写作工具";
  const provider = "export-selection-provider", model = "export-selection-model", group = "导出测试组";
  const vendorKey = randomUUID(), prompt = "Selection test "+randomUUID();
  const first = await src.admin("client-connections",{id:chosen,name,initial_daily_calls:3});
  const other = await src.admin("client-connections",{id:omitted,name});
  await src.authorize();
  const message = await src.req("/v1/chat/completions",first.secret,{
    model:"sonnet",messages:[{role:"user",content:prompt}],max_tokens:32,
  });
  assert.equal(message.status,200);
  const requestId = message.headers.get("x-aubridge-request-id");
  assert.ok(requestId);
  const budgetPath = "client-connections/"+chosen+"/budget";
  const used = await src.admin(budgetPath);
  assert.equal(used.day.calls,1);
  await src.admin(budgetPath,{expected_revision:used.revision,policy:{...used.policy,weekly_calls:8}});
  await src.admin("providers",{id:provider,base:"https://export-selection.invalid/v1",auth:"bearer",
    protocol:"chat",kind:"free_tier",models:[model],key:vendorKey});
  await src.admin("model-groups",{name:group,members:[model],rule:"sequential"});
  await src.admin("providers/"+provider+"/pause",{paused:true});
  await src.open(); await dst.open();
  const openBackup = async (p, task) => {
    await button(p,"设置").click();
    await p.locator("#settings-category-backup").click();
    await button(p,task).click();
  };
  await openBackup(page,"导出工作配置");
  const picker = page.getByRole("region",{name:"选择要导出的应用"});
  const checkbox = id => picker.getByRole("checkbox",{name:`导出 ${name}（${id}）`,exact:true});
  await checkbox(chosen).waitFor();
  assert.equal(await picker.locator("input:checked").count(),2);
  await button(picker,"全不选应用").click(); await button(picker,"全选应用").click();
  assert.equal(await picker.locator("input:checked").count(),2);
  await checkbox(omitted).uncheck();
  const file = path.join(src.home,"Downloads","one-app.json");
  const field = page.getByLabel("导出文件的绝对路径");
  await field.fill(file);
  const dialog = confirmation(page);
  const preview = async () => {
    await button(page,"预览导出内容").click();
    await dialog.waitFor();
  };
  const secrets = [first.secret,other.secret,vendorKey,src.session.admin_token,dst.session.admin_token,prompt,requestId];
  const assertPrivate = content => {
    for (const value of secrets) assert.ok(!content.includes(value),"Export contains a private fixture value");
  };
  await preview();
  const shown = await dialog.innerText();
  for (const item of [file,chosen,name,provider,group,"订阅"]) assert.ok(shown.includes(item),"Export summary missing "+item);
  assert.ok(!shown.includes(omitted));
  assert.match(shown,/每天 3 次请求/);
  assert.match(shown,/每周 8 次请求/);
  for (const item of ["厂商 Key","应用 Key","登录令牌","会话内容","请求记录","累计用量"]) {
    assert.ok(shown.includes(item),"Missing privacy explanation for "+item);
  }
  assertPrivate(shown);
  assert.equal(fs.existsSync(file),false);
  await shot(page,"export-selection-preview");
  await button(dialog,"取消").click(); await dialog.waitFor({state:"hidden"});
  assert.equal(fs.existsSync(file),false);
  assert.equal(await checkbox(omitted).isChecked(),false);

  await preview();
  const previous = await src.admin(budgetPath);
  await src.admin(budgetPath,{expected_revision:previous.revision,policy:{...previous.policy,daily_calls:4}});
  await button(dialog,"确认写入备份").click(); await dialog.waitFor({state:"hidden"});
  await page.getByRole("alert").filter({hasText:/变化|改变|重新预览/}).first().waitFor();
  assert.equal(fs.existsSync(file),false);
  assert.equal(await checkbox(omitted).isChecked(),false);
  const existing = (await src.admin("client-connections")).connections.find(app=>app.id===chosen);
  await src.admin("client-connections/"+chosen+"/pause",{expected_revision:existing.revision,paused:true});
  await preview();
  assert.match(await dialog.innerText(),/访问已暂停.*每天 4 次请求.*每周 8 次请求/);
  await shot(page,"export-confirmed-protection");
  await button(dialog,"确认写入备份").click(); await dialog.waitFor({state:"hidden"});
  const raw = fs.readFileSync(file,"utf8"), archive = JSON.parse(raw), payload = archive.payload;
  assertPrivate(raw);
  assert.equal(archive.version,4);
  assert.deepEqual(payload.manual_apps.map(a=>a.id),[chosen]);
  assert.equal(payload.manual_apps[0].policy.daily_calls,4);
  assert.equal(payload.manual_apps[0].policy.weekly_calls,8);
  assert.equal(payload.manual_apps[0].paused,true);
  const publicFields = new Set(["id","name","disabled","paused","free_only","policy","archived","allowed_models","expires_at"]);
  assert.ok(Object.keys(payload.manual_apps[0]).every(key=>publicFields.has(key)));
  assert.ok(payload.sources.some(s=>s.id===provider));
  assert.ok(payload.groups.some(g=>g.name===group && g.members.includes(model)));
  assert.equal(payload.cost_intent,"free_then_subscription");
  await button(page,"检查刚导出的备份").click();
  await page.getByRole("status").filter({hasText:/备份检查通过.*1 个手工应用/}).waitFor();
  record("selective_export",{same_names:2,default_selected:2,selected:1,cancel_wrote_nothing:true,
    stale_budget_wrote_nothing:true,confirmed_daily_limit:4,weekly_limit:8,paused:true,archive_version:4,readback_succeeded:true,
    preview_and_archive_exclude_vendor_app_admin_keys_and_message_receipt:true});

  const emptyFile = path.join(src.home,"Downloads","settings-only.json");
  await field.fill(emptyFile);
  await button(picker,"全不选应用").click();
  await preview();
  assert.ok(!(await dialog.innerText()).includes(chosen) && !(await dialog.innerText()).includes(omitted));
  await button(dialog,"确认写入备份").click(); await dialog.waitFor({state:"hidden"});
  const empty = JSON.parse(fs.readFileSync(emptyFile,"utf8")).payload;
  assert.deepEqual(empty.manual_apps ?? [],[]);
  assert.deepEqual(empty.groups,payload.groups);
  assert.deepEqual(empty.sources,payload.sources);
  assert.equal(empty.cost_intent,payload.cost_intent);

  await openBackup(dest,"从归档恢复");
  await dest.getByLabel("要恢复的归档绝对路径").fill(file);
  await button(dest,"预览归档").click();
  const targetPreview = dest.getByRole("dialog",{name:"预览工作配置恢复"});
  const check = targetPreview.getByRole("region",{name:"手工应用重连预览"});
  await check.getByText(chosen,{exact:true}).waitFor();
  assert.equal(await check.getByRole("checkbox").count(),1);
  await button(targetPreview,"确认并暂存").click(); await button(dest,"继续确认恢复来源").click();
  await button(dest,"一次应用已确认的工作配置").click();
  const target = dest.getByRole("region",{name:"待重连的手工应用"});
  await target.getByText(chosen,{exact:true}).waitFor();
  const restored = await dst.admin("work-config");
  assert.deepEqual(restored.restored_manual_apps.map(a=>a.id),[chosen]);
  assert.equal(restored.restored_manual_apps[0].policy.daily_calls,4);
  assert.equal(restored.restored_manual_apps[0].policy.weekly_calls,8);
  assert.equal(restored.restored_manual_apps[0].paused,true);
  await target.getByText(/访问已暂停.*每周 8 次请求/).waitFor();
  assert.ok(restored.needs_cost_confirmation);
  assert.deepEqual((await dst.admin("client-connections")).connections,[]);
  const retainedHistory = await dst.admin("gateway?client_id="+chosen+"&limit=20");
  assert.equal(retainedHistory.history_status,"available");
  assert.deepEqual(retainedHistory.requests,[]);
  assert.equal((await dst.req("/v1/models",first.secret)).status,401);
  await shot(dest,"export-selection-restored");
  record("settings_only_and_partial_restore",{zero_apps_archive:true,retained_sources_and_groups:true,
    restored_selected_id:chosen,omitted_id_absent:true,original_key_on_target:401,automatic_key_issues:0,
    restored_weekly_limit:8,restored_paused:true,restored_request_history_count:0});
}
