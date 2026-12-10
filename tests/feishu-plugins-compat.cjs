"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { DatabaseSync } = require("node:sqlite");

const rootDir = path.resolve(__dirname, "..");

function loadInSandbox(relPath, extraGlobals = {}) {
  const code = fs.readFileSync(path.join(rootDir, relPath), "utf8");
  const moduleObject = { exports: {} };
  vm.runInNewContext(code, { module: moduleObject, exports: moduleObject.exports, console, ...extraGlobals }, { timeout: 2000 });
  return moduleObject.exports;
}

function readJson(relPath) {
  return JSON.parse(fs.readFileSync(path.join(rootDir, relPath), "utf8"));
}

async function testComputerUse() {
  const plugin = require(path.join(rootDir, "plugins/computer-use/index.js"));
  const manifest = readJson("plugins/computer-use/plugin.json");
  const readme = fs.readFileSync(path.join(rootDir, "plugins/computer-use/README.md"), "utf8");

  assert.doesNotMatch(manifest.extensions["com.openbot"].metadata.usage, /QQ 私聊/);
  assert.doesNotMatch(readme, /QQ 私聊/);

  const calls = [];
  const makeApi = (privateOwner = true) => ({
    async getCapabilities() {
      return { conversationBinding: { privateOwner, account: "feishu:bot_1" } };
    },
    async getConfig() {
      return { allowForeground: false };
    },
    async callTool(req) {
      calls.push(req);
      return { content: [{ type: "text", text: JSON.stringify({ windows: [] }) }] };
    },
    async runAgent(req) {
      calls.push({ agent: req });
      return { status: "completed", summary: "ok" };
    },
  });

  // 1. 飞书主群
  const mainGroupCtx = {
    plugin: { id: "computer-use", scopeNamespace: "ns" },
    requestId: "req-1",
    message: { id: "om_1", chatId: "onebot:group:oc_1" },
    principal: { source: "channel", role: "owner", messageType: "group", senderId: "ou_owner", chatId: "onebot:group:oc_1", messageId: "om_1" },
    input: { task: "查看窗口" },
    api: makeApi(),
  };
  assert.equal((await plugin.operate(mainGroupCtx)).status, "completed");
  assert.deepEqual(await plugin.windows({ ...mainGroupCtx, input: {} }), { windows: [] });

  // 2. 飞书楼中楼话题
  const threadCtx = {
    ...mainGroupCtx,
    requestId: "req-2",
    message: { id: "om_2", chatId: "onebot:group:oc_1:thread:omt_1" },
    principal: { source: "channel", role: "owner", messageType: "group", senderId: "ou_owner", chatId: "onebot:group:oc_1:thread:omt_1", messageId: "om_2" },
  };
  assert.equal((await plugin.operate(threadCtx)).status, "completed");
  assert.deepEqual(await plugin.windows({ ...threadCtx, input: {} }), { windows: [] });

  // 3. 飞书私聊
  const privateCtx = {
    ...mainGroupCtx,
    requestId: "req-3",
    message: { id: "om_3", chatId: "onebot:private:ou_1" },
    principal: { source: "channel", role: "owner", messageType: "private", senderId: "ou_1", chatId: "onebot:private:ou_1", messageId: "om_3" },
  };
  assert.equal((await plugin.operate(privateCtx)).status, "completed");
  assert.deepEqual(await plugin.windows({ ...privateCtx, input: {} }), { windows: [] });

  // 4. QQ 群聊与私聊向后兼容
  const qqGroupCtx = {
    ...mainGroupCtx,
    requestId: "req-4",
    principal: { source: "channel", role: "owner", messageType: "group", senderId: "10001", chatId: "onebot:group:123456", messageId: "m_qq" },
  };
  assert.equal((await plugin.operate(qqGroupCtx)).status, "completed");

  // 5. 非主人拒绝且错误信息去 QQ 化
  await assert.rejects(
    () => plugin.operate({ ...mainGroupCtx, principal: { ...mainGroupCtx.principal, role: "member" } }),
    { message: "电脑操作仅供实例主人在私聊或群聊中使用。" },
  );
  // 6. 非法多段冒号 chatId 拒绝
  await assert.rejects(
    () => plugin.operate({ ...mainGroupCtx, principal: { ...mainGroupCtx.principal, chatId: "onebot:group:oc_1:extra:bad" } }),
    { message: "电脑操作仅供实例主人在私聊或群聊中使用。" },
  );
}

