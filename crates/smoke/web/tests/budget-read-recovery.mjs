import assert from "node:assert/strict";

export async function verifyBudgetReadRecovery({start, btn, record, shot}) {
  const host = await start("budget-read-recovery");
  await host.authorize();
  const {page, admin} = host;
  const errors = [];
  page.on("pageerror", error => errors.push(error.name));
  const a = await admin("client-connections", {id:"budget-read-a", name:"用量读取恢复"});
  const b = await admin("client-connections", {id:"budget-read-b", name:"独立用量连接"});
  for (const [grant, dailyCalls] of [[a, 3], [b, 9]]) {
    const endpoint = "client-connections/" + grant.connection.id + "/budget";
    const current = await admin(endpoint);
    await admin(endpoint, {expected_revision:current.revision, policy:{...current.policy, daily_calls:dailyCalls}});
  }
  await page.addInitScript(() => {
    const originalFetch = window.fetch, originalTimeout = AbortSignal.timeout.bind(AbortSignal);
    window.budgetFault = {mode:"hang", deadlineMs:1000, target:"budget-read-a", loseWrite:false, lateWrite:false, reads:0, aborts:0, writes:0};
    // Accelerate only fault-injected reads; production retains its 8 second deadline.
    AbortSignal.timeout = milliseconds => originalTimeout(milliseconds === 8000 && window.budgetFault.mode === "hang"
      ? window.budgetFault.deadlineMs : milliseconds);
    window.fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input.url, location.href);
      const fault = window.budgetFault;
      if (url.pathname !== "/admin/client-connections/" + fault.target + "/budget") return originalFetch(input, init);
      if ((init?.method ?? "GET") === "POST") {
        fault.writes++;
        const response = await originalFetch(input, init);
        if (fault.loseWrite) {
          fault.loseWrite = false;
          await response.arrayBuffer();
          fault.mode = "hang";
          throw new TypeError("synthetic lost budget save response");
        }
        if (fault.lateWrite) {
          fault.lateWrite = false;
          return new Promise(resolve => { window.releaseBudgetWrite = () => resolve(response); });
        }
        return response;
      }
      fault.reads++;
      if (fault.mode === "hang") return new Promise((_, reject) => {
        const aborted = () => { fault.aborts++; reject(init.signal.reason); };
        if (init.signal.aborted) aborted(); else init.signal.addEventListener("abort", aborted, {once:true});
      });
      const response = await originalFetch(input, init);
      if (fault.mode === "late") return new Promise(resolve => { window.releaseBudgetRead = () => resolve(response); });
      return response;
    };
  });
  await host.open();
  const dialog = page.getByRole("dialog");
  const section = dialog.getByRole("region", {name:"此应用的用量保护", exact:true});
  const open = async grant => {
    await page.locator(".client-registry li").filter({has:page.getByText(grant.connection.name, {exact:true})})
      .getByRole("button", {name:/^查看连接/}).click();
    await btn(dialog, "用量保护").click();
  };
  const close = async () => { await btn(dialog, "关闭").click(); await dialog.waitFor({state:"hidden"}); };
  const refreshed = async dailyCalls => {
    await section.getByText(new RegExp("每日请求次数上限 " + dailyCalls + "(?:$| · )")).waitFor();
    await btn(section, "设置用量保护").click({trial:true});
    assert.equal(await btn(section, "设置用量保护").isDisabled(), false);
  };

  await open(a);
  await section.getByText("正在读取用量保护…", {exact:true}).waitFor();
  await section.getByText("用量保护读取超时，请重新刷新。", {exact:true}).waitFor();
  assert.equal(await btn(section, "刷新用量").isDisabled(), false);
  assert.equal(await section.getByText("正在读取用量保护…", {exact:true}).count(), 0);
  await page.evaluate(() => { window.budgetFault.mode = "pass"; });
  await btn(section, "刷新用量").click();
  await refreshed(3);

  await page.evaluate(() => { window.budgetFault.mode = "hang"; window.budgetFault.deadlineMs = 200; });
  await btn(section, "刷新用量").click();
  await section.getByText(/用量保护读取超时.*上次读取的数据/).waitFor();
  await section.getByText(/每日请求次数上限 3(?:$| · )/).waitFor();
  assert.equal(await btn(section, "设置用量保护").isDisabled(), true, "stale policy must be refreshed before editing");
  await page.evaluate(() => { window.budgetFault.mode = "pass"; });
  await btn(section, "刷新用量").click();
  await refreshed(3);

  await btn(section, "设置用量保护").click();
  await section.getByLabel("每日请求次数上限", {exact:true}).fill("4");
  await page.evaluate(() => { window.budgetFault.loseWrite = true; });
  await btn(section, "保存用量保护").click();
  await section.getByText(/未能确认保存结果/).waitFor();
  await section.getByText(/用量保护读取超时.*上次读取的数据/).waitFor();
  assert.equal(await section.getByText("已保存，只影响这个应用。", {exact:true}).count(), 0);
  assert.equal(await btn(section, "设置用量保护").isDisabled(), true);
  assert.equal((await admin("client-connections/budget-read-a/budget")).policy.daily_calls, 4);
  assert.equal(await page.evaluate(() => window.budgetFault.writes), 1, "unknown save must not be replayed");
  await page.evaluate(() => { window.budgetFault.mode = "pass"; });
  await btn(section, "刷新用量").click();
  await refreshed(4);
  await section.getByText(/已重新读取当前生效的用量保护/).waitFor();

  await page.evaluate(() => { window.budgetFault.mode = "late"; });
  await btn(section, "刷新用量").click();
  await page.waitForFunction(() => typeof window.releaseBudgetRead === "function");
  await close();
  await open(b);
  await refreshed(9);
  await page.evaluate(async () => { window.releaseBudgetRead(); await new Promise(resolve => setTimeout(resolve, 0)); });
  await refreshed(9);
  assert.equal(await section.getByText(/每日请求次数上限 4(?:$| · )/).count(), 0, "old connection read must not replace current connection");
  await close();

  await page.evaluate(() => { window.budgetFault.mode = "pass"; window.budgetFault.lateWrite = true; });
  await open(a);
  await refreshed(4);
  await btn(section, "设置用量保护").click();
  await section.getByLabel("每日请求次数上限", {exact:true}).fill("5");
  await btn(section, "保存用量保护").click();
  await page.waitForFunction(() => typeof window.releaseBudgetWrite === "function");
  await close();
  await open(b);
  await refreshed(9);
  await page.evaluate(async () => { window.releaseBudgetWrite(); await new Promise(resolve => setTimeout(resolve, 0)); });
  await refreshed(9);
  assert.equal(await section.getByText("已保存，只影响这个应用。", {exact:true}).count(), 0);
  assert.equal(await page.evaluate(() => window.budgetFault.writes), 2);
  assert.ok(await page.evaluate(() => window.budgetFault.aborts >= 3));
  assert.equal(host.count(), 0, "usage recovery must not dispatch model requests");
  assert.deepEqual(errors, []);
  await shot(page, "budget-read-recovery");
  record("budget_read_recovery", {
    initial_timeout:true, retained_stale_report:true, unknown_save_reconciled:true,
    late_read_ignored:true, late_save_ignored:true, automatic_write_replays:0,
    production_read_timeout_ms:8000, injected_timeout_ms:[1000, 200], model_dispatches:0,
  });
}
