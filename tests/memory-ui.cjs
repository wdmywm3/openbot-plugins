"use strict";
const assert = require("node:assert/strict"), path = require("node:path");
module.exports = async ({ fromHost, runtime, channel, plugin, action, scope, root, directoryPicks, legacyRunId }) => {
  const { chromium, expect } = fromHost("playwright/test"), browser = await chromium.launch({ headless: true,
    executablePath: process.env.OPENBOT_CHROMIUM_PATH || undefined });
  let page;
  try {
    page = await browser.newPage({ viewport: { width: 1060, height: 760 } }); const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await require("./helpers/view-host.cjs")({ page, hostRequire: fromHost, runtime, channel, plugin });
    await page.locator(".channel-edit-tabs").getByRole("button", { name: "记忆", exact: true }).click();
    await page.getByRole("navigation", { name: "页面内容" }).getByRole("button", { name: "整理", exact: true }).click();
    const view = page.frameLocator('iframe[title="记忆整理"]');
    await expect(view.locator("#chat")).toBeVisible();
    await expect(view.locator("#chat option")).not.toHaveCount(1);
    await view.locator("#chat").selectOption(scope.chatId);
    await expect(view.locator("#items .item")).not.toHaveCount(0);
    await view.locator("#skills > summary").click();
    await expect(view.locator("#skill-items")).toContainText("按版本去重统计反馈");
    const shared = view.locator("#skill-items details").filter({hasText:"核对多场报名"});
    await shared.locator("summary").click();
    const save = shared.getByRole("button", { name:"导出技能", exact:true });
    await expect(view.getByRole("button", { name:"导出技能", exact:true })).toHaveCount(1);
    const file = path.join(root, "reconcile-registrations", "SKILL.md");
    let dismiss;
    directoryPicks.push(new Promise(resolve => { dismiss = resolve; }));
    await save.click();
    await expect(save).toBeDisabled();
    dismiss(null);
    await expect(save).toBeEnabled();
    assert(!require("node:fs").existsSync(file));
    await expect(view.locator("#error")).toBeEmpty();
    await save.click();
    await expect.poll(() => require("node:fs").existsSync(file)).toBe(true);
    assert.match(require("node:fs").readFileSync(file,"utf8"), /按场次和报名编号去重/);
    await save.click();
    await expect(view.locator("#error")).toContainText("同名");
    await shared.locator("summary").click();
    await view.locator("#skill-log > summary").click();
    await expect(view.locator("#skill-events")).toContainText("使用");
    await view.locator("#skills > summary").click();
    await view.locator("#research-log > summary").click();
    await expect(view.locator("#research-events")).toContainText("已修订 1 项技能");
    await expect(view.locator("#research-events")).toContainText("缺少唯一标识时");
    await view.locator("#research-events details > summary").first().click();
    await expect(view.locator("#research-events")).toContainText("https://docs.example/distinct");
    await expect(view.locator("#research-events")).toContainText("无法按标识可靠去重");
    await view.locator("#research-log > summary").click();
    const runs = (await runtime.runPluginAction(channel, plugin, action("list"), { chatId: scope.chatId })).runs.items;
    const index = legacyRunId ? runs.findIndex(run => run.id === legacyRunId) : 0;
    assert(index >= 0, "the imported journal remains in the public run list alongside new idle runs");
    await view.locator("#items .item").nth(index).locator("button").first().click();
    const details = page.frameLocator('iframe[title="整理记录"]');
    await expect(details.locator("#events")).toContainText("迁移后仍能读到的运行日志");
    await expect(details.locator("#events")).toContainText("长日志分页开头");
    while (await details.getByRole("button", { name: "继续阅读", exact: true }).count()) {
      const remaining = details.getByRole("button", { name: "继续阅读", exact: true }).filter({ visible: true });
      if (!await remaining.count()) break;
      const previousLength = (await details.locator("#events").innerText()).length;
      await remaining.first().click();
      await expect.poll(async () => (await details.locator("#events").innerText()).length).toBeGreaterThan(previousLength);
      await expect(details.locator("#error")).not.toBeVisible();
      await expect(page.getByRole("dialog", { name: "整理记录", exact: true }).getByRole("button", { name: "关闭", exact: true })).toBeEnabled();
    }
    await expect(details.locator("#events")).toContainText("长日志分页结尾");
    await page.getByRole("dialog", { name: "整理记录", exact: true }).getByRole("button", { name: "关闭弹窗" }).click();
    await view.locator("#inherit").selectOption("override");
    if (await view.locator("#enabled").getAttribute("aria-checked") !== "true") await view.locator("#enabled").click();
    await expect(view.locator("#research")).toHaveValue("auto");
    await view.locator("#research").selectOption("search");
    await view.locator("#schedule").selectOption("daily"); await view.locator("#daily-time").fill("04:30");
    await expect(view.locator("#save-status")).toHaveText("已保存");
    await expect(view.locator("#daily-time")).toHaveValue("04:30");
    await expect.poll(async () => (await runtime.runPluginAction(channel, plugin, action("list"), {chatId: scope.chatId})).settings.research).toBe("search");
    await view.locator("#advanced > summary").click();
    await view.locator("#start-now").click();
    await page.getByRole("dialog", { name: "跳过此前记录", exact: true }).getByRole("button", { name: "跳过", exact: true }).click();
    await expect(view.locator("#scan-start")).toContainText("整理起点更新于");
    await expect(view.locator("#error")).not.toBeVisible(); assert.deepEqual(errors, []);
    if (process.env.OPENBOT_MEMORY_UI_SCREENSHOT) {
      await view.locator("#advanced > summary").click();
      await view.locator("#chat").scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.resolve(process.env.OPENBOT_MEMORY_UI_SCREENSHOT), fullPage: true });
    }
    console.log("Memory Plus UI: browser reads actual migrated journals and changes strategy settings through public desktop actions passed");
  } catch (error) {
    if (page) await page.screenshot({ path: path.join(path.dirname(fromHost.resolve("./package.json")), "artifacts/memory-plugin-ui-error.png"), fullPage: true }).catch(() => {});
    throw error;
  } finally { await browser.close(); }
};