async function testRandomToolbox() {
  const manifest = readJson("plugins/random-toolbox/plugin.json");
  assert.equal(manifest.requiredFeatures.includes("qqGateway"), false);
  assert.ok(manifest.permissions.includes("group:members"));
  assert.ok(manifest.permissions.includes("qq:get_group_member_list"));
  assert.ok(manifest.metadata.platforms.includes("feishu"));

  const random = loadInSandbox("plugins/random-toolbox/index.js");

  // 1. 飞书无 callQq 环境，使用 api.listGroupMembers 分页抽人
  const cursors = [];
  const feishuPick = await random.handle({
    command: { name: "pickmember" },
    principal: { groupId: "oc_feishu_1", messageType: "group" },
    message: { chatId: "onebot:group:oc_feishu_1:thread:omt_1" },
    api: {
      async getCapabilities() {
        return { groupMemberList: true, qqActions: [] };
      },
      async listGroupMembers({ cursor } = {}) {
        cursors.push(cursor);
        if (!cursor) {
          return { members: [{ userId: "ou_a", name: "张三" }], nextCursor: "page-2", truncated: false };
        }
        return { members: [{ userId: "ou_b", name: "李四" }], nextCursor: "", truncated: false };
      },
    },
  });
  assert.deepEqual(cursors, [undefined, "page-2"]);
  assert.equal(feishuPick.segments[0].type, "at");
  assert.ok(["ou_a", "ou_b"].includes(feishuPick.segments[0].data.qq));
  assert.match(feishuPick.segments[1].data.text, /抽中了 (?:张三|李四)/);

  // 2. 飞书楼中楼未提供 principal.groupId 时也能从 message.chatId 识别群聊
  const threadOnlyPick = await random.handle({
    command: { name: "pickmember" },
    principal: { messageType: "group" },
    message: { chatId: "onebot:group:oc_feishu_2:thread:omt_9" },
    api: {
      async getCapabilities() {
        return { groupMemberList: true, qqActions: [] };
      },
      async listGroupMembers() {
        return { members: [{ userId: "ou_only", name: "王五" }], nextCursor: "", truncated: false };
      },
    },
  });
  assert.equal(threadOnlyPick.segments[0].data.qq, "ou_only");
  assert.equal(threadOnlyPick.segments[1].data.text, " 抽中了 王五");

  // 3. 回退到旧 QQ 网关
  const qqPick = await random.handle({
    command: { name: "pickmember" },
    principal: { groupId: "123456" },
    api: {
      async getCapabilities() {
        return { qqActions: ["get_group_member_list"] };
      },
      async callQq(action, params) {
        assert.equal(action, "get_group_member_list");
        assert.equal(params.group_id, "123456");
        return { data: [{ user_id: "999", card: "老王" }] };
      },
    },
  });
  assert.equal(qqPick.segments[0].data.qq, "999");
  assert.equal(qqPick.segments[1].data.text, " 抽中了 老王");

  // 4. 两者皆不可用
  const unavailable = await random.handle({
    command: { name: "pickmember" },
    principal: { groupId: "oc_1" },
    api: { async getCapabilities() { return { groupMemberList: false, qqActions: [] }; } },
  });
  assert.equal(unavailable.text, "当前实例无法读取群成员。");
}

