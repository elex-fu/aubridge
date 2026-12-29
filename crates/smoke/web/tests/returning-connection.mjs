import assert from "node:assert/strict";

export async function verifyReturningConnection({ start, btn, record, shot }) {
  const h = await start("returning-connection");
  await h.authorize();
  const { page, admin, session } = h;
  const errors = [];
  page.on("pageerror", error => errors.push(error.name));
  await page.addInitScript(() => {
    const original = window.fetch;
    window.returningConnection = { failRegistry: false, receiptsUnavailable: false, addressChanged: false, writes: 0 };
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async text => { window.connectionCopy = text; } } });
    window.fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input.url, location.href);
      const state = window.returningConnection;
      // Exercise the first-connection fallback without writing any Agent config.
      if (url.pathname === "/admin/agents/installed") return Response.json({ agents: [] });
      if (init?.method === "POST") state.writes++;
      if (url.pathname === "/admin/client-connections" && url.searchParams.has("calendar")) {
        if (state.failRegistry) throw new TypeError("synthetic registry read failure");
        const response = await original(input, init);
        const body = await response.json();
        if (state.receiptsUnavailable) body.latest_receipts = null;
        if (state.addressChanged) body.address_change = {
          previous: "http://127.0.0.1:3438/v1", current: url.origin + "/v1",
        };
        return Response.json(body, { status: response.status });
      }
      return original(input, init);
    };
  });
  await h.open();
  const app = page.getByRole("region", { name: "应用连接", exact: true });
  const first = app.locator(".first-connection");
  const dialog = page.getByRole("dialog");
  const revisit = async () => {
    await btn(page.getByLabel("主导航"), "设置").click();
    await btn(page.getByLabel("主导航"), "应用").click();
  };
  await btn(first, "领取应用 Key").waitFor();
  await btn(first, "领取应用 Key").click();
  await dialog.waitFor();
  await page.evaluate(() => { window.returningConnection.failRegistry = true; });
  await btn(dialog, "关闭").click();
  await app.getByText(/当前保留上次读取的列表，状态可能已变化/).waitFor();
  await first.getByText("暂时无法核对接入进度", { exact: true }).waitFor();
  assert.equal(await btn(app, "连接其他应用").isDisabled(), true);
  assert.equal(await btn(first, "领取应用 Key").count(), 0);
  assert.equal(await dialog.count(), 0);
  await page.evaluate(() => { window.returningConnection.failRegistry = false; });
  await btn(app, "重新读取").click();
  await btn(first, "领取应用 Key").waitFor();
  assert.equal(await btn(app, "连接其他应用").isDisabled(), false);

  const grant = await admin("client-connections", { id: "returning-app", name: "重开连接说明" });
  const registry = await admin("client-connections");
  assert.deepEqual(registry.latest_receipts, {});
  await revisit();
  const row = app.locator(".client-registry li").filter({ has: page.getByText("重开连接说明", { exact: true }) });
  const open = async () => {
    await row.getByRole("button", { name: /^查看连接/ }).click();
    await btn(dialog, "连接与 Key").click();
  };
  const close = async () => {
    await btn(dialog, "关闭").click();
    await dialog.waitFor({ state: "hidden" });
  };
  const copied = async (scope, label) => {
    await page.evaluate(() => { window.connectionCopy = undefined; });
    await btn(scope, label).click();
    await page.waitForFunction(() => typeof window.connectionCopy === "string");
    return page.evaluate(() => window.connectionCopy);
  };
  await open();
  await dialog.getByText("下一步：在原应用发送消息", { exact: true }).waitFor();
  assert.equal(await dialog.getByText("接入进度暂不可核对", { exact: true }).count(), 0);
  await dialog.getByText("连接示例（不含 Key）", { exact: true }).click();
  const examples = dialog.locator(".connection-examples");
  const primaryModel = dialog.locator(".client-field").filter({ has: page.getByText("模型 ID", { exact: true }) }).locator("code");
  const primaryAddress = dialog.locator(".client-field").filter({ has: page.getByText("API 地址（Base URL）", { exact: true }) }).locator("code");
  const protocols = [
    ["chat", "/v1", "/v1/chat/completions", "Authorization: Bearer"],
    ["responses", "/v1", "/v1/responses", "Authorization: Bearer"],
    ["anthropic", "", "/v1/messages", "x-api-key"],
    ["gemini", "/v1beta", "/v1beta/models/aubridge:generateContent", "x-goog-api-key"],
  ];
  for (const [protocol, base, path, auth] of protocols) {
    await examples.getByRole("combobox", { name: /^示例接口/ }).selectOption(protocol);
    assert.equal(await dialog.getByRole("combobox", { name: /^客户端接口/ }).inputValue(), protocol);
    assert.equal(await primaryAddress.textContent(), session.endpoint + base);
    assert.equal(await copied(dialog, "复制地址"), session.endpoint + base);
    const config = await copied(dialog, "复制配置说明（不含 Key）");
    const snippet = await copied(examples, "复制示例（不含 Key）");
    assert.ok(config.includes("Base URL: " + session.endpoint + base + "\n"));
    assert.ok(config.includes("POST " + session.endpoint + path));
    assert.ok(config.includes(auth));
    assert.ok(snippet.includes(session.endpoint + path));
    assert.ok(snippet.includes(auth === "Authorization: Bearer" ? "Authorization: Bearer" : auth));
    for (const text of [config, snippet]) {
      assert.equal(text.includes(grant.secret), false);
      assert.equal(text.includes(session.admin_token), false);
    }
  }

  const advice = dialog.getByRole("region", { name: "为此应用推荐", exact: true });
  await btn(advice, "填入说明").waitFor();
  assert.equal(await primaryModel.textContent(), "aubridge", "reading recommendations must preserve the displayed model");
  const selectedModel = await advice.locator(".assist-choice code").textContent();
  assert.notEqual(selectedModel, "aubridge");
  await btn(advice, "填入说明").click();
  assert.equal(await primaryModel.textContent(), selectedModel);
  assert.equal(await copied(dialog, "复制模型"), selectedModel);
  const selectedPath = session.endpoint + "/v1beta/models/" + encodeURIComponent(selectedModel) + ":generateContent";
  assert.ok((await copied(dialog, "复制配置说明（不含 Key）")).includes("POST " + selectedPath));
  await examples.getByRole("combobox", { name: /^示例语言/ }).selectOption("python");
  assert.ok((await copied(examples, "复制示例（不含 Key）")).includes(selectedPath));
  await dialog.getByRole("combobox", { name: /^客户端接口/ }).selectOption("anthropic");
  assert.equal(await examples.getByRole("combobox", { name: /^示例接口/ }).inputValue(), "anthropic");
  assert.equal(await primaryAddress.textContent(), session.endpoint);
  const selectedSnippet = await copied(examples, "复制示例（不含 Key）");
  assert.ok(selectedSnippet.includes(selectedModel));
  assert.ok(selectedSnippet.includes('headers["x-api-key"]'));
  await page.setViewportSize({ width: 760, height: 530 });
  assert.equal(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth + 1), true);
  await shot(page, "returning-connection-protocol-model");

  await btn(dialog, "等待原应用消息").click();
  await dialog.getByRole("region", { name: "应用调用回执", exact: true }).getByText(/正在等待这份连接的新回执/).waitFor();
  assert.equal(h.count(), 0);
  await close();
  await page.evaluate(() => { window.returningConnection.receiptsUnavailable = true; });
  await revisit();
  await open();
  await dialog.getByText("接入进度暂不可核对", { exact: true }).waitFor();
  assert.equal(await btn(dialog, "等待原应用消息").count(), 0, "unavailable history must stay distinct from empty history");
  await close();

  await page.evaluate(() => {
    window.returningConnection.receiptsUnavailable = false;
    window.returningConnection.addressChanged = true;
  });
  await revisit();
  await open();
  const notice = dialog.getByRole("complementary", { name: "本机 API 地址已变更", exact: true });
  for (const [protocol, suffix] of [["gemini", "/v1beta"], ["anthropic", ""]]) {
    await dialog.getByRole("combobox", { name: /^客户端接口/ }).selectOption(protocol);
    assert.equal(await copied(notice, "复制当前地址"), session.endpoint + suffix);
    await notice.getByText("http://127.0.0.1:3438" + suffix, { exact: true }).waitFor();
  }
  assert.equal(await page.evaluate(() => window.returningConnection.writes), 0, "reading and choosing instructions must not write configuration");
  assert.equal(h.count(), 0, "reading and choosing instructions must not dispatch inference");
  assert.deepEqual(errors, []);
  record("returning_connection", {
    protocols_share_address_auth_and_examples: true,
    explicit_model_selection_updates_instructions: true,
    empty_receipts_offer_waiting: true,
    unavailable_receipts_offer_history: true,
    empty_registry_read_error_blocks_creation: true,
    changed_address_respects_protocol: true,
    browser_writes: 0,
    model_dispatches: 0,
  });
}
