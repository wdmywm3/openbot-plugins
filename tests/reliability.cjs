"use strict";
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const load = id => { const module = { exports: {} }; vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../plugins", id, "index.js"), "utf8"), { module }); return module.exports; };
const clone = value => value === undefined ? value : structuredClone(value);
function stateApi(initial = {}) {
  const state = new Map(Object.entries(initial)), reads = [], writes = [];
  return { state, reads, writes, api: {
    getState: async key => { reads.push(key); return clone(state.get(key)); },
    setState: async (key, value) => { writes.push(key); state.set(key, clone(value)); return value; },
    updateState: async (key, update) => { const value = update(clone(state.get(key))); writes.push(key); state.set(key, clone(value)); return clone(value); },
  } };
}
(async () => {
  const checkin = load("daily-checkin"), sign = stateApi();
  const ctx = id => ({ command: { name: "checkin" }, message: { sender: { id, name: id } }, principal: { senderId: id }, config: { minPoints: 10, maxPoints: 10 }, api: sign.api });
  const same = await Promise.all(Array.from({ length: 20 }, () => checkin.handle(ctx("same"))));
  assert.equal(sign.state.get("checkin:user:same").points, 10); assert.equal(same.filter(value => value.text.includes("签到成功")).length, 1);
  await Promise.all(Array.from({ length: 40 }, (_, n) => checkin.handle(ctx(`u${n}`))));
  assert.equal([...sign.state.keys()].filter(key => key.startsWith("checkin:user:")).length, 41);
  const before = sign.reads.filter(key => key === "checkins").length; await checkin.handle(ctx("same"));
  assert.equal(sign.reads.filter(key => key === "checkins").length, before, "migrated users no longer load the old full-chat map");
  assert.equal(sign.writes.includes("checkins"), false); assert.equal(sign.state.get("checkin:ranking").length, 20);
  const legacy = stateApi({ checkins: { old: { userId: "old", name: "Old", day: 0, points: 100, streak: 2 } } });
  await checkin.handle({ ...ctx("old"), api: legacy.api }); assert.equal(legacy.state.get("checkin:user:old").points, 110);
  assert.equal(legacy.state.get("checkins").old.points, 100, "legacy data is preserved");
  const stored = new Map();
  let batches = 0;
  const durable = ctx("today");
  durable.api = { ...sign.api, database: async input => {
    if (input.action === "get") return { record: clone(stored.get(input.collection)) };
    assert.equal(input.action, "batch"); batches++;
    for (const op of input.operations) stored.set(op.collection, { revision: batches, value: clone(op.value) });
  } };
  await checkin.handle(durable);
  for (let i = 0; i < 10; i++) assert.match((await checkin.handle(durable)).text, /已.*签到/);
  assert.equal(batches, 1);
  stored.get("ranking").value = [];
  await checkin.handle(durable);
  assert.equal(batches, 2);
  assert.equal(stored.get("ranking").value[0].points, 10);

  const dice = load("dice-maiden"), rolls = stateApi();
  let card = { revision: 1, value: { SAN: 60 } };
  const checkSan = () => dice.handle({ command: { name: "sc" }, principal: { senderId: "player" }, args: "1/1",
    config: { statsEnabled: false }, api: { database: async input => {
      if (input.action === "put") {
        if (input.expectedRevision !== card.revision) throw Error("记录已改变");
        card = { revision: card.revision + 1, value: clone(input.value) };
      }
      return { record: clone(card) };
    } } });
  const concurrent = await Promise.all([checkSan(), checkSan()]);
  assert.equal(card.value.SAN, 58);
  assert.match(JSON.stringify(concurrent), /59 -> 58/);
  const growth = { exports: {} };
  let rolled = 0;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../plugins/dice-maiden/index.js"), "utf8"),
    { module: growth, Math: Object.assign(Object.create(Math), { random() { rolled++; return 0.999; } }) });
  const skills = stateApi({ character: { "侦查": 50 } });
  const grow = () => growth.exports.handle({ command: { name: "en" }, config: { statsEnabled: false }, args: "侦查", api: skills.api });
  await Promise.all([grow(), grow()]);
  assert.equal(skills.state.get("character")["侦查"], 70); assert.equal(rolled, 4);
  await Promise.all(Array.from({ length: 40 }, () => dice.handle({ command: { name: "roll" }, args: "1d6", config: {}, api: rolls.api })));
  assert.equal(rolls.state.get("stats").commands, 40); assert.equal(rolls.state.get("stats").dice, 40);
  const noGroupActions = { ...rolls.api, getCapabilities: async () => ({ qqActions: [], groupMemberPrivateMessage: false }), callQq: () => assert.fail("unavailable QQ action") };
  const hiddenRoll = { command: { name: "rh" }, args: "1d6", message: { chatId: "onebot:group:123" }, principal: { senderId: "456" }, config: {} };
  assert.match(JSON.stringify(await dice.handle({ ...hiddenRoll, api: noGroupActions })), /私聊中/);
  const privateApi = { ...rolls.api, getCapabilities: async () => ({ qqActions: ["send_private_msg"], groupMemberPrivateMessage: true }),
    callQq: async (action, params) => {
      assert.equal(action, "send_private_msg"); assert.equal(params.user_id, "456");
      assert.match(params.message[0].data.text, /^暗骰结果：/);
      return { status: "ok", data: { message_id: "private-receipt" } };
    } };
  assert.match(JSON.stringify(await dice.handle({ ...hiddenRoll, api: privateApi })), /暗骰结果已私聊发送/);
  assert.match(JSON.stringify(await dice.handle({ ...hiddenRoll, api: { ...privateApi, callQq: async () => ({ status: "canceled" }) } })), /未确认暗骰结果已送达/);
  const failed = await dice.handle({ ...hiddenRoll, api: { ...privateApi, callQq: async () => { throw Error("私发失败，暗骰 1d6 = 3"); } } });
  assert.match(JSON.stringify(failed), /未确认暗骰结果已送达/);
  assert.doesNotMatch(JSON.stringify(failed), /1d6 = 3/);
  const random = load("random-toolbox");
  for (const [args, pattern] of [["1-10", /^1 到 10/], ["-5 -1", /^-5 到 -1/], ["-5--1", /^-5 到 -1/],
    ["0 0", /^0 到 0/], ["", /^1 到 100/], ["0", /正整数/], ["3.5", /正整数/], ["abc", /正整数/]]) {
    assert.match((await random.handle({ command: { name: "random" }, args })).text, pattern);
  }
  const pick = { command: { name: "pickmember" }, principal: { groupId: "OPEN_ID" } };
  assert.match((await random.handle({ ...pick, api: noGroupActions })).text, /无法读取/);
  assert.ok((await random.handle({ command: { name: "coin" }, api: noGroupActions })).text);
  const cursors = [];
  const selected = await random.handle({ ...pick, api: { getCapabilities: async () => ({ qqActions: ["get_group_member_list"] }), callQq: async (action, params) => {
    assert.equal(action, "get_group_member_list"); assert.equal(params.group_id, "OPEN_ID"); assert.equal(params.limit, 5000);
    cursors.push(params.cursor);
    return params.cursor ? { data: [{ user_id: "U_456", nickname: "Alice" }] } : { data: [], next_cursor: "page-two" };
  } } });
  assert.deepEqual(cursors, [undefined, "page-two"]);
  assert.equal(selected.segments[0].data.qq, "U_456");

  const monitor = load("content-monitor");
  function monitoring(result) {
    const f = stateApi({ cursors: { s: { initializedAt: 1, seenIds: ["old"], pendingDeliveries: {}, lastError: "old outage" } } });
    let calls = 0, current = result;
    const ctx = { config: { requestIntervalMs: 0, subscriptions: [{ id: "s", provider: "rss", source: "https://fixture.invalid/feed", targetChatIds: ["onebot:group:OPEN_ID-a_b"] }] },
      api: { ...f.api, fetchText: async () => '<rss><item><guid>new</guid><title>Fresh</title><link>https://fixture.invalid/new</link></item></rss>',
        push: async () => { calls++; if (current instanceof Error) throw current; return current; } } };
    return { ...f, ctx, calls: () => calls, result: value => { current = value; }, cursor: () => f.state.get("cursors").s };
  }
  for (const mode of ["auto", "main", "deputy", "piggyback", "silent"]) {
    const f = monitoring(null), notices = [];
    f.ctx.config.subscriptions[0].reportMode = mode;
    f.ctx.api.publishConversationEvent = async input => {
      notices.push(input);
      if (notices.length === 1) throw Error("lost acknowledgement");
      return { accepted: true, id: "accepted" };
    };
    await monitor.poll(f.ctx);
    await monitor.poll(f.ctx, { force: true });
    assert.equal(f.calls(), 0);
    assert.equal(f.cursor().seenIds.includes("new"), true);
    if (mode === "silent") { assert.equal(notices.length, 0); continue; }
    assert.equal(notices.length, 2);
    assert.deepEqual(notices[1], notices[0]);
    assert.equal(notices[0].reportTo, mode === "piggyback" ? "main" : mode);
    if (mode === "piggyback") assert.equal(notices[0].delivery, mode);
  }
  {
    const f = monitoring(null), attempts = [], ids = [];
    let enabled = false;
    const inactive = "onebot:group:A", active = "onebot:group:B", topic = active + ":thread:demo";
    Object.assign(f.ctx.config.subscriptions[0], { reportMode: "deputy", targetChatIds: [inactive, active, topic] });
    f.ctx.api.publishConversationEvent = async input => {
      attempts.push(input.chatId);
      ids.push(input.id);
      if (!enabled && input.chatId === inactive) throw Object.assign(Error("管家未开启"), { code: "DISABLED" });
      return { accepted: true, id: "accepted:" + input.chatId };
    };
    await monitor.poll(f.ctx);
    assert.deepEqual(attempts, [inactive, active, topic]);
    assert.match(f.cursor().lastError, /onebot:group:A/);
    assert.equal(f.cursor().lastErrorCode, "DISABLED");
    const first = await f.ctx.api.fetchText();
    f.ctx.api.fetchText = async () => first.replace("</rss>", "<item><guid>second</guid><title>Second</title></item></rss>");
    await monitor.poll(f.ctx);
    assert.deepEqual(attempts, [inactive, active, topic, inactive, inactive, active, topic]);
    assert.equal(ids[0], ids[3]);
    assert.notEqual(ids[0], ids[4]);
    enabled = true;
    f.ctx.config.subscriptions[0].targetChatIds.push("onebot:group:late");
    await monitor.poll(f.ctx);
    assert.deepEqual(attempts.slice(7), [inactive, inactive]);
    assert.deepEqual(ids.slice(7), [ids[0], ids[4]]);
    assert.equal(f.cursor().lastError, "");
    assert.deepEqual(f.cursor().pendingDeliveries, {});
    assert.equal(f.calls(), 0);
  }
  for (const [result, detail] of [[{ skipped: true, reason: "disabled_for_chat" }, "插件在目标聊天中不可用"],
    [{ skipped: true }, "宿主跳过了本次推送"], [{ networkStatus: "canceled" }, "已取消发送"]]) {
    const f = monitoring(result); assert.equal((await monitor.poll(f.ctx)).pushed, 0);
    assert((await monitor.handle(f.ctx)).text.includes(detail));
    assert.equal(f.cursor().seenIds.includes("new"), false); assert.equal(Object.keys(f.cursor().pendingDeliveries).length, 1);
    f.result({ networkStatus: "sent" }); await monitor.handle({ ...f.ctx, command: { name: "monitorcheck" } });
    assert.equal(f.calls(), 2); assert.equal(f.cursor().seenIds.includes("new"), true); assert.equal(f.cursor().lastError, "");
  }
  for (const result of [{ networkStatus: "pending" }, { networkStatus: "failed" }, new Error("connection lost after send")]) {
    const f = monitoring(result); assert.equal((await monitor.poll(f.ctx)).pushed, 0);
    await monitor.handle({ ...f.ctx, command: { name: "monitorcheck" } }); assert.equal(f.calls(), 1, "unknown delivery never automatically repeats");
    assert.match((await monitor.handle(f.ctx)).text, /monitorresolve/);
    const event = Object.keys(f.cursor().pendingDeliveries)[0];
    await monitor.handle({ ...f.ctx, command: { name: "monitorresolve" }, args: `s ${encodeURIComponent(event)} onebot:group:OPEN_ID-a_b delivered` });
    await monitor.handle({ ...f.ctx, command: { name: "monitorcheck" } }); assert.equal(f.calls(), 1); assert.equal(f.cursor().seenIds.includes("new"), true);
  }
  const retry = monitoring({ networkStatus: "pending" }); await monitor.poll(retry.ctx);
  for (const [receipt, reason] of [
    [{ networkStatus: "partial", note: "附件发送失败" }, "仅部分送达（附件发送失败）"],
    [{ networkStatus: "queued" }, "上游状态为 queued"],
    [{ networkStatus: "failed", code: "SEND_REFUSED", note: "连接已关闭" }, "上游状态为 failed（连接已关闭）"],
    [{}, "未收到送达状态"], [null, "未收到送达状态"],
  ]) {
    const scenario = monitoring(receipt);
    const check = await monitor.handle({ ...scenario.ctx, command: { name: "monitorcheck" } });
    assert(check.text.includes("推送 0 条") && check.text.includes(reason));
    await monitor.handle({ ...scenario.ctx, command: { name: "monitorcheck" } });
    assert((await monitor.handle(scenario.ctx)).text.includes(reason));
    assert.equal(scenario.cursor().lastErrorCode, receipt?.code || "");
    assert.equal(scenario.calls(), 1);
    assert(!scenario.cursor().seenIds.includes("new"));
  }
  assert.equal((await monitor.poll(monitoring({ networkStatus: "ok" }).ctx)).pushed, 1);
  const retryKey = Object.keys(retry.cursor().pendingDeliveries)[0];
  await monitor.handle({ ...retry.ctx, command: { name: "monitorresolve" }, args: `s ${encodeURIComponent(retryKey)} onebot:group:OPEN_ID-a_b retry` });
  retry.result({ networkStatus: "sent" }); await monitor.handle({ ...retry.ctx, command: { name: "monitorcheck" } }); assert.equal(retry.calls(), 2);
  const partial = monitoring({ networkStatus: "sent" }), recipients = []; let refuseSecond = true;
  partial.ctx.config.subscriptions[0].targetChatIds.push("onebot:group:123");
  partial.ctx.api.push = async chat => { recipients.push(chat); return refuseSecond && chat.endsWith(":123") ? { skipped: true } : { networkStatus: "sent" }; };
  await monitor.poll(partial.ctx); refuseSecond = false;
  await monitor.handle({ ...partial.ctx, command: { name: "monitorcheck" } });
  assert.deepEqual(recipients, ["onebot:group:OPEN_ID-a_b", "onebot:group:123", "onebot:group:123"], "retry only the destination that was not sent");
  const semantic = monitoring({ networkStatus: "sent" }); let vectorCalls = 0;
  const wechat = monitoring({ networkStatus: "sent" });
  const wechatTarget = "onebot:private:owner@im.wechat";
  const targetSchema = require("../plugins/content-monitor/plugin.json").configSchema.properties.subscriptions.items.properties.targetChatIds.items;
  assert.ok(!targetSchema.pattern || new RegExp(targetSchema.pattern).test(wechatTarget));
  wechat.ctx.config.subscriptions[0].targetChatIds = [wechatTarget];
  const targets = [];
  wechat.ctx.api.push = async id => { targets.push(id); return { networkStatus: "sent" }; };
  assert.match((await monitor.handle({ ...wechat.ctx, command: { name: "monitorcheck" } })).text, /已检查 1\/1 个订阅，推送 1 条/);
  await monitor.poll(wechat.ctx);
  assert.deepEqual(targets, [wechatTarget]);
  const unbound = monitoring(Object.assign(new Error("微信推送只能发送到当前绑定的私聊"), { code: "PLUGIN_PUSH_UNBOUND_CHAT" }));
  unbound.ctx.config.subscriptions[0].targetChatIds = [wechatTarget];
  await monitor.poll(unbound.ctx);
  assert.match((await monitor.handle(unbound.ctx)).text, /微信推送只能发送到当前绑定的私聊/);
  assert.deepEqual(Object.values(unbound.cursor().pendingDeliveries)[0].uncertainChatIds, []);
  Object.assign(semantic.ctx.config.subscriptions[0], { semantic: true, include: ["新鲜资讯"] });
  semantic.ctx.api.getCapabilities = async () => ({ features: { hybridRetrieval: true } });
  semantic.ctx.api.vectorIndex = async input => { vectorCalls++; return input.action === "sync" ? { indexed: 1 } : { matches: [{ id: "0", similarity: 0.9 }] }; };
  await monitor.poll(semantic.ctx); assert.equal(semantic.calls(), 1); assert(vectorCalls >= 2, "semantic filter runs inside the restricted plugin VM");
  await monitor.handle({ ...semantic.ctx, command: { name: "monitorcheck" } }); assert.equal(semantic.calls(), 1, "semantic hits preserve delivery deduplication");
  assert.equal(vectorCalls, 2, "already seen items skip synchronization and ranking");
  const feed = ids => "<rss>" + ids.map(id => `<item><guid>${id}</guid><title>${id}</title></item>`).join("") + "</rss>";
  const sample = monitoring({ networkStatus: "sent" });
  Object.assign(sample.ctx.config.subscriptions[0], { semantic: true, include: ["literal"] });
  sample.ctx.api.getCapabilities = semantic.ctx.api.getCapabilities;
  let ids = ["old", "a", "b", "b", "literal"], syncs = 0, ranks = 0, available = false;
  sample.ctx.api.fetchText = async () => feed(ids);
  sample.ctx.api.vectorIndex = async input => {
    if (input.action === "sync") { syncs++; return { indexed: 1 }; }
    ranks++;
    if (!available) throw Object.assign(Error("private"), { code: "OFFLINE" });
    return { mode: "hybrid", matches: [{ similarity: 0.91 }] };
  };
  await monitor.poll(sample.ctx);
  assert.equal(syncs, 1); assert.equal(ranks, 2); assert.equal(sample.calls(), 1);
  assert.equal(sample.cursor().lastErrorCode, "OFFLINE");
  assert.match((await monitor.handle(sample.ctx)).text, /2 条更新待语义复查/);
  assert(!sample.cursor().seenIds.includes("a"));
  ids = ["b"]; available = true;
  await monitor.poll(sample.ctx);
  assert.equal(sample.calls(), 3, "an item missing from the next feed is still retried");
  assert.equal(sample.cursor().pendingFilters.length, 0);
  ids = ["a", "b", "c", "c"]; await monitor.poll(sample.ctx);
  assert.equal(sample.calls(), 4); assert.equal(syncs, 2);
  sample.ctx.config.subscriptions[0].include = ["changed"];
  ids = ["d"]; await monitor.poll(sample.ctx);
  assert.equal(syncs, 3, "changing keywords invalidates the index");
  const paused = monitoring({ networkStatus: "sent" });
  Object.assign(paused.ctx.config.subscriptions[0], { semantic: true, include: ["literal"] });
  paused.ctx.api.getCapabilities = semantic.ctx.api.getCapabilities;
  let failures = 0;
  paused.ctx.api.vectorIndex = async () => { failures++; throw Error("offline"); };
  for (let i = 0; i < 5; i++) await monitor.poll(paused.ctx);
  assert.equal(failures, 3); assert.equal(paused.calls(), 0);
  paused.ctx.api.vectorIndex = sample.ctx.api.vectorIndex;
  await monitor.handle({ ...paused.ctx, command: { name: "monitorcheck" } });
  assert.equal(paused.calls(), 1);
  const baseline = monitoring({ networkStatus: "sent" });
  baseline.state.set("cursors", {});
  Object.assign(baseline.ctx.config.subscriptions[0], { semantic: true, include: ["literal"] });
  baseline.ctx.api.getCapabilities = semantic.ctx.api.getCapabilities;
  let requests = 0;
  baseline.ctx.api.vectorIndex = async () => { requests++; return { mode: "text", matches: [] }; };
  const oldFeed = Array.from({ length: 50 }, (_, index) => "entry" + index);
  baseline.ctx.api.fetchText = async () => feed(oldFeed);
  await monitor.poll(baseline.ctx);
  await monitor.poll(baseline.ctx);
  assert.equal(requests, 0, "a baseline and unchanged feed do not invoke retrieval");
  baseline.ctx.api.fetchText = async () => feed(["later", ...oldFeed]);
  await monitor.poll(baseline.ctx);
  assert.equal(baseline.cursor().pendingFilters.length, 1, "keyword fallback does not confirm a semantic miss");
  baseline.ctx.api.vectorIndex = sample.ctx.api.vectorIndex;
  await monitor.poll(baseline.ctx);
  assert.equal(baseline.calls(), 1);
  const excluded = monitoring({ networkStatus: "sent" });
  Object.assign(excluded.ctx.config.subscriptions[0], { semantic: true, include: ["新鲜资讯"], exclude: ["Fresh"] });
  excluded.ctx.api.getCapabilities = semantic.ctx.api.getCapabilities;
  excluded.ctx.api.vectorIndex = async () => { throw Error("exclusions must win before semantic ranking"); };
  await monitor.poll(excluded.ctx); assert.equal(excluded.calls(), 0);
  for (const [event, payload, message, code] of [
    ["post", { code: -101, message: "fixture-private" }, "读取 B 站动态失败（错误码 -101）。", "BILIBILI_API_ERROR"],
    ["liveStart", { message: "fixture-private" }, "读取 B 站直播状态响应缺少有效状态码。", "BILIBILI_RESPONSE_INVALID"],
  ]) {
    const fixture = monitoring({ networkStatus: "sent" });
    Object.assign(fixture.ctx.config.subscriptions[0], { provider: "bilibili", source: "123", events: [event] });
    fixture.ctx.api.getSecret = async () => "fixture-secret";
    fixture.ctx.api.fetchJson = async () => payload;
    await monitor.poll(fixture.ctx);
    assert.equal(fixture.cursor().lastError, message);
    assert.equal(fixture.cursor().lastErrorCode, code);
    assert((await monitor.handle(fixture.ctx)).text.includes(message));
  }
  console.log("Plugin reliability: concurrent check-ins/stats, bounded state, legacy migration, QQ capability gates, official targets, delivery recovery and uncertain-send fences passed (memory mocks)");
})().catch(error => { console.error(error); process.exitCode = 1; });