async function testDiceMaiden() {
  const manifest = readJson("plugins/dice-maiden/plugin.json");
  assert.equal(manifest.requiredFeatures.includes("qqGateway"), false);
  assert.ok(manifest.metadata.platforms.includes("feishu"));

  const dice = loadInSandbox("plugins/dice-maiden/index.js");
  const state = new Map();
  const baseApi = {
    async getState(k) { return state.get(k); },
    async setState(k, v) { state.set(k, v); return v; },
    async updateState(k, fn) { const v = fn(state.get(k)); state.set(k, v); return v; },
  };

  // 1. 飞书楼中楼群聊暗骰（无 callQq，使用 sendPrivateMessage）
  const sent = [];
  const feishuApi = {
    ...baseApi,
    async getCapabilities() {
      return { groupMemberPrivateMessage: true, qqActions: [] };
    },
    async sendPrivateMessage(userId, segments) {
      sent.push({ userId, segments });
      return { status: "ok", chatId: `onebot:private:${userId}`, userId, messageId: "om_priv_1" };
    },
  };
  const threadRes = await dice.handle({
    command: { name: "rh" },
    args: "1d20",
    message: { chatId: "onebot:group:oc_1:thread:omt_1", sender: { id: "ou_player" } },
    principal: { messageType: "group", senderId: "ou_player" },
    config: {},
    api: feishuApi,
  });
  assert.match(JSON.stringify(threadRes), /暗骰结果已私聊发送/);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].userId, "ou_player");
  assert.equal(sent[0].segments[0].type, "text");
  assert.match(sent[0].segments[0].data.text, /^暗骰结果：/);

  // 2. 仅通过 principal.messageType === "group" 判定群聊
  const principalOnlyRes = await dice.handle({
    command: { name: "rh" },
    args: "1d6",
    message: { chatId: "feishu:group:oc_custom" },
    principal: { messageType: "group", senderId: "ou_player2" },
    config: {},
    api: feishuApi,
  });
  assert.match(JSON.stringify(principalOnlyRes), /暗骰结果已私聊发送/);
  assert.equal(sent[1].userId, "ou_player2");

  // 3. sendPrivateMessage 取消或抛错时不泄露暗骰结果
  const canceledRes = await dice.handle({
    command: { name: "rh" },
    args: "1d6",
    message: { chatId: "onebot:group:oc_1" },
    principal: { messageType: "group", senderId: "ou_player" },
    config: {},
    api: {
      ...feishuApi,
      async sendPrivateMessage() { return { status: "canceled", canceled: true }; },
    },
  });
  assert.match(JSON.stringify(canceledRes), /未确认暗骰结果已送达/);

  const errorRes = await dice.handle({
    command: { name: "rh" },
    args: "1d6",
    message: { chatId: "onebot:group:oc_1" },
    principal: { messageType: "group", senderId: "ou_player" },
    config: {},
    api: {
      ...feishuApi,
      async sendPrivateMessage() { throw new Error("飞书发送失败：1d6 = 5"); },
    },
  });
  assert.match(JSON.stringify(errorRes), /未确认暗骰结果已送达/);
  assert.doesNotMatch(JSON.stringify(errorRes), /1d6 = 5/);

  // 4. 不可私聊时保留降级提示
  const noPrivateRes = await dice.handle({
    command: { name: "rh" },
    args: "1d6",
    message: { chatId: "onebot:group:oc_1" },
    principal: { messageType: "group", senderId: "ou_player" },
    config: {},
    api: {
      ...baseApi,
      async getCapabilities() { return { groupMemberPrivateMessage: false, qqActions: [] }; },
    },
  });
  assert.match(JSON.stringify(noPrivateRes), /请在与机器人的私聊中使用暗骰/);
}

