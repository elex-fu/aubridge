import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

export async function runSourceReadiness({page, home, session, received, setFixture, shot, setStage}) {
  const btn = (scope, name) => scope.getByRole("button", {name, exact:true});
  const req = (route, token, body) => fetch(session.endpoint + route, {
    method:"POST", headers:{Authorization:"Bearer " + token,"Content-Type":"application/json"}, body:JSON.stringify(body), signal:AbortSignal.timeout(16000),
  });
  const result = {};
  const sourceRow = id => page.locator(".provider-row").filter({has:page.getByText(id,{exact:true})});
  const modelStatus = page.getByRole("region", {name:"全局费用范围内的来源模型"});
  const cliDispatches = () => {
    const file=path.join(home,"test-dispatches");
    return fs.existsSync(file) ? fs.readFileSync(file,"utf8").trim().split("\n").length : 0;
  };

  setStage("repair rejected upstream key");
  const n = received.length;
  const replacement = "local-round-two-vendor";
  setFixture(replacement);
  await btn(page,"检测连接").click();
  await page.getByRole("status").filter({hasText:"凭据被拒绝 · source-test · HTTP 401"}).waitFor();
  assert.equal(received.length,n+1); assert.equal(received.at(-1).authenticated,false);
  await btn(page,"更换此来源的 Key").click();
  const key = page.getByLabel("test-chat 的 API Key",{exact:true});
  assert.equal(await key.evaluate(el=>el===document.activeElement),true);
  await key.fill(replacement); await btn(page,"检查并替换").click();
  await btn(page.getByRole("alertdialog"),"确认手动替换").click();
  await btn(page,"重新检测原模型").waitFor();
  assert.equal(received.length,n+1);
  await shot("credential-corrected-before-retry");
  await btn(page,"重新检测原模型").click();
  await page.getByRole("status").filter({hasText:"成功 · source-test · HTTP 200"}).waitFor();
  assert.deepEqual(received.at(-1),{path:"/v1/chat/completions",authenticated:true,model:"source-test"});
  assert.equal(received.length,n+2);
  setFixture(replacement,true);
  await btn(page,"检测连接").click();
  await page.getByRole("status").filter({hasText:"上游拒绝访问 · source-test · HTTP 403"}).waitFor();
  await page.getByText(/先在厂商账户核对模型权限与地区限制/).waitFor();
  await shot("model-permission-refused");
  await btn(page,"查看此来源的模型").click();
  assert.equal(await btn(page,"模型与路由").getAttribute("aria-pressed"),"true");
  assert.equal(received.length,n+3);
  result.repair={first_check:401,original_model_retry:200,updated_key_accepted:true,requests_during_key_edit:0,permission_check:403,model_review_without_retry:true};
  await btn(page,"返回").click();

  setStage("compare source admission with an issued application");
  await btn(sourceRow("claude-cli"),"管理").click();
  await btn(page,"启用 Claude CLI（待实机验证）").click(); await btn(page,"停用").waitFor();
  const grantResponse=await req("/admin/client-connections",session.admin_token,{id:"source-proof",name:"来源范围验收"});
  assert.equal(grantResponse.status,201); const grant=await grantResponse.json();
  const chat=()=>req("/v1/chat/completions",grant.secret,{model:"sonnet",messages:[{role:"user",content:"Reply HELLO."}],max_tokens:24});
  const refused=async reason=>{
    const response=await chat(); assert.equal(response.status,403);
    assert.equal((await response.json()).error.code,reason);
  };
  await modelStatus.getByText(/尚未选择费用范围/).waitFor();
  const before=cliDispatches(); await refused("cost-intent-required"); assert.equal(cliDispatches(),before);
  await btn(modelStatus,"调整费用范围").click();
  const costEditor=page.getByRole("region",{name:"费用范围"});
  await costEditor.getByRole("radio",{name:"只用确认免费"}).check(); await btn(costEditor,"保存费用选择").click();
  await modelStatus.waitFor();
  const sonnet=modelStatus.getByRole("listitem").filter({has:page.getByText("sonnet",{exact:true})});
  await sonnet.filter({hasText:/缺少新鲜的可信免费价格依据/}).waitFor();
  await shot("admission-free-only");
  await refused("cost-unconfirmed-free"); assert.equal(cliDispatches(),before);
  await btn(modelStatus,"调整费用范围").click();
  await costEditor.getByRole("radio",{name:"免费优先，可用我的订阅"}).check();
  await costEditor.getByRole("checkbox",{name:/允许使用我的专属订阅通道 · claude-cli/}).check();
  await btn(costEditor,"保存费用选择").click();
  await modelStatus.waitFor();
  await sonnet.filter({hasText:/可尝试发消息/}).waitFor();
  assert.equal(cliDispatches(),before);
  const allowed=await chat();assert.equal(allowed.status,200);assert.equal((await allowed.json()).choices[0].message.content,"HELLO");
  assert.equal(cliDispatches(),before+1);
  await shot("admission-authorized");
  result.admission={app_id:"source-proof",model:"sonnet",missing_global_intent:{http:403,reason:"cost-intent-required"},free_only:{http:403,reason:"cost-unconfirmed-free"},subscription_authorized:200,reply:"HELLO",extra_upstream_dispatches:0,allowed_dispatches:1};
  return result;
}
