import assert from "node:assert/strict";

export async function verifyModelScopeRecovery({start,btn,record,shot}) {
  const h=await start("model-scope-recovery");
  await h.authorize();
  const {page,admin}=h;
  const grant=await admin("client-connections",{id:"scope-recovery",name:"模型范围恢复",allowed_models:["sonnet"]});
  const id=grant.connection.id;
  const errors=[];page.on("pageerror",error=>errors.push(error.name));
  await page.addInitScript(()=>{
    const original=window.fetch, timeout=AbortSignal.timeout.bind(AbortSignal);
    window.scopeWriteMode="normal";window.scopeReadMode="normal";
    window.scopeWrites=0;window.scopeAborts=0;window.scopeReadHeld=false;
    // Shorten only injected stalls. Production write/read limits stay 15s/8s.
    AbortSignal.timeout=ms=>timeout(
      ms===15000&&window.scopeWriteMode==="hang" || ms===8000&&window.scopeReadMode==="hang" ? 200 : ms);
    const stalled=signal=>new Promise((_,reject)=>{
      const abort=()=>{window.scopeAborts++;reject(signal.reason);};
      if(signal.aborted)abort();else signal.addEventListener("abort",abort,{once:true});
    });
    window.fetch=async(input,init)=>{
      const url=new URL(typeof input==="string"?input:input.url,location.href);
      if(url.pathname==="/admin/client-connections/scope-recovery/models"&&init?.method==="POST") {
        window.scopeWrites++;
        const mode=window.scopeWriteMode;
        if(mode==="hang")return stalled(init.signal);
        const response=await original(input,init);
        if(mode==="lose"){
          await response.arrayBuffer();
          throw new TypeError("synthetic model-scope response loss after commit");
        }
        return response;
      }
      if(url.pathname==="/admin/client-connections"&&!url.search) {
        if(window.scopeReadMode==="hang")return stalled(init.signal);
        if(window.scopeReadMode==="hold") {
          const response=await original(input,init);
          return new Promise(resolve=>{
            window.scopeReleaseRead=()=>resolve(response);
            window.scopeReadHeld=true;
          });
        }
      }
      return original(input,init);
    };
  });
  await h.open();
  const dialog=page.getByRole("dialog");
  const scope=dialog.getByRole("region",{name:"此应用的模型范围"});
  const row=page.locator(".client-registry li").filter({has:page.getByText("模型范围恢复",{exact:true})});
  const open=async()=>{
    await row.getByRole("button",{name:/^查看连接/}).click();
    await btn(dialog,"费用与模型").click();
    await btn(scope,"修改模型范围").waitFor();
  };
  const choose=async model=>{
    await scope.getByRole("radio",{name:"只允许选定的具体模型"}).check();
    for(const candidate of ["sonnet","haiku"])
      await scope.getByRole("checkbox",{name:candidate,exact:true}).setChecked(candidate===model);
  };
  const current=async()=>(await admin("client-connections")).connections.find(connection=>connection.id===id);
  const recovered="未能确认本次保存。已重新读取当前模型范围，请核对后再修改。";
  await open();

  await btn(scope,"修改模型范围").click();
  await choose("haiku");
  await page.evaluate(()=>{window.scopeWriteMode="lose";});
  await btn(scope,"保存模型名单").click();
  await scope.getByText(recovered,{exact:true}).waitFor();
  assert.equal(await scope.getByText("已保存此应用的模型范围。",{exact:true}).count(),0);
  assert.deepEqual((await current()).allowed_models,["haiku"]);
  assert.equal(await page.evaluate(()=>window.scopeWrites),1,"a lost response must not repeat the write");

  // The next deliberate save uses the revision recovered from the real registry.
  const recoveredRevision=(await current()).revision;
  await btn(scope,"修改模型范围").click();
  assert.ok(await scope.getByRole("checkbox",{name:"haiku",exact:true}).isChecked());
  assert.equal(await scope.getByRole("checkbox",{name:"sonnet",exact:true}).isChecked(),false);
  await choose("sonnet");
  await page.evaluate(()=>{window.scopeWriteMode="normal";});
  await btn(scope,"保存模型名单").click();
  await scope.getByText("已保存此应用的模型范围。",{exact:true}).waitFor();
  assert.deepEqual((await current()).allowed_models,["sonnet"]);
  assert.ok((await current()).revision>recoveredRevision);

  await btn(scope,"修改模型范围").click();
  await choose("haiku");
  await page.evaluate(()=>{window.scopeWriteMode="hang";window.scopeReadMode="hang";});
  await btn(scope,"保存模型名单").click();
  await scope.getByText("保存结果尚未确认，当前模型范围也暂时无法读取。请先重新读取；不会自动重复保存。",{exact:true}).waitFor();
  assert.equal(await btn(scope,"保存模型名单").isDisabled(),true);
  assert.equal(await btn(scope,"取消模型修改").isDisabled(),false);
  assert.ok(await page.evaluate(()=>window.scopeAborts>=2));
  await scope.getByText(/上次读取的范围（当前状态待核对）/).waitFor();
  await btn(scope,"取消模型修改").click();
  assert.equal(await btn(scope,"修改模型范围").isDisabled(),true);
  assert.equal(await btn(scope,"重新读取模型范围").isDisabled(),false);
  assert.deepEqual((await current()).allowed_models,["sonnet"]);
  await page.evaluate(()=>{window.scopeWriteMode="normal";window.scopeReadMode="normal";});
  await btn(scope,"重新读取模型范围").click();
  await scope.getByText(recovered,{exact:true}).waitFor();
  assert.equal(await btn(scope,"修改模型范围").isDisabled(),false);
  assert.equal(await page.evaluate(()=>window.scopeWrites),3);

  // A read that resolves after closing must not overwrite a newer registry row.
  await btn(scope,"修改模型范围").click();
  await choose("haiku");
  await page.evaluate(()=>{window.scopeWriteMode="lose";window.scopeReadMode="hold";});
  await btn(scope,"保存模型名单").click();
  await page.waitForFunction(()=>window.scopeReadHeld);
  await btn(dialog,"关闭").click();
  await dialog.waitFor({state:"hidden"});
  const committed=await current();
  assert.deepEqual(committed.allowed_models,["haiku"]);
  await admin("client-connections/"+id+"/models",{mode:"selected",expected_revision:committed.revision,models:["sonnet"]});
  await page.evaluate(()=>{window.scopeWriteMode="normal";window.scopeReadMode="normal";});
  const refreshed=page.waitForResponse(response=>response.url().includes("/admin/client-connections?calendar=true")&&response.request().method()==="GET");
  await btn(page,"刷新连接状态").click();
  await refreshed;
  await open();
  await scope.getByText("sonnet",{exact:true}).waitFor();
  await page.evaluate(async()=>{
    window.scopeReleaseRead();
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
  });
  assert.equal(await scope.getByText("sonnet",{exact:true}).count(),1);
  assert.equal(await scope.getByText("haiku",{exact:true}).count(),0);
  assert.equal(await page.evaluate(()=>window.scopeWrites),4);
  assert.equal(h.count(),0,"model-scope recovery must not call an inference provider");
  await page.setViewportSize({width:760,height:530});
  await shot(page,"model-scope-recovered");
  assert.deepEqual(errors,[]);
  record("model_scope_recovery",{lost_write_response_reconciled:true,latest_revision_reused:true,
    timed_out_write_and_read_recover:true,cancel_available_after_timeout:true,late_read_ignored:true,
    automatic_write_replays:0,model_dispatches:0,write_attempts:4,
    injected_timeout_ms:200,production_write_timeout_ms:15000,production_read_timeout_ms:8000});
}
