import assert from "node:assert/strict";

// UI transport fixtures exercise saved receipts without dispatching model requests.
export async function verifyReceiptExplanations({ start, btn, record, shot }) {
  const h = await start("receipt-explanations");
  await h.authorize();
  const { page, admin } = h;
  const created = await admin("client-connections", { id: "receipt-explanations", name: "回执解释演练" });
  const errors = [];
  page.on("pageerror", error => errors.push(error.name));
  const base = { ts: Math.floor(Date.now() / 1000), client_id: created.connection.id, agent: "receipt-explanations",
    model: "sonnet", provider: "claude-cli", request_path: "/v1/chat/completions", input_tokens: null, output_tokens: null,
    duration_ms: 4500, attempts: [{ id: "claude-cli", status: 200, chosen: true, duration_ms: 4400 }], skipped: [] };
  const fixtures = [
    { ...base, request_id: "receipt-cancelled-before", outcome: "cancelled", first_content_ms: null },
    { ...base, request_id: "receipt-cancelled-after", outcome: "cancelled", first_content_ms: 1250 },
    { ...base, request_id: "receipt-first-timeout", outcome: "failed", first_content_ms: null,
      attempts: [{ id: "claude-cli", status: 0, reason: "first-content-timeout", duration_ms: 4400 }] },
    { ...base, request_id: "receipt-network-error", outcome: "network-error", first_content_ms: null },
    { ...base, request_id: "receipt-stream-error", outcome: "stream-error", first_content_ms: 1250 },
    { ...base, request_id: "receipt-response-timeout", outcome: "response-timeout", first_content_ms: null },
    { ...base, request_id: "receipt-old-fields", outcome: "cancelled", duration_ms: undefined,
      attempts: [{ id: "claude-cli", status: 200, chosen: true }] },
  ];
  await page.addInitScript(rows => {
    window.receiptExplanationRows = rows;
    const original = window.fetch;
    window.fetch = async (input, init) => {
      const url = new URL(String(input), location.href);
      const response = await original(input, init);
      if (url.pathname !== "/admin/gateway" || (init?.method && init.method !== "GET") || !response.ok) return response;
      const data = await response.json();
      const selected = url.searchParams.get("request_id");
      return new Response(JSON.stringify({ ...data, history_status: "available", next: null, usage: [],
        requests: window.receiptExplanationRows.filter(row => !selected || row.request_id === selected) }),
      { status: 200, headers: { "Content-Type": "application/json" } });
    };
  }, fixtures);
  await h.open();
  await page.locator(".client-registry li").filter({ hasText: "回执解释演练" }).getByRole("button", { name: /^查看连接/ }).click();
  const dialog = page.getByRole("dialog");
  await btn(dialog, "调用回执").click();
  const receipts = dialog.getByRole("region", { name: "应用调用回执" });
  const appDetail = dialog.getByRole("region", { name: "本次调用详情" });
  const appFindings = new Map();
  const duration = (scope, label) => scope.locator(".request-fact").filter({ has: page.getByText(label, { exact: true }) }).locator("dd");
  for (const row of fixtures) {
    await receipts.getByRole("button", { name: new RegExp(row.request_id) }).click();
    await appDetail.getByText(row.request_id, { exact: true }).waitFor();
    const finding = appDetail.getByRole("group", { name: "回执诊断" });
    await finding.waitFor();
    appFindings.set(row.request_id, await finding.locator("span").first().innerText());
    assert.equal(await duration(appDetail, "总耗时").innerText(), row.duration_ms == null ? "未记录" : "4.5 s");
    assert.equal(await duration(appDetail, "首段就绪").innerText(), row.first_content_ms == null ? "未记录" : "1.3 s");
    await appDetail.getByText(/非流式请求表示完整响应就绪/).waitFor();
    await appDetail.getByText("第 1 次尝试 · claude-cli", { exact: true }).waitFor();
    await appDetail.getByText(row.duration_ms == null ? /尝试耗时 未记录/ : /尝试耗时 4.4 s/).waitFor();
    if (row.outcome === "cancelled") {
      assert.match(appFindings.get(row.request_id), /原应用.*等待超时.*用量.*不能确定取消方或是否计费/);
      assert.doesNotMatch(appFindings.get(row.request_id), /再发一条/);
    }
  }
  await page.setViewportSize({ width: 760, height: 530 });
  assert.ok(await appDetail.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await shot(page, "receipt-explanations-app");
  await btn(dialog, "关闭").click();
  await btn(page, "代理").click();
  const proxy = page.locator(".proxy-page");
  for (const row of fixtures) {
    const index = fixtures.findIndex(item => item.request_id === row.request_id);
    await proxy.locator(".request-summary").nth(index).click();
    const detail = proxy.getByRole("region", { name: "请求诊断 · " + row.request_id, exact: true });
    await detail.waitFor();
    assert.equal(await detail.getByRole("group", { name: "回执诊断" }).locator("span").first().innerText(), appFindings.get(row.request_id));
    assert.equal(await duration(detail, "总耗时").innerText(), row.duration_ms == null ? "未记录" : "4.5 s");
    assert.equal(await duration(detail, "首段就绪").innerText(), row.first_content_ms == null ? "未记录" : "1.3 s");
    if (row.request_id === "receipt-cancelled-after") {
      await btn(detail, "查看网关选中来源 · claude-cli").click();
      await proxy.getByRole("region", { name: "来源快照 · claude-cli", exact: true }).waitFor();
      await page.evaluate(() => { window.receiptExplanationRows = window.receiptExplanationRows.map(item => ({ ...item, outcome: "ok" })); });
      await btn(proxy, "返回原请求").click();
      assert.equal(await detail.getByRole("group", { name: "回执诊断" }).locator("span").first().innerText(), appFindings.get(row.request_id),
        "source navigation must retain the selected request snapshot");
    }
    await btn(detail, "返回").click();
  }
  assert.equal(h.count(), 0, "opening diagnoses and inspecting sources must never retry inference");
  assert.deepEqual(errors, []);
  record("receipt_explanations", { cancelled_before_and_after: true, known_errors: 4, missing_legacy_times: true,
    shared_app_and_proxy_diagnosis: true, source_navigation_snapshot: true, model_dispatches: 0, receipt_transport_fixtures: true });
}
