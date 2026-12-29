import assert from "node:assert/strict";

export async function verifyVerificationRecovery({start,btn,record,shot,chat}) {
  const h=await start("verification-recovery");
  await h.authorize();
  const {page,admin}=h;
  const existing=await admin("client-connections",{id:"lost-check",name:"验证回执恢复",allowed_models:["sonnet"]});
  await page.addInitScript(()=>{
    Object.defineProperty(navigator,"clipboard",{value:{writeText:async text=>{window.copiedValue=text;}}});
    const original=window.fetch;
    window.fetch=async(...args)=>{
      const response=await original(...args);
      if(String(args[0]).endsWith("/v1/aubridge/verify-model")&&window.loseVerification){
        window.loseVerification=false;
        await response.arrayBuffer();
        throw new TypeError("synthetic response loss after dispatch");
      }
      return response;
    };
  });
  await h.open();
  const d=page.getByRole("dialog"), pane=d.getByRole("region",{name:"为此应用推荐"});
  const errors=[];page.on("pageerror",e=>errors.push(e.name));
  const loseReply=async(key)=>{
    await page.evaluate(()=>{window.loseVerification=true;});
    await btn(pane,"预览验证").click();
    await pane.getByRole("checkbox").check();
    if(key)await pane.locator("input[type=password]").fill(key);
    const posted=page.waitForResponse(r=>r.request().method()==="POST"&&r.url().endsWith("/v1/aubridge/verify-model"));
    await btn(pane,"确认验证 1 次").click();
    const response=await posted;
    assert.equal(response.status(),200);
    await pane.getByText(/尚未确认结果.*避免重复验证/).waitFor();
    assert.equal(await btn(pane,"等待原应用消息").count(),0);
    assert.equal(await btn(pane,"查看本次验证回执").count(),0);
    await btn(pane,"查看已有回执").click();
    const id=response.headers()["x-aubridge-request-id"];
    await d.getByRole("button",{name:new RegExp(id)}).click();
    await d.getByRole("region",{name:"本次调用详情"}).getByText(id,{exact:true}).waitFor();
  };
  await page.locator(".client-registry li").filter({hasText:"验证回执恢复"}).getByRole("button",{name:/^查看连接/}).click();
  await btn(d,"连接与 Key").click();
  await loseReply(existing.secret);
  assert.equal(h.count(),1,"history navigation must not repeat verification");
  await btn(d,"关闭").click();
  assert.equal((await chat(h,existing.secret,"sonnet")).status,200);
  await page.locator(".client-registry li").filter({hasText:"验证回执恢复"}).getByRole("button",{name:/^查看连接/}).click();
  await btn(d,"连接与 Key").click();
  await btn(d,"换发访问凭据").click();
  const rotating=page.waitForResponse(r=>r.request().method()==="POST"&&r.url().endsWith("/lost-check/rotate"));
  await btn(d,"确认换发").click();
  const rotated=await (await rotating).json();
  await btn(pane,"预览验证").click();
  await pane.getByRole("checkbox").check();
  await btn(pane,"确认验证 1 次").click();
  await btn(pane,"等待原应用消息").click();
  await d.getByText(/正在等待这份连接的新回执/).waitFor();
  assert.equal(await d.getByText("新回执 · ",{exact:true}).count(),0);
  assert.equal((await chat(h,rotated.secret,"sonnet")).status,200);
  await d.getByText(/已收到新回执/).waitFor();
  await btn(d,"返回填写，继续复制 Key").click();
  await btn(d,"我已填入应用").click();
  await btn(d,"关闭").click();
  await btn(page,"连接其他应用").click();
  await d.getByLabel("应用名称").fill("新连接验证恢复");
  const created=page.waitForResponse(r=>r.request().method()==="POST"&&r.url().endsWith("/admin/client-connections"));
  await btn(d,"创建应用访问凭据").click();
  const grant=await (await created).json();
  await loseReply();
  assert.equal(h.count(),5);
  await btn(d,"返回填写，继续复制 Key").click();
  await btn(d,"复制访问凭据").click();
  assert.equal(await page.evaluate(()=>window.copiedValue),grant.secret);
  assert.equal(await page.evaluate(()=>JSON.stringify(localStorage).includes("abk1_")),false);
  await page.setViewportSize({width:760,height:530});
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await shot(page,"verification-recovery-return-to-key");
  assert.deepEqual(errors,[]);
  record("verification_recovery",{lost_responses:2,verification_dispatches:3,business_messages:2,automatic_replays:0,
    rotated_credential_waits_for_new_receipt:true,
    existing_app_history:true,issued_key_preserved:true,no_key_in_storage:true,no_send_prompt_on_unknown:true});
}
