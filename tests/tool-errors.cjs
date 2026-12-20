"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");

function plugin(id, fn) {
  const context = { module: { exports: {} } };
  const code = fs.readFileSync(path.join(__dirname, "../plugins", id, "index.js"), "utf8");
  vm.runInNewContext(code + (fn ? "\nmodule.exports.test = " + fn + ";" : ""), context, { timeout: 2000 });
  return context.module.exports;
}

async function main() {
  const error = { code: "rate_limit", param: "items[0].size", status: 429, message: "private" };
  const failed = { isError: true, structuredContent: { error }, content: [] };
  const ctx = {
    principal: { source: "channel", role: "owner", messageType: "private", senderId: "1", chatId: "onebot:private:1" },
    plugin: { id: "test" }, requestId: "req", deadlineAt: Date.now() + 60000,
    api: { getState: async () => undefined, callTool: async () => failed,
      getCapabilities: async () => ({ conversationBinding: { privateOwner: true, account: "bot" } }) },
    config: {}, input: { query: "示例" },
  };
  function valid(e) {
    return e.status === 429 && e.details.upstreamCode === "rate_limit" && e.details.upstreamParam === "items[0].size"
      && !e.message.includes("private") && /429/.test(e.message);
  }
  const bili = plugin("bilibili-explorer", "biliMediaResult");
  assert.throws(() => bili.test(failed, "video"), valid);
  const bridge = bili.test({ structuredContent: { status: "failed", failure: error, error: "private" } }, "frames");
  assert.equal(bridge.httpStatus, 429);
  assert.equal(bridge.upstreamCode, error.code);
  assert.equal(bridge.upstreamParam, error.param);
  assert.doesNotMatch(bridge.reason, /private/);
  for (const [id, fn, arg] of [["watch", "call", "watch_status"], ["computer-use", "step", "read"],
    ["meme-library", "engine", {}], ["android-roamer", "driver", {}]]) {
    await assert.rejects(plugin(id, fn).test(ctx, arg, {}), valid);
  }
  const search = plugin("search", "rpcFailure");
  assert.ok(valid(search.test("搜索", { error })));
  const unsafe = { status: 200, code: "ghp_12345678901234567890", param: "token=private" };
  assert.throws(() => bili.test({ success: false, structuredContent: { error: unsafe }, content: [{ type: "text", text: "private" }] }),
    e => !e.status && !e.details && !/private|ghp_/.test(e.message));
  const withTool = fn => ({ ...ctx, api: { ...ctx.api, callTool: fn } });
  const phone = plugin("android-roamer", "driver");
  const detail = { code: "DEVICE_LOCKED", beforeDispatch: true, message: "设备已锁定" };
  await assert.rejects(phone.test(withTool(async () => ({ isError: true, content: [{ type: "text", text: JSON.stringify(detail) }] })), {}),
    e => e.code === detail.code && e.beforeDispatch && e.message === detail.message);
  await assert.rejects(plugin("watch").watch_status(withTool(async () => ({ structuredContent: { status: "failed", stage: "访问受限", error } }))),
    e => e.code === "WATCH_JOB_FAILED" && e.status === 429 && /访问受限/.test(e.message));
  const wiki = plugin("memewiki");
  const miss = { structuredContent: { found: false } };
  assert.equal((await wiki.search(withTool(async () => miss))).found, false);
  const withWeb = fn => ({ ...withTool(fn), config: { searchServerId: "web", searchTool: "search" } });
  await assert.rejects(wiki.search(withWeb(async input => input.serverId ? failed : miss)), valid);
  const offline = { isError: true, structuredContent: { error: { code: "MEMEWIKI_HTTP_ERROR", status: 503 } } };
  await assert.rejects(wiki.search(withTool(async () => offline)), e => e.code === "MEMEWIKI_HTTP_ERROR" && e.status === 503);
  const web = withWeb(async input => input.serverId ? { content: [{ type: "text", text: "资料" }] } : offline);
  web.api.setState = async () => {};
  assert.equal((await wiki.search(web)).via, "search");
  const workshop = plugin("tool-workshop");
  const draft = code => workshop.manage({ ...ctx, input: { action: "draft", id: "demo", revision: 0, title: "test", description: "test",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }, code } });
  for (const [code, actual] of [["文".repeat(16001), "48003"], ["x".repeat(48001), "48001"]]) {
    await assert.rejects(draft(code), e => e.code === "WORKSHOP_BYTE_LIMIT" && e.message.includes(actual) && /48000/.test(e.message));
  }
  const toolbox = plugin("random-toolbox");
  const pick = async data => (await toolbox.handle({ command: { name: "pick" }, principal: { groupId: "g" },
    api: { getCapabilities: async () => ({ groupMemberList: true }), listGroupMembers: async () => data } })).text;
  assert.match(await pick({ members: Array.from({ length: 5001 }, (_, id) => ({ userId: String(id) })) }), /5000/);
  assert.match(await pick({ members: [], truncated: true }), /部分/);
  assert.match(await pick({ members: [], nextCursor: "more" }), /64/);
  assert.match(await pick({}), /格式/);
  console.log("plugin error reporting passed");
}
main().catch(error => { console.error(error); process.exitCode = 1; });
