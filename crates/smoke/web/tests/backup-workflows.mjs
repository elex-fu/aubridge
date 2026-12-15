import assert from "node:assert/strict";
import fs from "node:fs/promises";

export async function checkExportedFile(page, file, otherBackup, record, shot) {
  const verify = page.getByRole("button", { name: "检查刚导出的备份" });
  const bytes = await fs.readFile(file);
  const archive = JSON.parse(bytes);
  const success = page.getByRole("status").filter({
    hasText: `备份检查通过。已从磁盘读回并核对文件，包含 ${archive.payload.sources.length} 个模型源、${archive.payload.manual_apps.length} 个手工应用。`,
  });
  const failure = text => page.getByRole("alert").filter({ hasText: text }).first();
  await verify.click();
  await success.waitFor();
  await shot(page, "verified-export");
  // Only change the private archive created by this test. Preserve it for the restore flow.
  try {
    await fs.unlink(file);
    await verify.click();
    await failure("没有找到这份备份").waitFor();
    assert.equal(await success.count(), 0);
    for (const replacement of [Buffer.from("{"), await fs.readFile(otherBackup)]) {
      await fs.writeFile(file, replacement, { mode: 0o600 });
      const response = page.waitForResponse(r => new URL(r.url()).pathname.endsWith("/verify-export"));
      await verify.click();
      assert.equal((await response).status(), 409);
      await failure("备份文件的内容在导出后发生了变化").waitFor();
      assert.equal(await success.count(), 0);
    }
  } finally {
    await fs.writeFile(file, bytes, { mode: 0o600 });
  }
  await verify.click();
  await success.waitFor();
  record("verify_export", {
    sources: archive.payload.sources.length, manual_apps: archive.payload.manual_apps.length,
    moved_file_detected: true, corrupted_file_detected: true, other_valid_archive_detected: true,
    original_passed_again: true,
  });
}

export async function checkReconnectProgress(panel, ids, record, shot, page) {
  const summary = panel.getByRole("status");
  await summary.filter({ hasText: "共 12 个应用，待处理 10 个。" }).waitFor();
  const labels = await summary.innerText();
  for (const label of ["待签发 9", "待发消息 0", "最近请求未成功 1", "已有成功回执 1", "已停用 1"]) assert.ok(labels.includes(label), label);
  const filter = panel.getByRole("checkbox", { name: "只看待处理" });
  await filter.check();
  const rows = panel.locator("li");
  assert.equal(await rows.count(), 10);
  const row = id => rows.filter({ has: page.getByText(id, { exact: true }) });
  assert.equal(await row(ids.success).count(), 0);
  assert.equal(await row(ids.disabled).count(), 0);
  await row(ids.failed).getByText(/最近一次请求未成功/).waitFor();
  assert.equal(await row(ids.failed).getByRole("button").count(), 0);
  await shot(page, "reconnect-pending");
  await filter.uncheck();
  assert.equal(await rows.count(), 12);
  await row(ids.success).getByText(/最近一次请求成功/).waitFor();
  // An unreadable history can coexist with a usable local connection registry.
  // Inject that response only for this read and restore the real ledger immediately.
  const registry = "**/admin/client-connections";
  const missingHistory = async route => {
    const response = await route.fetch();
    const data = await response.json();
    await route.fulfill({ response, json: { ...data, latest_receipts: null } });
  };
  await page.route(registry, missingHistory);
  try {
    await panel.getByRole("button", { name: "刷新重连状态" }).click();
    await summary.filter({ hasText: "回执暂不可读 2" }).waitFor();
    await row(ids.success).getByText(/回执暂不可读/).waitFor();
    assert.equal(await row(ids.success).getByRole("button").count(), 0);
  } finally {
    await page.unroute(registry, missingHistory);
  }
  await panel.getByRole("button", { name: "刷新重连状态" }).click();
  await row(ids.success).getByText(/最近一次请求成功/).waitFor();
  record("reconnect_progress", {
    total: 12, actionable: 10, pending_issue: 9, latest_failed: 1, latest_success: 1, disabled: 1,
    same_name_ids_filtered_independently: true, failed_connection_not_reissued: true,
    injected_history_read_failure_reported_unknown: true, recovered_after_refresh: true,
  });
}
