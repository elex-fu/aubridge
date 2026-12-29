import assert from "node:assert/strict";

export async function verifyRegistryRecovery({ start, btn, record, shot }) {
  const h = await start("registry-recovery");
  await h.authorize();
  const { page, admin } = h;
  const errors = [];
  page.on("pageerror", error => errors.push(error.name));
  const first = await admin("client-connections", { id: "registry-one", name: "整理恢复甲" });
  const second = await admin("client-connections", { id: "registry-two", name: "整理恢复乙" });
  await page.addInitScript(() => {
    const originalFetch = window.fetch;
    const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
    window.registryRecovery = { read: "hang", write: "normal", writes: 0, readAborts: 0, held: false, released: false, readHeld: false, heldReadAborts: 0 };
    // Keep this fault-injection case fast; production deadlines stay 8/12 seconds.
    AbortSignal.timeout = ms => originalTimeout(
      ms === 8000 && window.registryRecovery.read === "hang" || ms === 12000 && window.registryRecovery.write === "hang" ? 200 : ms,
    );
    const hang = signal => new Promise((_, reject) => {
      const abort = () => { window.registryRecovery.readAborts++; reject(signal.reason); };
      if (signal.aborted) abort(); else signal.addEventListener("abort", abort, { once: true });
    });
    window.fetch = async (input, init) => {
      const url = new URL(String(input), location.href);
      const state = window.registryRecovery;
      if (url.pathname === "/admin/client-connections" && url.searchParams.has("calendar")) {
        if (state.read === "hang") return hang(init.signal);
        if (state.read === "hold") {
          const response = await originalFetch(input, init);
          const body = await response.arrayBuffer();
          state.readHeld = true;
          init.signal.addEventListener("abort", () => { state.heldReadAborts++; }, { once: true });
          await new Promise(resolve => { window.releaseRegistryRead = resolve; });
          return new Response(body, { status: response.status, headers: response.headers });
        }
      }
      if (/\/admin\/client-connections\/[^/]+\/(rename|archive)$/.test(url.pathname) && init?.method === "POST") {
        state.writes++;
        const mode = state.write;
        if (mode === "hang") return hang(init.signal);
        const response = await originalFetch(input, init);
        if (mode === "lost") {
          await response.arrayBuffer();
          throw new TypeError("synthetic organization response loss");
        }
        if (mode === "hold") {
          const body = await response.arrayBuffer();
          state.held = true;
          await new Promise(resolve => { window.releaseRegistryWrite = resolve; });
          state.released = true;
          return new Response(body, { status: response.status, headers: response.headers });
        }
        return response;
      }
      return originalFetch(input, init);
    };
  });
  await h.open();
  const app = page.getByRole("region", { name: "应用连接", exact: true });
  const row = name => app.locator(".client-registry li").filter({ has: page.getByText(name, { exact: true }) });
  const dialog = page.getByRole("dialog", { name: "修改应用名称", exact: true });
  const openRename = async name => {
    const target = row(name);
    if (!await target.locator("details").evaluate(node => node.open)) await target.locator("summary").click();
    await btn(target, "修改名称").click();
    await dialog.waitFor();
  };
  const readAgain = async () => {
    await btn(app, "重新读取列表").click();
    await app.getByText("已重新读取列表，请核对当前名称和归档状态后再操作。", { exact: true }).waitFor();
  };

  await app.getByText(/暂时无法读取应用连接/).waitFor();
  assert.equal(await app.getByText("正在读取应用连接…", { exact: true }).count(), 0);
  assert.equal(await btn(app, "重新读取").isDisabled(), false);
  await page.evaluate(() => { window.registryRecovery.read = "normal"; });
  await btn(app, "重新读取").click();
  await row("整理恢复甲").waitFor();
  await row("整理恢复乙").waitFor();

  await page.evaluate(() => { window.registryRecovery.read = "hang"; });
  await btn(app, "刷新连接状态").click();
  await app.getByText(/当前保留上次读取的列表，状态可能已变化/).waitFor();
  assert.equal(await row("整理恢复甲").count(), 1, "a failed refresh must retain the last list");
  assert.equal(await row("整理恢复乙").count(), 1);
  assert.equal(await btn(app, "刷新连接状态").isDisabled(), false);
  await page.evaluate(() => { window.registryRecovery.read = "normal"; });
  await btn(app, "重新读取").click();
  await app.getByText(/暂时无法读取应用连接/).waitFor({ state: "hidden" });

  await openRename("整理恢复甲");
  await dialog.getByLabel("新名称").fill("改名响应丢失后已生效");
  await page.evaluate(() => { window.registryRecovery.write = "lost"; });
  await btn(dialog, "保存名称").click();
  await dialog.waitFor({ state: "hidden" });
  await app.getByText(/改名结果未确认/).waitFor();
  let current = await admin("client-connections");
  assert.equal(current.connections.find(item => item.id === first.connection.id).name, "改名响应丢失后已生效");
  assert.equal(await page.evaluate(() => window.registryRecovery.writes), 1);
  await readAgain();
  await row("改名响应丢失后已生效").waitFor();
  assert.equal(await page.evaluate(() => window.registryRecovery.writes), 1, "reconciliation must not replay a rename");

  const renamed = row("改名响应丢失后已生效");
  if (!await renamed.locator("details").evaluate(node => node.open)) await renamed.locator("summary").click();
  await btn(renamed, "归档此连接").click();
  await app.getByText(/归档结果未确认/).waitFor();
  current = await admin("client-connections");
  assert.equal(current.connections.find(item => item.id === first.connection.id).archived, true);
  await readAgain();
  await renamed.waitFor({ state: "hidden" });
  await app.getByLabel("显示范围").selectOption("archived");
  await renamed.waitFor();
  assert.equal(await page.evaluate(() => window.registryRecovery.writes), 2, "reconciliation must not replay an archive");
  await app.getByLabel("显示范围").selectOption("current");

  await openRename("整理恢复乙");
  await dialog.getByLabel("新名称").fill("不会提交的超时名称");
  await page.evaluate(() => { window.registryRecovery.write = "hang"; });
  await btn(dialog, "保存名称").click();
  await dialog.waitFor({ state: "hidden" });
  await app.getByText(/改名结果未确认/).waitFor();
  await readAgain();
  current = await admin("client-connections");
  assert.equal(current.connections.find(item => item.id === second.connection.id).name, "整理恢复乙");

  await openRename("整理恢复乙");
  await dialog.getByLabel("新名称").fill("迟到的改名结果");
  await page.evaluate(() => { window.registryRecovery.write = "hold"; });
  await btn(dialog, "保存名称").click();
  await page.waitForFunction(() => window.registryRecovery.held);
  await btn(dialog, "停止等待").click();
  await app.getByText(/已停止等待，更改可能已生效/).waitFor();
  await readAgain();
  await row("迟到的改名结果").waitFor();
  await openRename("迟到的改名结果");
  await dialog.getByLabel("新名称").fill("新草稿不被迟到响应覆盖");
  await page.evaluate(async () => {
    window.releaseRegistryWrite();
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  await page.waitForFunction(() => window.registryRecovery.released);
  assert.equal(await dialog.getByLabel("新名称").inputValue(), "新草稿不被迟到响应覆盖");
  assert.equal(await btn(dialog, "保存名称").isDisabled(), false);
  await btn(dialog, "取消").click();
  assert.equal(await page.evaluate(() => window.registryRecovery.writes), 4);

  // A delayed archive response must not overwrite a newer connection obtained
  // after closing its editor, nor cancel another read that is already running.
  await app.getByLabel("显示范围").selectOption("all");
  await page.evaluate(() => {
    window.registryRecovery.held = false;
    window.registryRecovery.released = false;
    window.registryRecovery.write = "hold";
  });
  const older = row("迟到的改名结果");
  if (!await older.locator("details").evaluate(node => node.open)) await older.locator("summary").click();
  await btn(older, "归档此连接").click();
  await page.waitForFunction(() => window.registryRecovery.held);
  current = await admin("client-connections");
  const archived = current.connections.find(item => item.id === second.connection.id);
  assert.equal(archived.archived, true);
  const newer = await admin("client-connections/" + archived.id + "/rename", {
    expected_revision: archived.revision, name: "较新连接状态",
  });
  assert.ok(newer.connection.revision > archived.revision);
  await older.getByRole("button", { name: /^查看连接/ }).click();
  await btn(page.getByRole("dialog", { name: "迟到的改名结果", exact: true }), "关闭").click();
  await row("较新连接状态").waitFor();

  await page.evaluate(() => { window.registryRecovery.read = "hold"; });
  await row("较新连接状态").getByRole("button", { name: /^查看连接/ }).click();
  await btn(page.getByRole("dialog", { name: "较新连接状态", exact: true }), "关闭").click();
  await page.waitForFunction(() => window.registryRecovery.readHeld);
  await page.evaluate(async () => {
    window.registryRecovery.read = "normal";
    window.releaseRegistryWrite();
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  await page.waitForFunction(() => window.registryRecovery.released);
  assert.equal(await page.evaluate(() => window.registryRecovery.heldReadAborts), 0, "an older write must not cancel a newer read");
  assert.equal(await row("较新连接状态").count(), 1, "an older write must not replace the newer connection");
  assert.equal(await older.count(), 0);
  await page.evaluate(() => { window.releaseRegistryRead(); });
  await app.getByText("正在刷新应用连接，当前显示上次读取结果…", { exact: true }).waitFor({ state: "hidden" });
  assert.equal(await page.evaluate(() => window.registryRecovery.writes), 5);
  assert.equal(h.count(), 0, "registry operations must not dispatch a model request");
  assert.deepEqual(errors, []);
  await page.setViewportSize({ width: 760, height: 530 });
  await shot(page, "registry-recovered");
  record("registry_recovery", {
    initial_read_timeout_recovers: true,
    refresh_timeout_retains_rows: true,
    lost_rename_reconciled_without_replay: true,
    lost_archive_reconciled_without_replay: true,
    hung_write_releases_dialog: true,
    cancelled_late_write_keeps_new_draft: true,
    lower_revision_response_ignored: true,
    newer_read_preserved: true,
    write_attempts: 5,
    model_dispatches: 0,
    injected_timeout_ms: 200,
    production_read_timeout_ms: 8000,
    production_write_timeout_ms: 12000,
  });
}
