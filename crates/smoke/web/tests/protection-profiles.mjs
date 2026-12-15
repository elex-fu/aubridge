import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Use the real desktop ledger. Clipboard contents stay in this browser context.
export async function verifyProtectionProfiles({ start, btn, chat, record, shot, until }) {
  const host = await start("profile-workspace");
  const { page, admin } = host;
  const dialog = page.getByRole("dialog");
  const field = name => dialog.getByLabel(name, { exact:true });
  const button = name => btn(dialog, name);
  const writes = [], reads = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.pathname.startsWith("/admin/")) (request.method()==="POST" ? writes : reads).push(url.pathname);
  });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async t => { window.copiedProfile=t; } } });
    // Count distinct settings edited, independent of typing speed and keyboard layout.
    window.profileControls = new Set();
    document.addEventListener("input", e => {
      if (e.target.closest("fieldset.profile") && !e.target.closest(".profile-library")) window.profileControls.add(e.target);
    });
  });
  const countEdits = () => page.evaluate(() => window.profileControls.size);
  const create = async () => {
    await btn(page, "连接其他应用").click();
    await dialog.getByText("当前有可尝试的模型", {exact:true}).waitFor();
  };
  const close = async () => {
    await button("关闭").click();
    await dialog.waitFor({state:"hidden"});
  };
  const issue = async () => {
    const reply = page.waitForResponse(r => r.url().endsWith("/admin/client-connections") && r.request().method()==="POST");
    await button("创建应用访问凭据").click();
    const result = await reply;
    assert.equal(result.status(),201);
    const grant = await result.json();
    assert.equal(grant.connection.revision,1);
    await button("我已填入应用").waitFor();
    return grant;
  };
  const finish = async () => { await button("我已填入应用").click(); await close(); };
  const budget = grant => admin("client-connections/" + grant.connection.id + "/budget");
  const measure = () => dialog.locator(".modal-body").evaluate(el => ({
    body:el.scrollHeight, viewport:el.clientHeight, overflowX:el.scrollWidth-el.clientWidth,
    visibleInputs: Array.from(el.querySelectorAll("input,select,textarea")).filter(e=>e.getClientRects().length).length,
  }));
  const storage = () => page.evaluate(() => JSON.stringify(localStorage));
  await host.authorize();
  await page.setViewportSize({width:760,height:480});
  await host.open();
  await create();
  const unchanged = await storage();
  const small = await measure();
  assert.equal(small.body,small.viewport);
  assert.equal(small.overflowX,0);
  assert.equal(small.visibleInputs,1);
  assert.ok(await button("创建应用访问凭据").isDisabled());
  await button("Magpie").click();
  assert.equal(await field("应用名称").inputValue(),"Magpie");
  assert.deepEqual(writes,[]);
  await shot(page,"simple-ready");
  const simple = await issue();
  assert.equal(await dialog.getByRole("combobox",{name:"要填写的客户端"}).inputValue(),"magpie");
  assert.equal(simple.connection.expires_at ?? null,null);
  assert.equal(simple.connection.allowed_models ?? null,null);
  assert.equal((await budget(simple)).policy.daily_calls,null);
  assert.equal(await storage(),unchanged);
  assert.equal(host.count(),0);
  await finish();
  record("simple_ready",{window_size:[760,480],...small,chosen:"Magpie",edits:0,dispatches:0});

  const beforePanel = reads.length;
  await page.locator(".client-registry li").filter({hasText:"Magpie"}).getByRole("button",{name:/^查看连接/}).click();
  await dialog.getByText("应用连接设置",{exact:true}).waitFor();
  assert.equal(await dialog.getByRole("region",{name:"应用调用回执"}).count(),0);
  const extra = reads.slice(beforePanel).filter(url => /\/budget$|\/gateway$|\/routing\/preview$/.test(url));
  assert.deepEqual(extra,[]);
  await button("用量保护").click(); await button("设置用量保护").click();
  await field("每日请求次数上限").fill("3");
  await button("费用与模型").click();
  await button("修改模型范围").click();
  await field("只允许选定的具体模型").check();
  await field("sonnet").check();
  await button("用量保护").click();
  assert.equal(await field("每日请求次数上限").inputValue(),"3");
  await button("费用与模型").click();
  assert.ok(await field("sonnet").isChecked());
  await close();
  assert.equal((await budget(simple)).policy.daily_calls,null);
  record("detail_panels",{independent_drafts:2,background_detail_reads:extra.length,unsaved_changes_applied:false});

  await page.setViewportSize({width:1024,height:940});
  await create();
  await field("应用名称").fill("不应存入方案的名称");
  await button("自定义保护").click();
  await field("Key 有效期").selectOption("7");
  await field("领取时的填写说明").selectOption("anthropic");
  const policy = {daily_calls:4, weekly_calls:1, monthly_calls:12, daily_tokens:1000, weekly_tokens:10,
    monthly_tokens:2000, monthly_usd_alert:0.25, stop_at_tokens:false};
  for (const [period, calls, tokens] of [["日",4,1000],["周",1,10],["月",12,2000]]) {
    await field("签发时的每"+period+"请求次数上限").fill(String(calls));
    await field("每"+period+" token 暂停值").fill(String(tokens));
  }
  await field("每月 API 等值提醒（美元）").fill("0");
  assert.ok(await button("创建应用访问凭据").isDisabled());
  await field("每月 API 等值提醒（美元）").fill("0.25");
  await dialog.getByLabel(/设置 token 提醒值后/).uncheck();
  await button("费用与模型").click();
  await dialog.getByLabel(/此应用只用确认免费的模型/).check();
  await field("只允许选定的具体模型").check();
  await field("sonnet").check();
  const manual = await countEdits();
  assert.equal(manual,13);
  await button("收起自定义").click();
  await button("试用 1 天 · 每日 10 次 / 5,000 token").click();
  const review = dialog.locator(".profile-review");
  assert.match(await review.innerText(), /每周 1 次/);
  assert.match(await review.innerText(), /每日 4 次/);
  assert.match(await review.innerText(), /只用确认免费/);
  await button("撤销选择").click();
  await button("自定义保护").click();
  assert.equal(await field("Key 有效期").inputValue(),"7");
  assert.equal(await field("每周 token 提醒值").inputValue(),"10");
  await dialog.getByText("当前没有能接收消息的模型",{exact:true}).waitFor();
  await shot(page,"custom-profile");
  await button("方案管理").click();
  await field("方案名").fill("sk-test-invalid");
  await button("保存为本机方案").click();
  await dialog.getByText(/请输入 1 至 32 个字符/).waitFor();
  assert.equal(await storage(),unchanged);
  const plan = "研究 · 7 天";
  await field("方案名").fill(plan);
  await button("保存为本机方案").click();
  await dialog.getByText(/已保存到本机/).waitFor();
  await button("复制方案 JSON").click();
  const copied = await until(() => page.evaluate(()=>window.copiedProfile),"local profile export");
  const spec = JSON.parse(copied);
  assert.deepEqual(spec,{version:1,lifetime_days:7,free_only:true,allowed_models:["sonnet"],protocol:"anthropic",policy});
  const saved = await storage();
  for(const data of [copied,saved]) {
    assert.ok(![host.session.admin_token,simple.secret,host.session.endpoint,"不应存入方案的名称","abk1_"].some(s=>data.includes(s)));
  }
  await field("方案名").fill(plan);
  await button("保存为本机方案").click();
  await dialog.getByText(/方案名已使用/).waitFor();
  assert.equal(await storage(),saved);
  assert.equal(writes.length,1);
  await page.reload(); await create();
  await button("Cherry Studio").click();
  await field("本机方案").selectOption({label:plan});
  const reused = await countEdits();
  assert.equal(reused,1);
  assert.equal(await button("自定义保护").getAttribute("aria-expanded"),"false");
  await dialog.getByText("当前没有能接收消息的模型",{exact:true}).waitFor();
  await shot(page,"reused-profile");
  const restricted = await issue();
  assert.equal(restricted.connection.expires_at-restricted.connection.created_at,7*86400);
  assert.deepEqual(restricted.connection.allowed_models,["sonnet"]);
  assert.equal(restricted.connection.free_only,true);
  assert.deepEqual((await budget(restricted)).policy,policy);
  assert.equal(await dialog.getByRole("combobox",{name:"要填写的客户端"}).inputValue(),"anthropic");
  assert.equal((await chat(host,restricted.secret,"sonnet")).status,403);
  assert.equal(host.count(),0);
  await finish();
  record("named_profile",{distinct_controls_manual:manual,distinct_controls_reuse:reused,includes_name_and_issue:false,
    revision:1,days:7,initial_policy:policy,model:"sonnet",fee_denial:403,protocol:"anthropic",secrets_exported:false});

  await create();
  await field("应用名称").fill("按周控制");
  await button("自定义保护").click(); await button("方案管理").click(); await button("导入方案").click();
  assert.equal(await button("创建应用访问凭据").count(),0);
  assert.equal(await dialog.locator(".profile-route:visible,.profile-review:visible").count(),0);
  assert.ok(await dialog.getByRole("textbox",{name:"方案 JSON"}).evaluate(el=>document.activeElement===el));
  await page.keyboard.press("Escape");
  assert.equal(await field("应用名称").inputValue(),"按周控制");
  await button("导入方案").click();
  const preview = async json => { await dialog.getByRole("textbox",{name:"方案 JSON",exact:true}).fill(json); await button("预览方案").click(); };
  const example = readFileSync(new URL("../../../../examples/protection-profiles/free-week.json",import.meta.url),"utf8");
  await preview(example);
  const exampleSummary = dialog.getByRole("complementary",{name:"导入预览"});
  await exampleSummary.getByText(/只用确认免费.*每周 30 次.*20,000 token 暂停/).waitFor();
  await shot(page,"preview-example");
  const invalid = ["bad", ...[{...spec,version:2},{...spec,free_only:undefined},{...spec,api_key:"dummy"},
    {...spec,policy:{...policy,extra:1}},{...spec,policy:{...policy,weekly_calls:"1"}},
    {...spec,policy:{...policy,daily_calls:1.1}},{...spec,policy:{...policy,weekly_tokens:-1}},
    {...spec,policy:{...policy,monthly_usd_alert:1e10}}, {...spec,allowed_models:[]},
    {...spec,allowed_models:["sonnet","sonnet"]}, {...spec,protocol:"constructor"},
    {...spec,allowed_models:["abk1_dummy"]}].map(x => JSON.stringify(x))];
  for (const bad of invalid) {
    await preview(bad);
    await dialog.getByText(/无法读取方案/).waitFor();
    assert.equal(await button("应用到草稿").count(),0);
  }
  await preview(JSON.stringify({...spec,allowed_models:["not-available"]}));
  await dialog.getByText(/有模型已不可用/).waitFor();
  assert.equal(await button("应用到草稿").count(),0);
  await preview(copied);
  await button("应用到草稿").waitFor();
  await button("取消导入").click();
  await button("限额与有效期").click();
  assert.equal(await field("Key 有效期").inputValue(),"");
  await button("方案管理").click(); await button("导入方案").click();
  await preview(copied);
  await dialog.getByRole("textbox",{name:"方案 JSON",exact:true}).fill("changed after preview");
  assert.equal(await button("应用到草稿").count(),0);
  await preview(copied); await button("应用到草稿").click();
  assert.equal(writes.length,2);
  assert.equal(await storage(),saved);
  await button("费用与模型").click();
  await dialog.getByLabel(/此应用只用确认免费的模型/).uncheck();
  await button("限额与有效期").click();
  await field("领取时的填写说明").selectOption("responses");
  await button("收起自定义").click();
  await dialog.getByText("当前有可尝试的模型",{exact:true}).waitFor();
  await page.emulateMedia({colorScheme:"dark"});
  await page.setViewportSize({width:760,height:480});
  const compact = await measure();
  assert.equal(compact.overflowX,0);
  await shot(page,"custom-dark");
  const personal = await issue();
  assert.equal(await dialog.getByRole("combobox",{name:"要填写的客户端"}).inputValue(),"responses");
  assert.deepEqual((await budget(personal)).policy,policy);
  assert.equal((await budget(personal)).week.calls,0);
  assert.equal((await chat(host,personal.secret,"sonnet")).status,200);
  const denial = await chat(host,personal.secret,"sonnet");
  assert.equal(denial.status,429); assert.equal((await denial.json()).error.code,"client-call-limit");
  const after = await budget(personal);
  assert.equal(after.week.calls,1); assert.equal(after.week.tokens,16);
  assert.equal(after.block.retry_at,after.week.reset_at);
  assert.equal(host.count(),1);
  await finish();
  assert.equal((await admin("settings")).cost_intent,"free_then_subscription");
  assert.equal(await storage(),saved);
  assert.deepEqual(writes,Array(3).fill("/admin/client-connections"));
  record("profile_import",{preview_only:true,cancel_preserves_draft:true,free_week_example:true,invalid_refused:invalid.length,missing_model_refused:true,preview_and_apply_separate:true,
    post_count_per_issued_key:1,weekly_limit:[200,429],blocked_dispatches:0,weekly_usage:after.week.tokens,compact});

  await create(); await field("本机方案").selectOption({label:plan}); await button("自定义保护").click();
  await field("签发时的每周请求次数上限").fill("8");
  await button("方案管理").click();
  await button("更新「"+plan+"」").click();
  await button("取消更新").click();
  assert.equal(await storage(),saved);
  await button("更新「"+plan+"」").click();
  await button("确认更新方案").click();
  await dialog.getByText(/已更新本机方案/).waitFor();
  const updated = await storage();
  assert.notEqual(updated,saved);
  await close();
  await create(); await field("本机方案").selectOption({label:plan}); await button("自定义保护").click();
  assert.equal(await field("签发时的每周请求次数上限").inputValue(),"8");
  assert.deepEqual((await budget(restricted)).policy,policy);
  await button("方案管理").click();
  record("profile_update",{cancel_kept_plan:true,existing_weekly_calls:1,reused_weekly_calls:8});
  await button("删除「"+plan+"」").click();
  await button("取消删除").click();
  assert.equal(await storage(),updated);
  await page.evaluate(()=>localStorage.setItem("aubridge.protectionProfiles.v1","[]"));
  await button("删除「"+plan+"」").click(); await button("确认删除「"+plan+"」").click();
  await dialog.getByText(/方案列表已变化/).waitFor();
  assert.equal(await page.evaluate(()=>localStorage.getItem("aubridge.protectionProfiles.v1")),"[]");
  await page.evaluate(old=>localStorage.setItem("aubridge.protectionProfiles.v1",JSON.parse(old)["aubridge.protectionProfiles.v1"]),updated);
  await button("确认删除「"+plan+"」").click();
  assert.equal(await field("本机方案").count(),0);
  assert.ok(!(await storage()).includes(plan));
  assert.deepEqual((await budget(restricted)).policy,policy);
  assert.equal((await host.req("/v1/models",restricted.secret)).status,200);
  await close();
  await page.evaluate(()=>localStorage.setItem("aubridge.protectionProfiles.v1","bad"));
  await create(); await button("Magpie").click(); await button("自定义保护").click();
  await button("方案管理").click();
  await dialog.getByText(/无法读取本机方案/).waitFor();
  assert.ok(await button("创建应用访问凭据").isEnabled());
  assert.equal(writes.length,3);
  record("profile_removal",{stale_write_refused:true,cancel_kept_plan:true,active_grant_preserved:true,corrupt_library_isolated:true});
}
