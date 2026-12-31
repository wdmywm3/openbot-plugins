"use strict";
const assert = require("node:assert/strict");
const { handle } = require("../plugins/group-digest/index.js");

(async () => {
  const calls = [], reports = [];
  const ctx = { message: { id: "group-message" }, api: {
    async runAgent(input) {
      calls.push(input);
      return { outcome: "completed", summary: "周五提交清单", data: { delivery: "flush" } };
    },
    async publishConversationEvent(input) { reports.push(input); return { accepted: true }; },
  } };
  const main = await handle({ ...ctx, args: "主 Bot：周报" });
  assert.match(main.agent.content, /周报/);
  assert.equal(calls.length, 0);
  assert.equal(await handle({ ...ctx, config: { wakeTarget: "main" }, args: "副Bot 周报" }), null);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].tools, []);
  assert.equal(calls[0].externalContent[0].content, "周报");
  assert.equal(reports.length, 1);
  assert.equal(reports[0].reportTo, "main");
  assert.equal(reports[0].delivery, "flush");
  assert.match(reports[0].text, /周五提交清单/);
  console.log("Group digest routing passed");
})().catch(error => { console.error(error); process.exitCode = 1; });