async function testMemeLibrary() {
  const manifest = readJson("plugins/meme-library/plugin.json");
  assert.equal(manifest.extensions["com.openbot"].requiredFeatures.includes("qqGateway"), false);

  const skillText = fs.readFileSync(path.join(rootDir, "plugins/meme-library/skills/stickers/SKILL.md"), "utf8");
  assert.match(skillText, /chatReply/);
  assert.match(skillText, /qqReply/);

  const panelJs = fs.readFileSync(path.join(rootDir, "plugins/meme-library/ui/panel.js"), "utf8");
  assert.ok(panelJs.includes("搜索名称或聊天 ID"));
  assert.equal(panelJs.includes("搜索名称或 QQ 号"), false);

  const appJs = fs.readFileSync(path.join(rootDir, "plugins/meme-library/ui/app.js"), "utf8");
  assert.match(appJs, /option\[value="qq"\]/);

  const plugin = loadInSandbox("plugins/meme-library/index.js");
  const ctx = {
    plugin: { id: "meme-library" },
    profile: { id: "p" },
    config: {},
    message: { id: "om_1", chatId: "onebot:group:oc_1:thread:omt_1", sender: { id: "ou_1" } },
    signal: new AbortController().signal,
    api: {
      async database(input) {
        if (input.action === "query") return { records: [], nextCursor: null };
        return { record: null };
      },
      async getState() { return null; },
      async getCapabilities() {
        return { qqActions: [], features: { persistentContextItems: true } };
      },
      async listContexts() {
        return {
          profiles: [{ id: "p", name: "默认角色" }],
          chats: [
            { id: "onebot:group:oc_1", name: "" },
            { id: "onebot:group:oc_2", name: "飞书项目群" },
            { id: "onebot:group:oc_1:thread:omt_1", name: "" },
            { id: "onebot:group:oc_2:thread:omt_2", name: "飞书项目群" },
            { id: "onebot:private:ou_1", name: "" },
            { id: "onebot:private:ou_2", name: "张三" },
            { id: "onebot:group:123456", name: "表情交流群" },
            { id: "onebot:group:654321", name: "" },
            { id: "onebot:private:10086", name: "" },
          ],
        };
      },
      async listModels() { return []; },
      async embeddings() { return { models: [] }; },
      async jobs() { return { jobs: [] }; },
    },
  };

  const listed = await plugin.list({ ...ctx, input: {} });
  assert.equal(listed.canSyncFavorites, false);
  assert.deepEqual(JSON.parse(JSON.stringify(listed.contexts.chats)), [
    { id: "onebot:group:oc_1", name: "群 oc_1" },
    { id: "onebot:group:oc_2", name: "飞书项目群（oc_2）" },
    { id: "onebot:group:oc_1:thread:omt_1", name: "群 oc_1 · 话题 omt_1" },
    { id: "onebot:group:oc_2:thread:omt_2", name: "飞书项目群（oc_2 · 话题 omt_2）" },
    { id: "onebot:private:ou_1", name: "私聊 ou_1" },
    { id: "onebot:private:ou_2", name: "张三（ou_2）" },
    { id: "onebot:group:123456", name: "表情交流群（123456）" },
    { id: "onebot:group:654321", name: "群 654321" },
    { id: "onebot:private:10086", name: "私聊 10086" },
  ]);

  const prompt = await plugin.beforeModel(ctx);
  assert.match(prompt.systemPromptAppend, /chatReply/);
  assert.match(prompt.systemPromptAppend, /qqReply/);
}

