import assert from "node:assert/strict";

// Exercise the UI for OS decisions a caller cannot safely force on a real user's account.
export async function verifyLoginItem(page) {
  await page.reload();
  await page.evaluate(() => {
    const core = window.__TAURI__.core;
    const original = core.invoke;
    const test = window.loginItemTest = {
      state: "not-found", actions: [], failNext: false,
      restore() { core.invoke = original; delete window.loginItemTest; },
    };
    core.invoke = async (name, args) => {
      if (name !== "mac_login_item") return original(name, args);
      test.actions.push(args.action);
      if (test.failNext) { test.failNext = false; throw new Error("test failure"); }
      if (args.action === "enable") test.state = "approval";
      if (args.action === "disable") test.state = "off";
      return test.state;
    };
  });
  try {
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("button", { name: "登录与连接", exact: true }).click();
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    const panel = page.getByRole("region", { name: "登录 Mac 时启动网关" });
    const button = name => panel.getByRole("button", { name, exact: true });
    await button("开启登录启动").click();
    await panel.getByText("等待你在系统设置中允许 Aubridge").waitFor();
    await button("打开系统登录项").click();
    // Model a separate approval in System Settings, then bring Aubridge forward.
    await page.evaluate(() => { window.loginItemTest.state = "on"; window.dispatchEvent(new Event("focus")); });
    await panel.getByText("系统登录项已开启").waitFor();
    await button("关闭登录启动").click();
    await panel.getByText("系统登录项已关闭").waitFor();
    await page.evaluate(() => { window.loginItemTest.failNext = true; });
    await button("重新读取登录项").click();
    await panel.getByText(/暂时无法读取系统登录项/).waitFor();
    await button("重新读取登录项").click();
    await panel.getByText("系统登录项已关闭").waitFor();
    const actions = await page.evaluate(() => window.loginItemTest.actions);
    assert.deepEqual(actions.filter(action => action !== "status"), ["enable", "settings", "disable"]);
  } finally {
    await page.evaluate(() => window.loginItemTest.restore());
  }
}
