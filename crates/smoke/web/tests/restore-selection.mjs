import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export async function verifyRestoreSelection({start, record, shot}) {
  const src = await start("selection-origin"), dst = await start("selection-destination");
  const p = dst.page;
  const button = (scope, name) => scope.getByRole("button", {name, exact:true});
  const grant = (host, id, name) => host.admin("client-connections", {id, name});
  const cap = async (host, id, calls) => {
    const route = "client-connections/" + id + "/budget";
    const current = await host.admin(route);
    return host.admin(route, {expected_revision:current.revision, policy:{...current.policy, daily_calls:calls}});
  };
  const intent = "selection-previous", kept = "selection-local", added = "selection-new";
  const skipped = "selection-skip", disabled = "selection-off", twin = "selection-twin";
  const expired = "selection-expired";
  const state = () => dst.admin("work-config");
  const issued = async () => (await dst.admin("client-connections")).connections.map(c=>c.id).sort();

  // Start the destination with one previously imported, unissued intent.
  await grant(src, intent, "旧电脑笔记");
  await cap(src, intent, 9);
  const seed = path.join(src.home, "Downloads", "first-backup.json");
  await src.admin("work-config/export", {path:seed});
  const first = await dst.admin("work-config/preview", {path:seed});
  const staged = await dst.admin("work-config/stage", {preview_id:first.preview_id});
  await dst.admin("work-config/promote", {restore_id:staged.restore_id, target_revision:staged.target_revision});
  assert.deepEqual((await state()).restored_manual_apps.map(a=>a.id), [intent]);
  assert.deepEqual(await issued(), []);

  await cap(src, intent, 3);
  await grant(src, kept, "归档版聊天"); await cap(src, kept, 2);
  await grant(src, added, "同名笔记"); await grant(src, skipped, "同名笔记");
  const off = await grant(src, disabled, "已停用助手");
  await src.admin("client-connections/"+disabled+"/disable", {expected_revision:off.connection.revision});
  // Backdate this single throwaway connection so the export contains a genuinely past deadline.
  await src.admin("client-connections",{id:expired, name:"临时笔记", lifetime_days:1});
  const dbFiles = fs.readdirSync(src.home, {recursive:true}).filter(file=>path.basename(file)==="ledger.sqlite");
  assert.equal(dbFiles.length,1);
  const db = fs.realpathSync(path.join(src.home,dbFiles[0]));
  assert.ok(db.startsWith(fs.realpathSync(src.home)+path.sep));
  const changes = execFileSync("/usr/bin/sqlite3",[db,
    "PRAGMA busy_timeout=5000; UPDATE client_connections SET expires_at=unixepoch()-1 WHERE id='selection-expired'; SELECT changes();"
  ],{encoding:"utf8"});
  assert.equal(changes.trim().split("\n").at(-1),"1");
  const local = await grant(dst, kept, "本机版聊天"); await cap(dst, kept, 7);
  await grant(dst, twin, "同名笔记");
  await src.authorize();
  const archive = path.join(src.home, "Downloads", "selected-apps.json");
  await src.admin("work-config/export", {path:archive});
  const before = await state();
  const originalIds = await issued();
  assert.equal(before.needs_cost_confirmation, false);
  await dst.open(); await button(p,"设置").click(); await p.locator("#settings-category-backup").click();
  const openImporter = async () => {
    await button(p,"从归档恢复").click();
    await p.getByLabel("要恢复的归档绝对路径").fill(archive);
  };
  const dialog = p.getByRole("dialog", {name:"预览工作配置恢复"});
  const list = dialog.getByRole("region", {name:"手工应用重连预览"});
  const row = id => list.locator("li").filter({has:p.getByText(id,{exact:true})});
  const openPreview = async (count=6) => {
    await button(p,"预览归档").click();
    await list.getByText(`本次带到本机 ${count} / ${count} 个应用。`,{exact:false}).waitFor();
  };
  const chooseNone = async () => {
    await button(list,"全不选应用").click();
    assert.equal(await list.locator("input:checked").count(), 0);
  };
  const applySelection = async expected => {
    await button(dialog,"确认并暂存").click();
    await dialog.waitFor({state:"hidden"});
    assert.deepEqual((await state()).pending.payload.manual_apps?.map(a=>a.id).sort() ?? [], [...expected].sort());
    await button(p,"继续确认恢复来源").click();
    await button(p,"一次应用已确认的工作配置").click();
    await p.getByText("当前阶段：工作配置已应用", {exact:true}).waitFor();
    assert.equal((await state()).pending, null);
  };
  await openImporter(); await openPreview();
  assert.equal(await list.locator("input:checked").count(), 6);
  await dialog.getByText(/本机当前费用策略/).waitFor();
  await dialog.getByText(/应用后费用策略/).waitFor();
  await row(intent).getByText(/沿用本机重连清单/).waitFor();
  await row(intent).getByText(/本机保护.*每天 9 次请求/).waitFor();
  await row(intent).getByText(/归档保护.*每天 3 次请求/).waitFor();
  await row(kept).getByText(/保留本机已签发连接/).waitFor();
  await row(kept).getByText(/本机保护.*本机版聊天.*每天 7 次请求/).waitFor();
  await row(kept).getByText(/归档保护.*每天 2 次请求/).waitFor();
  for (const id of [added, skipped]) {
    const hint = await row(id).getByText(/新增到重连清单/).innerText();
    assert.ok(hint.includes("本机另有同名应用") && hint.includes(twin));
  }
  await row(disabled).getByText(/无法签发新凭据/).waitFor();
  await row(expired).getByText(/无法签发新凭据/).waitFor();
  await row(kept).scrollIntoViewIfNeeded();
  await shot(p, "restore-protection-comparison");
  await chooseNone(); await button(list,"全选应用").click();
  assert.equal(await list.locator("input:checked").count(), 6);
  await row(skipped).getByRole("checkbox").uncheck();
  await button(dialog,"取消").click(); await dialog.waitFor({state:"hidden"});
  assert.deepEqual(await state(), before);
  assert.deepEqual(await issued(), originalIds);

  await openPreview();
  await cap(dst, kept, 8);
  await button(dialog,"确认并暂存").click();
  await dialog.getByRole("alert").filter({hasText:"请取消并重新预览"}).waitFor();
  assert.equal((await state()).pending, null);
  await button(dialog,"取消").click(); await dialog.waitFor({state:"hidden"});
  await cap(dst, kept, 7);
  await openPreview(); await chooseNone(); await applySelection([]);
  const none = await state();
  assert.equal(none.needs_cost_confirmation, true);
  assert.equal(none.effective_cost_intent, "confirmed_free_only");
  assert.deepEqual(none.restored_manual_apps, before.restored_manual_apps);
  assert.deepEqual(await issued(), originalIds);
  record("restore_no_apps", {default_selected:6, cancel_unchanged:true, selected:0,
    stale_local_protection_rejected:true, retained_prior_unissued_intent:true,
    other_settings_restored:true, subscription_needs_confirmation:true});

  await openImporter(); await openPreview(); await chooseNone();
  const selected = [kept,intent,added,disabled,expired];
  for (const id of selected) await row(id).getByRole("checkbox").check();
  assert.equal(await list.locator("input:checked").count(), 5);
  await shot(p, "restore-selected-apps");
  await applySelection(selected);
  const after = await state(), restored = after.restored_manual_apps;
  assert.ok(restored.some(a=>a.id===added) && !restored.some(a=>a.id===skipped));
  assert.equal(restored.find(a=>a.id===intent)?.policy.daily_calls, 9);
  assert.deepEqual(await issued(), originalIds);
  assert.equal((await dst.admin("client-connections/"+kept+"/budget")).policy.daily_calls, 7);
  assert.equal((await dst.req("/v1/models",local.secret)).status, 200);
  for (const id of [kept,skipped,disabled,expired]) {
    const refusal = await dst.req("/admin/work-config/reconnect-app",dst.session.admin_token,{
      app_id:id, target_revision:after.target_revision, confirm_fresh_usage:true,
    });
    assert.equal(refusal.status, 409);
  }
  const checklist = p.getByRole("region", {name:"待重连的手工应用"});
  await checklist.getByRole("button", {name:"核对并重连 同名笔记", exact:true}).waitFor();
  const localRow = checklist.locator("li").filter({has:p.getByText(kept,{exact:true})});
  assert.ok((await localRow.innerText()).includes("本机版聊天"));
  await localRow.getByText(/本机保护.*每天 7 次请求/).waitFor();
  assert.equal(await checklist.getByText(skipped,{exact:true}).count(), 0);
  assert.equal((await src.admin("client-connections/"+kept+"/budget")).policy.daily_calls, 2);
  record("restore_selected_apps", {archived_apps:6, selected:5, distinct_same_name_ids:true,
    source_cap:2, local_cap:7, previous_intent_cap:9, original_key_http:200,
    excluded_reconnection_http:409, disabled_reconnection_http:409, duplicate_issue_http:409,
    backdated_expiry_reconnection_http:409, actual_local_protection_displayed_after_restore:true,
    new_keys_issued:0, original_registry_unchanged:true});

  // Import two different apps from the same mixed-source archive in separate passes.
  const sourceSpec = id => ({id, base:"https://"+id+".invalid/v1", auth:"bearer", protocol:"chat",
    kind:"free_tier", models:[id+"-model"]});
  const active = "selection-active", paused = "selection-paused";
  await src.admin("providers",sourceSpec(active));
  await src.admin("providers",sourceSpec(paused));
  await src.admin("providers/"+paused+"/pause",{paused:true});
  await dst.admin("providers",{...sourceSpec(active),key:"disposable-fixture"});
  const batches = ["selection-batch-a","selection-batch-b"];
  for (const id of batches) await grant(src,id,"分批换机");
  assert.ok(!(await state()).restored_manual_apps.some(a=>batches.includes(a.id)));
  const mixed = path.join(src.home,"Downloads","mixed-sources.json");
  await src.admin("work-config/export",{path:mixed});
  const dormantRows = [];
  for (const [index,id] of batches.entries()) {
    await button(p,"从归档恢复").click();
    await p.getByLabel("要恢复的归档绝对路径").fill(mixed);
    await openPreview(8); await chooseNone(); await row(id).getByRole("checkbox").check();
    await button(dialog,"确认并暂存").click(); await dialog.waitFor({state:"hidden"});
    assert.deepEqual((await state()).pending.payload.manual_apps.map(a=>a.id),[id]);
    await button(p,"继续确认恢复来源").click();
    const sourcePanel = p.locator(".work-config-pending .detail-panel").filter({has:p.getByText(active,{exact:true})});
    await sourcePanel.getByRole("checkbox").check();
    await button(sourcePanel,"确认并绑定此来源").click();
    await button(p,"一次应用已确认的工作配置").click();
    await button(p,"查看休眠来源").click();
    const dormant = p.getByRole("region",{name:"尚未启用的休眠来源"});
    const entries = dormant.locator("p").filter({hasText:"保持休眠"});
    await entries.first().waitFor();
    dormantRows.push((await entries.allInnerTexts()).map(entry=>entry.split(" · ")[0]));
    const live = (await dst.admin("providers?sample=0")).providers.map(item=>item.id);
    assert.ok(live.includes(active) && !live.includes(paused));
    const imported = (await state()).restored_manual_apps.map(a=>a.id);
    assert.deepEqual(batches.filter(appId=>imported.includes(appId)),batches.slice(0,index+1));
    if (index===1) await shot(p,"restore-single-dormant-source");
    await button(dormant,"返回").click();
  }
  record("restore_dormant_sources",{distinct_app_passes:2,same_archive:true,
    dormant_ids_after_each_pass:dormantRows, dormant_source:paused, active_source:active,
    live_registry_has_active_and_excludes_paused:true});
  assert.deepEqual(dormantRows,[[paused],[paused]],"Dormant view after the first and second app selection");
}
