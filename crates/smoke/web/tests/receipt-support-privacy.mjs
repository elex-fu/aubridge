import assert from "node:assert/strict";

// Start in a disposable headless browser on a manual connection's detail page.
export async function verifyReceiptSupportPrivacy(page) {
  const id = "req_18ac1d7e_2a_f", oldId = "legacy-private-request-id", failedId = "req_18ac1d7e_2a_10";
  const custom = "PRIVATE-CUSTOM-PROVIDER";
  const endpoint = "https://private.invalid/tenant?key=TEST-CREDENTIAL";
  const privateText = "PRIVATE-PROMPT and unstructured upstream error";
  const rows = new Map([
    [id, {
      model: "PRIVATE-MODEL", served_model: "PRIVATE-SERVED-MODEL", agent: "PRIVATE-APP",
      provider: custom, request_path: endpoint, session_id: "PRIVATE-SESSION", purpose: privateText,
      outcome: "__proto__", prompt: privateText, key: "TEST-CREDENTIAL",
      attempts: [
        {id:custom, model:"PRIVATE-MODEL", reason:"credential-rejected", status:401, chosen:false, upstream_request_id:"PRIVATE-UPSTREAM-ID", endpoint},
        {id:custom, status:429.5, reason:privateText, chosen:"PRIVATE-APP", stream_limit_reason:endpoint},
        {id:custom, status:200, reason:"stream-error", chosen:true, stream_limit_reason:"account-rate-limit"},
      ],
      skipped: [{id:custom,model:"PRIVATE-MODEL",reason:"provider-paused"}, {id:custom,reason:"constructor"}],
    }],
    [oldId, {
      model: "PRIVATE-MODEL", provider: custom, agent: "PRIVATE-APP", outcome: "failed",
      attempts: privateText + " " + endpoint,
    }],
    [failedId, {
      model: "PRIVATE-MODEL", provider: "", agent: "PRIVATE-APP", outcome: "failed",
      attempts: [{id:custom, status:429, reason:"model-rate-limit", chosen:false}],
    }],
  ]);
  const match = url => url.hostname === "127.0.0.1" && url.pathname === "/admin/gateway" &&
    url.searchParams.has("client_id") && rows.has(url.searchParams.get("request_id"));
  const origin = new URL(page.url()).origin;
  await page.context().grantPermissions(["clipboard-read", "clipboard-write", "local-network-access"], {origin});
  await page.route(match, async route => {
    if (route.request().method() !== "GET") return route.continue();
    const url = new URL(route.request().url());
    const rowId = url.searchParams.get("request_id");
    await route.fulfill({
      headers: {"Access-Control-Allow-Origin":origin, "Content-Type":"application/json"},
      json: {history_status:"available", requests:[{...rows.get(rowId), ts:1_700_000_000,
        client_id:url.searchParams.get("client_id"), request_id:rowId}], usage:[]},
    });
  });
  try {
    const dialog = page.getByRole("dialog");
    const detail = dialog.getByRole("region", {name:"本次调用详情"});
    async function openReceipt(rowId) {
      await dialog.getByLabel("按请求 ID 查找").fill(rowId);
      await dialog.getByRole("button", {name:"查找", exact:true}).click();
      await detail.getByText(rowId, {exact:true}).first().waitFor();
    }
    async function copyReport(rowId) {
      await openReceipt(rowId);
      await detail.getByRole("button", {name:"复制脱敏诊断", exact:true}).click();
      await detail.getByRole("button", {name:"已复制", exact:true}).waitFor();
      return JSON.parse(await page.evaluate(() => navigator.clipboard.readText()));
    }
    assert.deepEqual(await copyReport(id), {
      version:1, request_id:id, outcome:"unknown", attempts:[
        {order:1,http_status:401,chosen:false,reason:"credential-rejected"},
        {order:2,http_status:null,chosen:null,reason:"unknown"},
        {order:3,http_status:200,chosen:true,reason:"stream-error",stream_limit_reason:"account-rate-limit"},
      ], skipped:[{reason:"provider-paused"}, {reason:"unknown"}],
    });
    assert.deepEqual(await copyReport(oldId), {
      version:1, request_id:null, outcome:"failed", attempts:null, skipped:null,
    });
    const limited = detail.getByRole("region", {name:"来源限流与额度"});
    assert.equal(await limited.count(), 0);
    await openReceipt(failedId);
    await limited.getByText(custom, {exact:true}).waitFor();
    await limited.getByText(/第 1 次尝试 · HTTP 429 · 模型限流/).waitFor();
    assert.ok(await limited.getByRole("button", {name:"查看来源快照 · " + custom,exact:true}).isEnabled());
  } finally {
    await page.unroute(match);
  }
}