async function testMemory() {
  const { preferredAddress } = require(path.join(rootDir, "plugins/memory/lib/features/channels/channel-memory-rules.cjs"));
  const { createMemoryWriter, sourceMetadata } = require(path.join(rootDir, "plugins/memory/lib/features/channels/channel-memory-write.cjs"));
  const { createTaskActivityIndex } = require(path.join(rootDir, "plugins/memory/lib/context/task-activity-index.cjs"));
  const { createDreamFollowups } = require(path.join(rootDir, "plugins/memory/lib/features/channels/channel-dream-followups.cjs"));
  const { normalizeProfile } = require(path.join(rootDir, "plugins/memory/lib/features/channels/channel-member-memory-statement.cjs"));

  // 1. preferredAddress 接受 feishu / wechat
  const feishuScope = { channelId: "bot-feishu", chatId: "onebot:private:ou_alice" };
  const feishuEvent = {
    id: "om_msg_1",
    direction: "in",
    source: "feishu",
    sender: { id: "ou_alice", name: "Alice" },
    content: "以后请叫我小艾",
    createdAt: 1700000000000,
  };
  const rule = preferredAddress(feishuScope, feishuEvent);
  assert.ok(rule, "feishu source should be accepted by preferredAddress");
  assert.equal(rule.fact.value, "小艾");
  assert.equal(rule.subjectId, "ou_alice");

  const wechatRule = preferredAddress({ channelId: "bot-wx", chatId: "onebot:private:wx_user" }, {
    ...feishuEvent,
    id: "wx_1",
    source: "wechat",
    sender: { id: "wx_user", name: "Bob" },
  });
  assert.ok(wechatRule, "wechat source should be accepted by preferredAddress");

  // 2. createMemoryWriter.revise 接受 feishu 作为原始发言人证据
  const store = new Map();
  const repo = {
    transaction(fn) { return fn(); },
    get(_scope, id) { return store.get(id) || null; },
    list() { return [...store.values()]; },
    excluded() { return false; },
    save(_scope, value, expectedRevision) {
      const prev = store.get(value.id);
      assert.equal(prev?.revision || 0, expectedRevision);
      const saved = { ...value, revision: expectedRevision + 1 };
      store.set(value.id, saved);
      return saved;
    },
  };
  const liveEvent = {
    id: "om_msg_2",
    direction: "in",
    source: "feishu",
    sender: { id: "ou_alice", name: "Alice" },
    content: "以后改叫我艾姐吧",
    createdAt: 1700000001000,
  };
  const writer = createMemoryWriter({
    repository: repo,
    readSource: (_scope, id) => (id === feishuEvent.id ? feishuEvent : id === liveEvent.id ? liveEvent : null),
    now: () => 1700000002000,
  });
  const created = writer.propose(feishuScope, {
    id: "mem_1",
    content: "用户（ou_alice）希望被称呼为“小艾”。",
    kind: "preference",
    subjectId: "ou_alice",
    fact: { subjectId: "ou_alice", facet: "preferred_address", value: "小艾", conditions: [], assertion: "self" },
    sourceMessageId: feishuEvent.id,
    sources: [sourceMetadata(feishuEvent)],
    createdByUserId: "ou_alice",
  }, "tool");
  assert.equal(created.status, "created");

  const revised = writer.revise(feishuScope, {
    supersedes: { id: created.memory.id, revision: created.memory.revision },
    changeType: "correction",
    content: "用户（ou_alice）希望被称呼为“艾姐”。",
    kind: "preference",
    subjectId: "ou_alice",
    fact: { subjectId: "ou_alice", facet: "preferred_address", value: "艾姐", conditions: [], assertion: "self" },
    sourceMessageId: liveEvent.id,
    sources: [sourceMetadata(liveEvent)],
    evidence: [{ id: liveEvent.id, quote: liveEvent.content }],
  }, "tool", { canEdit: () => true, requesterUserId: "ou_alice" });
  assert.equal(revised.status, "updated");

  // 3. task-activity-index 格式化飞书与 QQ chatId
  const db = new DatabaseSync(":memory:");
  const index = createTaskActivityIndex(db);
  const run = { id: "r1", status: "completed", summary: "完成", createdAt: 100, updatedAt: 200 };
  index.dream({ channelId: "c1", chatId: "onebot:private:ou_xxx" }, { ...run, id: "r_feishu_priv" });
  index.dream({ channelId: "c1", chatId: "onebot:group:oc_xxx" }, { ...run, id: "r_feishu_grp" });
  index.dream({ channelId: "c1", chatId: "onebot:group:oc_xxx:thread:omt_yyy" }, { ...run, id: "r_feishu_thread" });
  index.dream({ channelId: "c1", chatId: "onebot:private:123456" }, { ...run, id: "r_qq_priv" });
  index.dream({ channelId: "c1", chatId: "onebot:group:654321" }, { ...run, id: "r_qq_grp" });

  assert.equal(index.get("c1", { source: "dream", pluginId: "host-dream", chatId: "onebot:private:ou_xxx", id: "r_feishu_priv" }).title, "梦境整理 · 私聊 ou_xxx");
  assert.equal(index.get("c1", { source: "dream", pluginId: "host-dream", chatId: "onebot:group:oc_xxx", id: "r_feishu_grp" }).title, "梦境整理 · 群 oc_xxx");
  assert.equal(index.get("c1", { source: "dream", pluginId: "host-dream", chatId: "onebot:group:oc_xxx:thread:omt_yyy", id: "r_feishu_thread" }).title, "梦境整理 · 群 oc_xxx · 话题 omt_yyy");
  assert.equal(index.get("c1", { source: "dream", pluginId: "host-dream", chatId: "onebot:private:123456", id: "r_qq_priv" }).title, "梦境整理 · QQ 123456");
  assert.equal(index.get("c1", { source: "dream", pluginId: "host-dream", chatId: "onebot:group:654321", id: "r_qq_grp" }).title, "梦境整理 · 群 654321");
  db.close();

  // 4. channel-dream-followups READ_TOOLS 匹配 chatHistory
  let savedTaskRequest = null;
  const records = new Map([[
    "rec_1",
    {
      id: "rec_1",
      revision: 1,
      kind: "followup",
      status: "active",
      title: "核对飞书进展",
      content: "明天复查",
      nextReviewAt: Date.now() + 120_000,
      sourceIds: ["om_1"],
      noteRefs: [],
    },
  ]]);
  const followups = createDreamFollowups({
    repository: {
      recordPage: () => ({ records: [...records.values()], nextCursor: "" }),
      getRecord: (_s, id) => records.get(id),
      saveRecord: (_s, rec) => { const next = { ...rec, revision: rec.revision + 1 }; records.set(rec.id, next); return next; },
      state: () => ({ settings: { enabled: true } }),
    },
    tasks: { get: () => null, save: () => {} },
    manage: async (req) => {
      if (req.action === "list") {
        return {
          tools: [
            { name: "chatHistory", readOnly: false },
            { name: "qqHistory", readOnly: false },
            { name: "dangerousWrite", readOnly: false },
          ],
        };
      }
      if (req.action === "save") {
        savedTaskRequest = req;
        return { id: "task_1", ...req };
      }
      return {};
    },
  });
  await followups.sync(feishuScope);
  assert.ok(savedTaskRequest);
  assert.deepEqual(savedTaskRequest.tools, ["chatHistory", "qqHistory"]);
  assert.match(savedTaskRequest.content, /chatHistory/);
  assert.match(savedTaskRequest.content, /qqHistory/);

  // 5. unified-followup / followup-runtime / unified-runtime / SKILL.md 文案与工具列表
  const unifiedFollowupSrc = fs.readFileSync(path.join(rootDir, "plugins/memory/unified-followup.cjs"), "utf8");
  const followupRuntimeSrc = fs.readFileSync(path.join(rootDir, "plugins/memory/followup-runtime.cjs"), "utf8");
  const unifiedRuntimeSrc = fs.readFileSync(path.join(rootDir, "plugins/memory/unified-runtime.cjs"), "utf8");
  const memorySkill = fs.readFileSync(path.join(rootDir, "plugins/memory/skills/memory/SKILL.md"), "utf8");
  assert.match(unifiedFollowupSrc, /optionalTools:\s*\["qqHistory",\s*"chatHistory"/);
  assert.match(followupRuntimeSrc, /optionalTools:\s*\["qqHistory",\s*"chatHistory"/);
  assert.match(unifiedRuntimeSrc, /qqIdentityUpdate \/ memberIdentityUpdate/);
  assert.match(memorySkill, /memberSearch/);
  assert.match(memorySkill, /chatHistory/);

  // 6. channel-member-memory-statement 对非纯数字 subject 剥离 "成员 ou_xxx"，对纯数字保留 "QQ 12345"
  const feishuProfile = normalizeProfile({
    category: "profile",
    kind: "preference",
    content: "成员 ou_alice 自述喜欢喝美式",
    subjectRefs: ["ou_alice"],
    sources: [{ id: "om_1", version: "v1" }],
    attributes: {
      profile: { basis: "self_report", section: "habits" },
      fact: { subjectId: "ou_alice", facet: "饮食偏好", value: "喜欢喝美式", assertion: "self" },
    },
  }, []);
  assert.equal(feishuProfile.content, "喜欢喝美式");

  const qqProfile = normalizeProfile({
    category: "profile",
    kind: "preference",
    content: "QQ 12345 自述喜欢喝乌龙茶",
    subjectRefs: ["12345"],
    sources: [{ id: "m_1", version: "v1" }],
    attributes: {
      profile: { basis: "self_report", section: "habits" },
      fact: { subjectId: "12345", facet: "饮食偏好", value: "喜欢喝乌龙茶", assertion: "self" },
    },
  }, []);
  assert.equal(qqProfile.content, "喜欢喝乌龙茶");
}

(async () => {
  await testComputerUse();
  await testRandomToolbox();
  await testDiceMaiden();
  await testMemeLibrary();
  await testMemory();
  console.log("feishu-plugins-compat: all 5 core plugins passed.");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
