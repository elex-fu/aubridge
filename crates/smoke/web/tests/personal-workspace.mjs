import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// Uses the desktop's actual private gateway. Only the OS clipboard is replaced.
export async function verifyPersonalWorkspace({ start, btn, record, shot, chat, until }) {
  const host = await start("personal-workspace");
  const {page, admin, session} = host;
  await page.addInitScript(() => {
    Object.defineProperty(navigator,"clipboard",{value:{writeText:async text=>{window.templateCopy=text;}}});
  });
  const dialog = page.getByRole("dialog");
  const card = name => page.locator(".client-registry > li").filter({has:page.getByText(name,{exact:true})});
  const openCreate = async name => {
    await btn(page,"连接其他应用").click();
    await dialog.getByLabel("应用名称").fill(name);
  };
  const issue = async () => {
    const response = page.waitForResponse(r=>r.request().method()==="POST" && r.url().endsWith("/admin/client-connections"));
    await btn(dialog,"创建应用访问凭据").click();
    const r = await response;
    assert.equal(r.status(),201);
    const grant = await r.json();
    await btn(dialog,"我已填入应用").waitFor();
    return grant;
  };
  const finish = async () => {
    await btn(dialog,"我已填入应用").click();
    await btn(dialog,"关闭").click();
    await dialog.waitFor({state:"hidden"});
  };
  const fit = async name => {
    const rect = await page.locator(".app-main").evaluate(el=>({width:el.scrollWidth-el.clientWidth,scroll:el.scrollHeight-el.clientHeight}));
    assert.ok(rect.width<=1, name+" should fit horizontally"); return rect;
  };
  const homeReady = text=>page.locator(".installed-agents").getByText(text,{exact:true}).waitFor();
  await page.setViewportSize({width:760,height:480});
  let snapshotReads = 0, cliReads = 0, scans = 0;
  page.on("request", r=>{
    const path = new URL(r.url()).pathname;
    if (path==="/admin/agents/installed") scans++;
    if (path==="/admin/agents" || path.endsWith("/discovery")) cliReads++;
    if (path==="/admin/dashboard") snapshotReads++;
  });
  await host.open();
  await homeReady("选择账号或厂商 Key");
  assert.equal((await fit("welcome")).scroll,0);
  assert.equal(await page.locator(".agent-card:visible").count(),0);
  assert.equal(cliReads,0);assert.equal(snapshotReads,0);
  assert.equal(await page.locator(".app-nav button").count(),6);
  await shot(page,"welcome-compact");
  assert.ok(scans>0);
  assert.ok(!fs.existsSync(path.join(host.home,".claude/settings.json")));
  const overview=page.getByRole("region",{name:"用量概览"});
  await btn(overview,"本月").click();
  await btn(overview,"复制用量").click();
  await until(()=>page.evaluate(()=>window.templateCopy?.includes("本月用量")),"copy monthly usage");
  assert.match(await page.evaluate(()=>window.templateCopy),/请求次数 0 · Token 数 0 · 成功率 暂无请求/);
  assert.equal(snapshotReads,0);
  await btn(page,"设置").click();
  assert.equal(await btn(page,"计价设置").count(),0);
  await btn(page,"应用").click();
  await homeReady("选择账号或厂商 Key");
  await btn(page,"选择账号或厂商 Key").click();
  await page.getByLabel("查找厂商").waitFor();
  const directory = await fit("source picker");
  assert.equal(directory.scroll,0,"all six presets and custom choice fit");
  await shot(page,"source-picker-compact");
  await page.getByLabel("查找厂商").fill("glm");
  await btn(page,"智谱 GLM").waitFor();
  await admin("providers/claude-cli/pause",{paused:false});
  await btn(page,"返回应用连接").click();
  await homeReady("选择使用范围");
  await btn(page,"连接其他应用").click();
  const costBox=dialog.getByRole("radio",{name:"只用确认免费",exact:true});
  await costBox.waitFor();
  assert.ok(await costBox.evaluate(el=>{
    const frame=el.closest(".modal-body").getBoundingClientRect(), radio=el.getBoundingClientRect();
    return radio.top>=frame.top && radio.bottom<=frame.bottom;
  }),"first cost decision is in view");
  await shot(page,"cost-step");
  await btn(dialog,"关闭").click();
  await host.authorize();
  await page.reload(); await homeReady("确认代理 Claude Code");
  await btn(page,"代理").click(); await btn(page,"暂停新请求").click(); await btn(page,"恢复新请求").waitFor();
  await btn(page,"应用").click(); await btn(page,"前往代理恢复").click();
  await btn(page,"恢复新请求").click(); await btn(page,"暂停新请求").waitFor();
  await btn(page,"应用").click();
  await btn(page,"命令行工具").click();await page.locator(".agent-card").first().waitFor();
  assert.equal(await btn(page,"应用").getAttribute("aria-current"),"page");
  await btn(page,"返回应用连接").click(); await homeReady("确认代理 Claude Code");
  assert.equal(host.count(),0);
  record("welcome",{compact:[760,480],steps:["source","cost","issue"],picker_fits:true,cost_in_view:true,paused_recovery:true,cli_separate:true,read_only_scan:true,initial_cli_and_dashboard_reads:0,usage_instead_of_savings:true,dispatches:0});

  await page.setViewportSize({width:1060,height:720});
  await openCreate("受保护的应用");
  const trial = btn(dialog,"试用 1 天 · 每日 10 次 / 5,000 token");
  await trial.click(); await btn(dialog,"自定义保护").click();
  const tokenCap = dialog.getByLabel("每日 token 暂停值");
  assert.equal(await tokenCap.inputValue(),"5000");
  assert.equal(await dialog.getByLabel("签发时的每日请求次数上限").inputValue(),"10");
  assert.equal(await dialog.getByLabel("Key 有效期").inputValue(),"1");
  await tokenCap.fill("1000000000001");assert.ok(await btn(dialog,"创建应用访问凭据").isDisabled());
  const invalid=await host.req("/admin/client-connections",session.admin_token,
    {id:"invalid-limit",name:"无效",initial_daily_token_limit:1000000000001});
  assert.equal(invalid.status,400);
  assert.equal((await admin("client-connections")).connections.length,0);
  await tokenCap.fill("15");
  await dialog.getByText("当前有可尝试的模型",{exact:true}).waitFor();
  await btn(dialog,"费用与模型").click();
  const free = dialog.getByLabel(/此应用只用确认免费的模型/);
  await free.check();
  await dialog.getByText("当前没有能接收消息的模型",{exact:true}).waitFor();
  await btn(dialog,"添加或查看来源").click();
  await btn(page,"返回应用连接").click();
  assert.ok(await free.isChecked());assert.equal(await tokenCap.inputValue(),"15");
  await dialog.getByText("当前没有能接收消息的模型",{exact:true}).waitFor();
  await shot(page,"first-free-only");
  const restricted = await issue();
  assert.equal(restricted.connection.free_only,true);
  assert.equal(restricted.connection.revision,1);
  assert.equal((await host.req("/v1/models",restricted.secret)).status,200);
  const denied = await chat(host,restricted.secret,"sonnet");
  assert.equal(denied.status,403);assert.equal((await denied.json()).error.code,"cost-client-free-only");
  assert.equal(host.count(),0);
  await dialog.locator(".first-message").filter({hasText:"收到回执"}).waitFor();
  await finish();
  assert.equal((await admin("settings")).cost_intent,"free_then_subscription");
  record("first_free_only",{preview_denied:true,stored_at_revision:1,http:403,reason:"cost-client-free-only",dispatches:0,global_preserved:true,draft_preserved:true});

  const other=await admin("client-connections",{id:"same-name",name:"我的客户端"});
  await openCreate("我的客户端");
  await trial.click(); await btn(dialog,"自定义保护").click(); await tokenCap.fill("15");
  await btn(dialog,"费用与模型").click();
  await dialog.getByLabel("只允许选定的具体模型").check();
  await dialog.getByLabel("sonnet",{exact:true}).check();
  await dialog.getByText("当前有可尝试的模型",{exact:true}).waitFor();
  const limited = await issue();
  const id = limited.connection.id;
  assert.deepEqual(limited.connection.allowed_models,["sonnet"]);
  assert.equal(limited.connection.expires_at-limited.connection.created_at,86400);
  const policy = (await admin("client-connections/"+id+"/budget")).policy;
  assert.equal(policy.daily_calls,10);assert.equal(policy.daily_tokens,15);assert.equal(policy.stop_at_tokens,true);
  const picker = dialog.getByLabel("要填写的客户端");
  const templates = [];
  for (const [value,base,path,auth] of [["magpie","/v1","/chat/completions","Authorization: Bearer"],["responses","/v1","/responses","Authorization: Bearer"],["anthropic","","/v1/messages","x-api-key"],["gemini","/v1beta","/models/sonnet:generateContent","x-goog-api-key"]]) {
    await picker.selectOption(value);
    const endpoint = session.endpoint+base;
    await dialog.locator(".client-field").getByText(endpoint,{exact:true}).waitFor();
    await btn(dialog,"复制配置说明（不含 Key）").click();
    const text=await page.evaluate(()=>window.templateCopy);
    assert.ok(text.includes("Base URL: "+endpoint+"\n") && text.includes("POST "+endpoint+path));
    assert.ok(text.includes(auth) && text.includes("sonnet"));
    assert.ok(![restricted.secret,limited.secret,other.secret,session.admin_token].some(secret=>text.includes(secret)));
    if (value==="responses") assert.ok(text.includes('{"stream":true,"store":false}'));
    templates.push({value,base,path,auth});
  }
  await dialog.getByText("连接示例（不含 Key）",{exact:true}).click();
  const examples=dialog.locator(".connection-examples");
  assert.equal(await examples.getByLabel("示例接口").inputValue(),"gemini");
  for (const language of ["curl","python"]) {
    await examples.getByLabel("示例语言").selectOption(language);
    await btn(examples,"复制示例（不含 Key）").click();
    const code=await page.evaluate(()=>window.templateCopy);
    assert.ok(code.includes("AUBRIDGE_API_KEY") && code.includes("/v1beta/models/sonnet:generateContent"));
    assert.ok(![restricted.secret,limited.secret,other.secret,session.admin_token].some(secret=>code.includes(secret)));
  }
  await dialog.getByText("连接示例（不含 Key）",{exact:true}).click();
  assert.equal(host.count(),0);
  await btn(dialog,"检查本机凭据").click();await dialog.getByText(/本机网关已接受/).waitFor();
  assert.equal((await chat(host,other.secret,"sonnet")).status,200);
  await delay(2200);
  await dialog.locator(".first-message").filter({hasText:"等待这份应用"}).waitFor();
  assert.equal(host.count(),1);
  await shot(page,"protocol-handoff");
  const first=await chat(host,limited.secret,"sonnet");
  assert.equal(first.status,200);assert.equal((await first.json()).choices[0].message.content,"HELLO");
  const request=first.headers.get("x-aubridge-request-id");
  await dialog.locator(".first-message").filter({hasText:"已收到成功回执"}).waitFor();
  await shot(page,"first-receipt");
  await btn(dialog,"我已填入应用").click();
  await dialog.getByRole("region",{name:"本次调用详情"}).getByText(request,{exact:true}).waitFor();
  await dialog.getByRole("region",{name:"本次调用详情"}).getByRole("heading",{name:"本次用量"}).waitFor();
  await until(async()=>btn(dialog,"调用回执").getAttribute("aria-current").then(x=>x==="location"),"receipt section selected");
  const shown = await dialog.locator(".client-detail h4").first().evaluate(el=>{
    const frame=el.closest(".modal-body").getBoundingClientRect(), title=el.getBoundingClientRect();
    return title.top>=frame.top-1 && title.bottom<frame.top+frame.height/2;
  });
  assert.ok(shown,"receipt summary should open in view without manual scrolling");
  assert.ok(!(await dialog.innerText()).includes(limited.secret));
  for (const label of ["用量保护","连接与 Key","费用与模型","调用回执"]) {
    await btn(dialog,label).click();
    assert.ok(await dialog.evaluate(el=>el.contains(document.activeElement)&&document.activeElement.tagName!=="BUTTON"));
  }
  await btn(dialog,"关闭").click();
  const second=await chat(host,limited.secret,"sonnet");
  assert.equal(second.status,429);assert.equal((await second.json()).error.code,"client-token-limit");
  assert.equal(host.count(),2);
  const actual = await admin("client-connections/"+id+"/budget");
  assert.equal(actual.day.calls,1);assert.equal(actual.day.tokens,16);
  record("first_token_stop",{daily_tokens:15,daily_calls:10,invalid_refused:400,first:200,tokens:16,next:429,charged_calls:1,model_scope:"sonnet",lifetime_days:1});
  record("protocol_handoff",{templates,clipboard:"in-memory only",no_keys:true,model_lookup_and_same_name_ignored:true,matched_new_request:true,selected_receipt_visible:true,jumps:4});

  const noStream = await host.req("/v1/responses",other.secret,{model:"sonnet",input:"Reply HELLO."});
  assert.equal(noStream.status,400);assert.equal(host.count(),2);
  for (const [route,header,body] of [
    ["/v1/messages",{"x-api-key":other.secret},{model:"sonnet",messages:[{role:"user",content:"Reply HELLO."}],max_tokens:24}],
    ["/v1/responses",{Authorization:"Bearer "+other.secret},{model:"sonnet",input:"Reply HELLO.",stream:true,store:false,max_output_tokens:24}],
  ]) {
    const r=await fetch(session.endpoint+route,{method:"POST",headers:{"Content-Type":"application/json",...header},body:JSON.stringify(body),signal:AbortSignal.timeout(15000)});
    assert.equal(r.status,200,route);const reply=await r.text();assert.ok(reply.includes("HELLO"),route);
    if(route==="/v1/responses") assert.ok(reply.includes("response.completed"));
  }
  assert.equal(host.count(),4);
  record("gateway_protocols",{chat:200,responses_stream:200,responses_without_stream:400,messages:200,all_replies:"HELLO"});
  await admin("client-connections",{id:"pending-test",name:"待接入",lifetime_days:1});
  await until(async()=> (await admin("client-connections?calendar=true")).calendar_usage.today.find(row=>row.id==="same-name")?.ok===3,"calendar settled");
  const aggregate = (await admin("client-connections?calendar=true")).calendar_usage.today.find(row=>row.id==="same-name");
  record("receipt_counts",{total:aggregate.requests,ok:aggregate.ok,upstream_messages:3});
  assert.equal(aggregate.requests,4);assert.equal(aggregate.ok,3);
  await page.reload();await card("待接入").waitFor();
  const range=page.getByLabel("显示范围");
  await range.selectOption("issues");
  assert.equal(await page.locator(".client-registry>li").count(),3);
  await range.selectOption("pending");assert.equal(await page.locator(".client-registry>li").count(),1);
  await card("待接入").waitFor();
  await range.selectOption("soon");assert.equal(await page.locator(".client-registry>li").count(),3);
  await range.selectOption("failed");await card("受保护的应用").waitFor();
  assert.equal(await page.locator(".client-registry>li").count(),2);
  await page.getByText("日暂停值 16 / 15 token",{exact:true}).waitFor();
  await btn(page,"清除筛选").click();
  await page.getByLabel("连接排序").selectOption("usage");
  const firstRow=page.locator(".client-registry>li").first();
  await firstRow.getByText(/今日 4 次/).waitFor();
  await firstRow.getByRole("button",{name:/用量明细/}).click();
  await firstRow.getByRole("group",{name:"今日",exact:true}).getByText("4 次回执 · 3 次成功").waitFor();
  await firstRow.getByRole("button",{name:/收起用量/}).click();
  await page.emulateMedia({colorScheme:"dark"});
  await page.setViewportSize({width:800,height:480});
  await fit("compact home");
  const count=await page.locator(".client-registry>li").evaluateAll(els=>els.filter(el=>el.getBoundingClientRect().bottom<=innerHeight).length);
  assert.ok(count>=2);
  await shot(page,"home-dark");
  await page.emulateMedia({colorScheme:"light"});
  await shot(page,"home-compact");
  record("attention_and_usage",{issues:3,pending:1,soon:3,failed:2,token_meter:true,usage_sort:true,full_compact_rows:count,appearances:2,extra_dispatches:host.count()-4});
  assert.equal(host.count(),4);
}
