import assert from "node:assert/strict";

export async function verifyConnectionCheck({start, record, shot}) {
  const host = await start("connection-check");
  await host.authorize();
  const p = host.page;
  const {endpoint, admin_token: adminToken} = host.session;
  const route = "/v1/aubridge/connection";
  const register = (id, name) => host.admin("client-connections", {id, name});
  const a = await register("diagnostic-a", "原聊天应用");
  const b = await register("diagnostic-b", "另一个聊天应用");
  const base = "client-connections/" + a.connection.id;
  const scoped = await host.admin(base + "/models", {
    expected_revision: a.connection.revision, mode: "selected", models: ["sonnet"],
  });
  const current = await host.admin(base + "/rotate", {expected_revision: scoped.connection.revision});
  const secrets = [a.secret, b.secret, current.secret, adminToken];
  const result = await host.req(route, current.secret);
  assert.equal(result.status, 200);
  const info = await result.json();
  assert.equal(info.client_id, a.connection.id);
  assert.deepEqual(info.models, ["sonnet"]);
  for (const key of [a.secret, adminToken, "aubridge"]) {
    assert.equal((await host.req(route, key)).status, 401);
  }

  let enteredOriginRequests = 0, diagnosticRequests = 0, loggedSecret = false;
  // Intercept the deliberately incorrect address so this test never contacts that host.
  await p.route("https://pasted-address.invalid/**", req => { enteredOriginRequests++; return req.abort(); });
  p.on("request", req => { if (req.url() === endpoint + route && req.method() === "GET") diagnosticRequests++; });
  p.on("console", msg => { if (secrets.some(key => msg.text().includes(key))) loggedSecret = true; });
  await host.open();
  const card = p.locator(".client-registry li").filter({has:p.getByText(a.connection.name, {exact:true})});
  await card.getByRole("button", {name:/^查看连接/}).click();
  const dialog = p.getByRole("dialog");
  const button = name => dialog.getByRole("button", {name, exact:true});
  await button("核对原应用设置").click();
  const address = dialog.getByLabel("原应用的 API 地址", {exact:true});
  const model = dialog.getByLabel("原应用的模型 ID", {exact:true});
  const field = dialog.getByLabel("原应用的 API Key", {exact:true});
  const report = dialog.getByRole("region", {name:"设置核对结果"});
  const submit = async (url, modelId, key, expected) => {
    await address.fill(url);
    await model.fill(modelId);
    await field.fill(key);
    await button("开始核对").click();
    for (const text of expected) await report.getByText(text).waitFor();
    assert.ok((await field.inputValue()).length === 0, "检查后清空 Key");
  };
  const local = endpoint + "/v1";
  assert.equal(await field.getAttribute("type"), "password");
  assert.equal(await field.getAttribute("autocomplete"), "off");
  const matched = [/地址一致/, /属于这个连接/, /地址、Key 和模型 ID 已匹配/, /已列在此连接的授权目录中，尚未验证是否可调用/];
  await submit(local, "sonnet", current.secret, matched);
  const viewport = p.viewportSize();
  await p.setViewportSize({width:800, height:480});
  assert.ok(await address.evaluate(el => el.scrollWidth <= el.clientWidth + 1), "完整显示本机地址和 /v1");
  await p.setViewportSize(viewport);
  await report.scrollIntoViewIfNeeded();
  await shot(p, "connection-check-matched");
  await host.admin("providers/claude-cli/pause", {paused:true});
  const paused = await (await host.req(route, current.secret)).json();
  assert.deepEqual(paused.models, ["sonnet"], "来源暂停不改变应用的授权目录");
  await submit(local, "sonnet", current.secret, matched);
  assert.equal(await report.getByText(/模型可用|本机核对通过/).count(), 0, "目录匹配不能声称来源可调用");
  await report.getByText(/通过「为此应用推荐」预览并确认验证/).waitFor();
  assert.equal(host.count(), 0, "设置核对不能派发推理请求");
  await host.admin("providers/claude-cli/pause", {paused:false});
  await dialog.getByRole("combobox", {name:/^原应用的接口/}).selectOption("gemini");
  await submit(endpoint + "/v1beta", "sonnet", current.secret, matched);
  await submit(local, "sonnet", current.secret, [/地址与本机不同/, /请使用 .*\/v1beta/, /属于这个连接/]);
  assert.equal(await report.getByText("地址、Key 和模型 ID 已匹配", {exact:true}).count(), 0);
  await dialog.getByRole("combobox", {name:/^原应用的接口/}).selectOption("openai");
  await submit("https://pasted-address.invalid/v1", "sonnet", b.secret, [/地址与本机不同/, /属于本机的另一个连接/]);
  await report.scrollIntoViewIfNeeded();
  await shot(p, "connection-check-mismatched");
  await submit(local, "haiku", current.secret, [/属于这个连接/, /此连接没有列出该模型/]);
  await submit(local, "sonnet", a.secret, [/本机未接受这份应用 Key/]);
  assert.equal(diagnosticRequests, 7);
  for (const invalidKey of [adminToken, "aubridge", "fake-provider-key"]) {
    await submit(local, "sonnet", invalidKey, [/格式与应用 Key 不符/]);
  }
  assert.equal(diagnosticRequests, 7, "格式不符时不传输 Key");
  await field.fill(current.secret);
  await button("收起设置核对").click();
  await button("核对原应用设置").click();
  assert.ok((await field.inputValue()).length === 0, "收起后清空未提交的 Key");
  assert.ok(await p.evaluate(keys => {
    const stored = JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage)]);
    return keys.every(key => !stored.includes(key));
  }, secrets));
  assert.equal(enteredOriginRequests, 0);
  assert.equal(loggedSecret, false);
  assert.equal(host.count(), 0);
  for (const grant of [a,b]) {
    const budget = await host.admin("client-connections/" + grant.connection.id + "/budget");
    assert.equal(budget.day.calls, 0);
    const history = await host.admin("gateway?client_id=" + grant.connection.id + "&limit=20");
    assert.deepEqual(history.requests, []);
  }
  record("connection_check", {
    matched_original_fields: true, directory_match_is_not_callability: true, paused_source_still_lists_authorized_model: true,
    gemini_address_verified: true, gemini_rejects_openai_base: true,
    full_address_visible: true, distinguished_another_active_key: true, denied_old_key: 401,
    denied_admin_and_legacy: 401, detected_wrong_model: true, detected_wrong_address: true,
    untrusted_address_requests: enteredOriginRequests, trusted_diagnostic_requests: diagnosticRequests,
    invalid_format_requests: 0, masked_key: true, cleared_after_check_and_collapse: true,
    saved_to_web_storage: false, console_leaked_secret: loggedSecret, daily_calls: [0, 0],
    app_receipts: 0, upstream_dispatches: host.count(),
  });
}
