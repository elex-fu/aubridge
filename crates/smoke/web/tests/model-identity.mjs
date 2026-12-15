// A real loopback directory, app-scoped gateway requests and the compiled UI.
// No hosted provider, real credential, profile, personal chat or paid probe.
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { corpus, targets, uncertain, absent } from "./model-identity-cases.mjs";
import * as stress from "./model-identity-stress.mjs";

export async function verifyModelIdentity({start, btn, record, shot, chat, until}) {
  const host = await start("model-identity");
  const {page, admin} = host;
  await host.authorize();
  const vector = "text-embedding-3-small";
  const shared = "sample/spark-1.2", lone = "sample/lantern-1.0", missing = "sample/absent";
  let reads = 0, unexpected = 0;
  const server = http.createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    const reply = body => { reads++; res.end(JSON.stringify(body)); };
    if (req.method === "GET" && req.url === "/large/models" && req.headers.authorization === "Bearer directory-fixture") {
      return reply({data:stress.corpus});
    }
    if (req.method === "GET" && req.url === "/v1/models" && req.headers["x-api-key"] === "directory-fixture") {
      return reply({data:corpus.slice(0,25), has_more:true, last_id:"row/25"});
    }
    if (req.method === "GET" && req.url === "/v1/models?after=row%2F25" && req.headers["x-api-key"] === "directory-fixture") {
      return reply({models:corpus.slice(25), has_more:false});
    }
    if (req.method === "GET" && /^\/(left|right)\/v1\/models$/.test(req.url) &&
        req.headers.authorization === "Bearer directory-fixture") {
      const left = req.url.startsWith("/left/");
      return reply({data:[{id:shared, display_name:left?"星火甲":"星火乙", capabilities:{tools:{supported:left}}, context_length:left?32768:8192},
        ...(left ? [{id:vector},{id:lone, display_name:"纸灯", capabilities:{image_input:true},contextWindow:"4096"}] : [])]});
    }
    unexpected++;
    res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const base = "http://127.0.0.1:" + server.address().port;
  const fits = async () => assert.ok(await page.evaluate(() =>
    [document.documentElement, ...document.querySelectorAll(".app-main, .model-finder, .model-info .modal-body")]
      .every(el => el.scrollWidth <= el.clientWidth + 1)), "window must fit horizontally");
  try {
    await host.open();
    await btn(page, "模型源").click();
    await btn(page, "添加模型源").click();
    await btn(page, "手动添加自定义来源").click();
    const form = page.getByRole("form",{name:"添加模型源"});
    await form.getByLabel("上游协议",{exact:true}).selectOption("anthropic");
    await form.getByLabel("上游地址",{exact:true}).fill(base);
    await form.getByLabel("API Key",{exact:true}).fill("directory-fixture");
    await btn(form, "读取模型目录").click();
    const search = form.getByLabel("搜索目录模型");
    const choices = form.locator(".draft-model-options input[type=checkbox]");
    const ids = () => choices.evaluateAll(nodes => nodes.map(n => n.getAttribute("aria-label")));
    await search.waitFor();
    assert.equal(reads,2);
    assert.equal(await choices.count(),40);
    await btn(form,"显示更多模型").click();
    assert.equal(await choices.count(),corpus.length);
    for (const [,q,target] of targets) {
      await search.fill(q);
      assert.equal((await ids())[0],target,q);
    }
    for (const [q, expected] of uncertain) {
      await search.fill(q);
      const results = await ids();
      assert.ok(expected.every(id => results.includes(id)),q);
      assert.ok(await form.getByText(/有多个相近结果/).isVisible());
      assert.equal(await choices.evaluateAll(nodes=>nodes.some(node=>node.checked)),false);
    }
    for (const q of absent) { await search.fill(q); assert.deepEqual(await ids(),[],q); }
    const input = form.getByLabel("模型 ID",{exact:true});
    assert.equal(await input.inputValue(),"");
    await search.fill("rerank-v3.5");
    await form.getByText(/可能用于结果重排/).waitFor();
    await search.fill(vector);
    await form.getByText(/可能用于文本向量/).waitFor();
    await choices.first().check();
    await search.fill("Claude Sonnet 4.5");
    await form.getByText(/1 个已填 ID/).waitFor();
    assert.equal(await form.locator(".draft-model-options .model-use").count(),0);
    await search.fill(vector);
    await choices.first().uncheck();
    assert.equal(await input.inputValue(),"");
    await search.fill("Claude Sonnet 4.5");
    await choices.first().check();
    await search.fill("中文写作");
    await choices.first().check();
    await btn(form,"只看已选 · 2").click();
    assert.equal(await choices.count(),2);
    assert.equal(await input.inputValue(),"anthropic/claude-sonnet-4-5, 早春/写作-标准");
    assert.equal(host.count(),0);
    assert.equal(unexpected,0);
    assert.ok(!(await admin("providers?sample=0")).providers.some(p=>p.base === base));
    record("catalog_search",{typed:targets.length, conflicts:uncertain.length, misses:absent.length, pages:reads, auto_selected:0,
      reviewed:2, unexpected_requests:unexpected, model_calls:host.count()});

    await form.getByLabel("上游协议",{exact:true}).selectOption("responses");
    await form.getByLabel("上游地址",{exact:true}).fill(base+"/large");
    await btn(form,"读取模型目录").click();
    await search.waitFor();
    for (const [,q,target] of stress.targets) {
      await search.fill(q);
      assert.equal((await ids())[0],target,q);
    }
    for (const [q, expected] of stress.uncertain) {
      await search.fill(q);
      assert.deepEqual((await ids()).sort(),[...expected].sort(),q);
    }
    for (const q of stress.absent) { await search.fill(q); assert.deepEqual(await ids(),[],q); }
    assert.equal(await input.inputValue(),"anthropic/claude-sonnet-4-5, 早春/写作-标准");
    record("catalog_stress",{models:stress.corpus.length,queries:stress.targets.length,conflicts:stress.uncertain.length,misses:stress.absent.length});
    for (const id of ["left","right"]) {
      await admin("providers",{id, protocol:"chat", kind:"subscription", base:base+"/"+id+"/v1", key:"directory-fixture",
        models:id==="left"?[shared,lone,missing,vector]:[shared]});
      const catalog = await admin("providers/"+id+"/catalog",{});
      assert.ok(catalog.fetched_at && !catalog.stale && !catalog.issue);
    }
    await host.open();
    await btn(page,"模型").click();
    const finder = page.getByRole("region",{name:"查找模型"});
    const query = finder.getByLabel("查找模型名或 ID");
    const list = finder.locator("[data-model]");
    const filter = finder.getByLabel("筛选模型");
    await query.waitFor();
    await fits();
    await shot(page,"model-finder");
    assert.equal(await finder.locator("[data-model='sample/absent']").count(),0);
    await finder.getByRole("button",{name:/显示另外 .* 个未就绪模型/}).click();
    assert.equal(await finder.locator("[data-model='sample/absent']").count(),1);
    await btn(finder,"收起未就绪模型").click();
    await query.fill(missing);
    assert.equal(await list.getAttribute("data-model"),missing);
    await query.fill(vector);
    await finder.getByText("可能用于文本向量",{exact:true}).waitFor();
    await btn(finder,"查看模型 "+vector).click();
    await page.getByRole("dialog").getByText(/本机预览无法证明它支持聊天/).waitFor();
    await page.keyboard.press("Escape");
    await query.fill("纸灯");
    assert.equal(await list.count(),1);
    assert.equal(await list.getAttribute("data-model"),lone);
    await page.context().grantPermissions(["clipboard-read","clipboard-write","local-network-access"],{origin:new URL(page.url()).origin});
    await btn(finder, "复制 ID "+lone).click();
    await finder.getByText("已复制",{exact:true}).waitFor();
    assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),lone);
    await query.fill("spark 1.2");
    await finder.getByText("来源信息不一致").waitFor();
    await btn(finder,"查看模型 "+shared).click();
    const dialog=page.getByRole("dialog");
    for (const label of ["星火甲","星火乙","32,768","8,192","不支持"]) await dialog.getByText(label,{exact:true}).waitFor();
    await dialog.getByText("当前没有能接收消息的模型").waitFor();
    await dialog.getByLabel("需要工具调用").check();
    await dialog.getByText("当前没有能接收消息的模型").waitFor();
    await shot(page,"model-sources");
    await page.keyboard.press("Escape");
    await query.fill("sample/");
    await filter.selectOption({label:"支持图片"});
    assert.deepEqual(await list.evaluateAll(nodes=>nodes.map(n=>n.dataset.model)),[lone]);
    await filter.selectOption({label:"需要核对"});
    await finder.getByText("目录未列出",{exact:true}).waitFor();
    assert.equal(await list.count(),2);
    await page.setViewportSize({width:760,height:480});
    await page.emulateMedia({colorScheme:"dark"});
    await fits();
    await shot(page,"model-finder-dark");
    await page.emulateMedia({colorScheme:"light"});
    await btn(page,"分组与规则").click();
    await btn(page,"新建分组").click();
    const group=page.getByRole("form",{name:"模型分组"});
    await group.getByLabel("对外名").fill("my-writing");
    await group.getByLabel("查找分组成员").fill("lantern 1.0");
    await group.getByRole("checkbox",{name:lone,exact:true}).check();
    await btn(group,"保存分组").click();
    await page.getByLabel("my-writing 的规则",{exact:true}).waitFor();
    await btn(page,"查找模型").click();
    await btn(finder,"查看模型 my-writing").click();
    await dialog.getByText(/此名称使用自定义分组/).waitFor();
    await btn(dialog,"关闭").click();
    assert.equal(host.count(),0);
    assert.equal(unexpected,0);
    assert.equal(reads,5);
    record("model_finder",{copy_exact_id:true, conflict:true, missing:true, capability_filter:true, route_preview:true,
      saved_group:true, search_hidden_ids:true, advisory_only:true, lookup_dispatches:0, widths:[1050,760], appearances:["light","dark"]});

    const grant = await admin("client-connections",{id:"model-app", name:"回执核对应用",allowed_models:["sonnet"]});
    const scenarios=[
      ["", "reported","来源回报与网关发送一致"],
      ["test-snapshot","reported","来源回报的 ID 与发送值不同"],
      ["test-no-model","requested","来源未回报模型"]
    ];
    const receipts=[];
    for (const [mode,evidence,label] of scenarios) {
      const marker = mode && path.join(host.home,mode);
      if (marker) fs.writeFileSync(marker,"");
      const r=await chat(host,grant.secret,"sonnet");
      await r.arrayBuffer();
      assert.equal(r.status,200,mode);
      if (marker) fs.unlinkSync(marker);
      const request = r.headers.get("x-aubridge-request-id");
      const row = await until(async()=> (await admin("gateway?client_id=model-app&request_id="+request)).requests?.[0],"model receipt");
      const chosen=row.attempts.filter(a=>a.chosen);
      assert.equal(chosen.length,1);
      assert.equal(chosen[0].model_evidence,evidence);
      assert.equal(chosen[0].requested_model,"sonnet");
      assert.equal(chosen[0].model,mode==="test-snapshot"?"sonnet-20250929":"sonnet");
      receipts.push([request,label]);
    }
    const denied=await chat(host,grant.secret,"ＳＯＮＮＥＴ");
    assert.equal(denied.status,403);
    assert.equal(host.count(),3);
    await page.setViewportSize({width:1050,height:800});
    await host.open();
    const card=page.locator(".client-registry li").filter({hasText:"回执核对应用"});
    await card.getByRole("button",{name:/^查看连接/}).click();
    await btn(dialog,"连接与 Key").click();
    await btn(dialog,"核对原应用设置").click();
    await dialog.getByLabel("原应用的 API 地址",{exact:true}).fill(host.session.endpoint+"/v1");
    await dialog.getByLabel("原应用的模型 ID",{exact:true}).fill("ＳＯＮＮＥＴ");
    await dialog.getByLabel("原应用的 API Key",{exact:true}).fill(grant.secret);
    await btn(dialog,"开始核对").click();
    await btn(dialog,"复制候选 sonnet").waitFor();
    await btn(dialog,"收起设置核对").click();
    await btn(dialog,"调用回执").click();
    for (const [request,label] of receipts) {
      await dialog.getByLabel("按请求 ID 查找").fill(request);
      await btn(dialog,"查找").click();
      const detail=dialog.getByRole("region",{name:"本次调用详情"});
      await detail.getByText(request,{exact:true}).waitFor();
      await detail.getByRole("region",{name:"模型核对"}).getByText(label,{exact:true}).waitFor();
    }
    await shot(page,"model-receipt");
    assert.equal(host.count(),3);
    record("model_receipts",{matching:true,snapshot:true,missing:true, scoped_suggestion:true,
      variant_denied:denied.status, offline_dispatches:host.count()});
  } catch(error) {
    await shot(page,"invalid-model-step");
    throw error;
  } finally {
    server.closeAllConnections();
    server.close();
  }
}
