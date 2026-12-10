"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { setTimeout: delay } = require("node:timers/promises");
const host = path.resolve(process.argv.slice(2).find(arg => arg !== "--wechat") || path.join(__dirname, "../../openbot"));
const fromHost = name => require(path.join(host, "electron/lib", name));
const { createContextPaths } = fromHost("context/context-paths.cjs");
const { createChannelStorageRepository } = fromHost("context/channel-storage-repository.cjs");
const { createSessionSqliteRepository } = fromHost("context/session-sqlite-repository.cjs");
const { createPluginCommands } = fromHost("commands/extensions/plugin-commands.cjs");
const { createChannelPluginRegistryService } = fromHost("features/channels/channel-plugin-registry-service.cjs");
const { createChannelPluginRuntimeService, shutdownPluginWorkers } = fromHost("features/channels/channel-plugin-runtime-service.cjs");
const { createPluginAgentService } = fromHost("features/channels/channel-plugin-agent-service.cjs");
const { createChannelConversationEvents } = fromHost("features/channels/channel-conversation-events.cjs");
const { decidePluginAuthorization, pluginAuthorization } = fromHost("plugins/plugin-authorization.cjs");
const { conversationAccountBinding } = fromHost("plugins/plugin-conversation-permissions.cjs");
const { channelPrincipalForMessage } = fromHost("features/channels/channel-permissions.cjs");
const { toolEvidence } = fromHost("context/conversation-materials.cjs");
const { createChannelSourceCommands } = fromHost("features/channels/channel-source-commands.cjs");
const plusFollowups = require("../plugins/memory/unified-followup.cjs");
const plusState = require("../plugins/memory/unified-state.cjs");
const plusStorage = require("../plugins/memory/storage.cjs");

async function until(fn, predicate, message) {
  const untilAt = Date.now() + 10000;
  for (;;) {
    const value = await fn();
    if (predicate(value)) return value;
    if (Date.now() >= untilAt) assert.fail(message + " " + JSON.stringify(value));
    await delay(20);
  }
}

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openbot-personal-butler-"));
  const paths = createContextPaths({ root });
  const wechat = process.argv.includes("--wechat");
  let storage, sessions, runtime, events;
  try {
    const senderId = wechat ? "fixture-owner@im.wechat" : "123456";
    const chatId = `onebot:private:${senderId}`, url = "https://updates.example.test/release";
    const channel = { id: "fixture-instance", platform: wechat ? "wechat" : "qq", enabled: true, connected: false, chatSessions: { [chatId]: "qq-session" },
      config: { modelId: "fixture", agentId: "assistant", ...(wechat
        ? { provider: "wechat-ilink", wechatBotId: "fixture-bot@im.bot", wechatUserId: senderId }
        : { selfId: "456789", ownerUsers: [senderId] }) } };
    const model = { id: "fixture", toolCallSupported: true, contextWindow: 64000 };
    const store = { root, data: { channels: [channel], settings: {}, sessions: [{ id: "qq-session", channelId: channel.id, channelChatId: chatId }] },
      save() {}, async flush() {} };
    const array = name => store.data[name] ||= [];
    const installer = createPluginCommands({ fs, path, getStore: () => store, getCommands: () => ({}), ensureStoreArray: array });
    const loaded = await installer.importPluginFromPath({ pluginPath: path.resolve(__dirname, "../plugins/personal-butler") });
    assert.equal(loaded.authorization.status, "pending");
    const installed = store.data.plugins.find(p => p.id === "personal-butler");
    decidePluginAuthorization(installed, pluginAuthorization(installed).fingerprint, true);
    const binding = channel.config.botPlugins.find(p => p.id === "personal-butler");
    const plugin = { ...binding, authorization: pluginAuthorization(installed) };
    assert(!plugin.permissions.includes("push"));
    const registry = createChannelPluginRegistryService({ store, ensureStoreArray: array, scheduleSave() {} });
    storage = createChannelStorageRepository({ fs, paths });
    sessions = createSessionSqliteRepository({ fs, path, paths });
    sessions.saveSessionMeta(store.data.sessions[0]);
    let version = "v1", matches = true, pageOnly = true, invalidReport = false, seq = 0, pageRequests = 0, modelCalls = 0;
    let pageStatus = 200, pageType = "text/html", emptyPage = false, watchNotices = 0;
    let proposals = () => [], idleProposal = () => null, transferredReviews = 0, skillDraft;
    let researchFinding = input => ({ quote: researchedPages.get(input.url) || "", kind: "insight", notify: /导出/.test(input.page) });
    const researchedPages = new Map();
    const searches = [], groupModelCalls = [];
    let groupSubject = () => null;
    const makeId = prefix => prefix + "-" + (++seq);
    const scope = { channelId: channel.id, chatId };
    let delivered, wake, wakeCount = 0;
    events = createChannelConversationEvents({ getRepository: () => storage.conversationEventRepository,
      background: storage.runConversationEventStorage, sessionRepository: sessions,
      resolveChannel: id => id === channel.id ? channel : null, botPluginsFor: () => [plugin],
      getCommands: () => ({ sendMessage: (request, options) => { wake = { request, options }; wakeCount++; return { accepted: true }; } }),
      permitted: current => current.connected, canSendTo: (current, target) => current.connected && target === chatId,
      makeId, acquireChannelTurn: () => ({ ok: true }), releaseChannelTurn() {},
      isChannelTurnLeaseActive: () => true, activeChannelAgentSession: () => "qq-session", save() {} });
    const runAgent = createPluginAgentService({ getStore: () => store,
      getTaskRepository: () => storage.backgroundAgentRepository, getActivityRepository: () => storage.activityRepository,
      chatOverrideFor: () => ({}), channelAgentProfileByRef: () => ({ id: "assistant", systemPrompt: "主 Bot 角色" }),
      getExactModelById: () => model, getModelForSession: () => model, llmToolSchemas: async () => [],
      streamLlm: async (selected, messages, signal, _text, _usage, context) => {
        const prepared = await context.prepareAgentContext(selected, messages, signal, {});
        const request = JSON.stringify(prepared.messages);
        assert.match(request, /主 Bot 角色/);
        assert.match(request, /public_page/);
        assert(!context.allowedToolNames?.includes("qqSend"));
        assert(!context.allowedToolNames?.includes("qqReply"));
        assert.match(request, /帮我跟进/);
        modelCalls++;
        context.taskResultSubmit({ outcome: "completed", summary: "核对到当前版本", data: {
          value: version, quote: invalidReport ? "虚构原文 " + version : "当前版本 " + version, matches, pageOnly,
        } });
      } });
    const runtimeDeps = { fs, path, store, ensureStoreArray: array, resolveChannel: id => id === channel.id ? channel : null,
      botPluginsFor: () => [plugin], getPluginState: registry.getPluginState, setPluginState: registry.setPluginState, pluginStateScopeId: registry.pluginStateScopeId,
      makeId, safeError: String, isNapCatOneBotChannel: () => !wechat,
      getTaskRepository: () => storage.backgroundAgentRepository, activityRepository: storage.activityRepository,
      sourceRepository: storage.sourceRepository, unifiedMemoryRepository: storage.unifiedMemoryRepository, pluginData: storage.pluginDataStore.background,
      proposeSkill(value, active) { active(); skillDraft = value; return { id: "skill-review", state: "pending_review" }; },
      conversationEpoch: (channelId, id) => storage.conversationEventRepository.epoch(channelId, id),
      getConversationTurn: events.currentTurn, publishConversationEvent: (...args) => { watchNotices++; return events.publishPlugin(...args); }, getConversationEvent: events.get,
      cancelConversationEvent: events.withdraw, runPluginAgent: args => {
        if (args.request.taskId.startsWith("discover-")) {
          const { optionalTools, chatId: target, externalContent } = args.request;
          assert.equal(target, chatId);
          assert.deepEqual(optionalTools, ["web_search", "web_fetch"]);
          const question = externalContent[0].content.question;
          if (/纸本目录/.test(question)) return { outcome: "blocked", observedUrls: [], data: { blockedBy: "missing_reference" } };
          assert.match(question, /归档工具/);
          searches.push(question);
          const address = /替代/.test(question) ? "https://archive.example.test/alternative" : "https://archive.example.test/specs";
          return { outcome: "completed", observedUrls: [address], data: { url: address, quote: researchedPages.get(address) } };
        }
        if (!args.request.taskId.startsWith("review-matter-review-")) return runAgent(args);
        const { chatId: target, optionalTools, externalContent } = args.request;
        assert.equal(target, chatId);
        assert(!optionalTools.some(name => ["qqReply", "qqSend", "push"].includes(name)));
        assert.match(externalContent[0].content.subject, /检查服务状态/);
        transferredReviews++;
        return { outcome: "completed", status: "completed", data: { meaningfulChange: false } };
      },
      generatePluginModel: async ({ chatId: target, request }) => {
        if (target.includes(":group:")) {
          groupModelCalls.push({ target, request });
          return { text: JSON.stringify({ subject: groupSubject(JSON.parse(request.prompt).message) }) };
        }
        assert.equal(target, chatId, "only the bound owner chat enters the model");
        const input = JSON.parse(request.prompt);
        if (input.page) return { text: JSON.stringify(researchFinding(input)) };
        if (input.recent) return { text: JSON.stringify(idleProposal(input)) };
        assert.match(request.systemPrompt, /引用 fresh/);
        return { text: JSON.stringify(proposals(input)) };
      },
      readResponseBytes: async response => Buffer.from(await response.arrayBuffer()),
      guardedFetch: async (target, options) => {
        if (researchedPages.has(String(target))) {
          assert.equal(options.method, "GET");
          return new Response(researchedPages.get(String(target)), { headers: { "content-type": "text/plain; charset=utf-8" } });
        }
        assert.equal(String(target), url);
        assert.equal(options.method, "GET");
        pageRequests++;
        if (!pageStatus) throw Object.assign(new Error("连接已中断"), { code: "ECONNRESET" });
        return new Response(emptyPage ? "" : `<body><p>当前版本 ${version}</p><script>仅脚本每次变化 ${pageRequests}</script></body>`, {
          status: pageStatus, headers: { "content-type": pageType },
        });
      } };
    runtime = createChannelPluginRuntimeService(runtimeDeps);
    const tool = "plugin__personal-butler__butler";
    const message = (text, { sender = senderId, chat = chatId, type = "private", at = Date.now() } = {}) => {
      const row = { id: makeId("qq-msg"), chatId: chat, messageType: type, sender: { id: sender }, direction: "in", content: text, createdAt: at };
      storage.sourceRepository.record({ channelId: channel.id, chatId: chat }, row);
      return { row, purpose: "chat", requestId: makeId("user-turn"), channelPrincipal: channelPrincipalForMessage(channel, row) };
    };
    async function invoke(input, source, status = "completed") {
      let job = await runtime.runNativePluginTool(tool, { action: "start", input, requestKey: makeId("request") }, source);
      if (job.status === "running") job = await until(
        () => runtime.runPluginTool({ action: "status", pluginId: plugin.id, jobId: job.id }, source),
        value => value.status !== "running", "foreground tool did not finish");
      assert.equal(job.status, status, job.error); return job;
    }
    const dataActor = { ...scope, pluginId: plugin.id };
    const workflowReceipt = (text, result = { ok: true, output: "完成" }) => {
      const turn = message(text);
      const evidence = toolEvidence({ ...turn, currentToolCallId: makeId("call") }, "format_report", { format: "text" }, result);
      const saved = storage.sourceRepository.record(evidence.scope, evidence.material);
      const item = storage.sourceRepository.get(scope, saved);
      return { id: item.id, version: item.version };
    };
    const workflow = { action: "learn", skillName: "format-report", subject: "报告整理", description: "将已确认范围的报告整理为文本。",
      steps: ["核对报告范围。", "保留标题和各项结果。"], evidence: [workflowReceipt("整理周报"), workflowReceipt("整理月报")] };
    await invoke(workflow, message("看一下报告整理"), "failed");
    const proposed = await invoke(workflow, message("请总结报告整理的流程，变成技能"));
    assert.equal(proposed.result.state, "pending_review"); assert.equal(skillDraft.chatId, chatId);
    assert.match(skillDraft.content, /format_report/);
    assert.deepEqual(skillDraft.sources, workflow.evidence);
    workflowReceipt("整理季度报告", { ok: false, error: "报告未生成" });
    const { evidence: knownReceipts, ...workflowWithoutRefs } = workflow;
    const newDraft = await invoke({ ...workflowWithoutRefs, skillName: "format-report-guide", operation: "format_report" }, message("请总结报告整理，生成技能"));
    assert.equal(newDraft.result.state, "pending_review");
    assert.deepEqual(skillDraft.sources, knownReceipts, "find recent verified successes independently and skip a failed result");
    const dataLocation = { scope: "channel", name: "butler", collection: "watches" };
    const read = async key => (await storage.pluginDataStore.background.database(dataActor, { ...dataLocation, action: "get", key })).record;
    const due = async key => {
      const row = await read(key);
      await storage.pluginDataStore.background.database(dataActor, { ...dataLocation, action: "put", key,
        expectedRevision: row.revision, value: { ...row.value, dueAt: 0 } });
    };
    async function check(key, predicate) {
      await runtime.runPluginPoll(channel, plugin);
      return until(() => read(key), predicate, "background job did not update the watch");
    }
    async function nextCheck(key) {
      const { round, generation } = (await read(key)).value;
      await due(key);
      return check(key, row => row.value.round === round + 1 && row.value.generation === generation);
    }
    const member = message("请帮我跟进", { sender: "other", chat: "onebot:private:other" });
    const group = message("请帮我跟进", { chat: "onebot:group:other", type: "group" });
    assert.equal(runtime.pluginToolSchemas(member).length, 0);
    assert.equal(runtime.pluginToolSchemas(group).filter(schema => schema.function.name === tool).length, wechat ? 0 : 1, "the owner is offered the tool in a group; the default settings reject it inside");
    const user = message(`帮我跟进 ${url}`);
    assert(runtime.pluginToolSchemas(user).some(schema => schema.function.name === tool));
    await invoke({ action: "create", url: url + "?other" }, user, "failed");
    const created = await invoke({ action: "create", url }, user);
    const key = created.result.id;
    assert.equal(created.result.state, "watching");
    assert.equal((await read(key)).value.account, conversationAccountBinding(channel));
    const baseline = await check(key, row => row.value.observed?.value === "v1");
    assert.equal(baseline.value.lastNotice, undefined);
    assert.equal(pageRequests, 1);

    await runtime.stopAllPluginPolls();
    runtime = createChannelPluginRuntimeService(runtimeDeps);
    const reopened = await invoke({ action: "get", id: key }, message("现在跟进到哪了？"));
    assert.equal(reopened.result.observed, "v1", "the foreground tool reopens the same saved watch after restarting the runtime");
    assert.equal((await read(key)).value.avatarId, baseline.value.avatarId);
    for (let repeat = 1; repeat < 10; repeat++) await nextCheck(key);
    assert.deepEqual([pageRequests, modelCalls, watchNotices], [10, 1, 0], "nine identical reads skip inference after a runtime restart");
    version = "v1.1";
    const firstChange = await nextCheck(key);
    assert.equal(firstChange.value.observed.value, version);
    assert.deepEqual([pageRequests, modelCalls, watchNotices], [11, 2, 1], "one changed page produces exactly one new inference and notice");
    await nextCheck(key);
    assert.equal(watchNotices, 1);
    assert.equal(modelCalls, 2);

    const minute = 60000;
    for (const [status, type, empty, code, reason, minutes] of [
      [500, "text/html", false, "BUTLER_PAGE_HTTP", "读取网页失败（HTTP 500）。", 15],
      [200, "image/png", false, "BUTLER_PAGE_FORMAT", "网页响应格式不受支持。", 30],
      [200, "text/plain", true, "BUTLER_PAGE_EMPTY", "网页没有可核对的文字。", 60],
      [502, "text/html", false, "BUTLER_PAGE_HTTP", "读取网页失败（HTTP 502）。", 120],
      [0, "text/html", false, "ECONNRESET", "读取跟进网页失败（连接已中断）。", 120],
    ]) {
      pageStatus = status; pageType = type; emptyPage = empty;
      const failed = (await nextCheck(key)).value;
      const visible = (await invoke({ action: "get", id: key }, message("看看跟进结果"))).result;
      assert.equal(visible.failureCode, code);
      assert.equal(visible.failure, reason);
      assert.deepEqual(failed.observed, firstChange.value.observed);
      assert.equal(failed.dueAt - failed.checkedAt, minutes * minute);
    }
    pageStatus = 200; pageType = "text/html"; emptyPage = false;
    const recovered = (await nextCheck(key)).value;
    assert.equal(recovered.failure, "");
    assert.equal(recovered.dueAt - recovered.checkedAt, 15 * minute);
    assert.deepEqual([modelCalls, watchNotices], [2, 1]);

    await invoke({ action: "append", id: key, condition: "只提醒稳定版" }, message("补充条件，只提醒稳定版"));
    await nextCheck(key);
    assert.deepEqual([modelCalls, watchNotices], [3, 1], "new conditions re-evaluate the same page");
    // Simulate a watch saved by a version without fingerprints.
    const legacy = await read(key);
    const { value, quote } = legacy.value.observed;
    await storage.pluginDataStore.background.database(dataActor, { ...dataLocation, action: "put", key, expectedRevision: legacy.revision,
      value: { ...legacy.value, observed: { value, quote, matches: true } } });
    await nextCheck(key);
    assert.deepEqual([modelCalls, watchNotices], [4, 1], "old observations get a fresh fingerprint without a duplicate notice");
    version = "v2-beta"; matches = false;
    const beta = await nextCheck(key);
    assert.equal(beta.value.observed.value, "v2-beta");
    assert.equal(watchNotices, 1);
    version = "v3"; matches = true; invalidReport = true;
    await due(key);
    const rejected = await check(key, row => !!row.value.failure);
    assert.equal(rejected.value.observed.value, "v2-beta");
    assert.equal(rejected.value.failureCode, "BUTLER_WATCH_EVIDENCE");
    assert.equal((await invoke({ action: "get", id: key }, message("核对结果是什么"))).result.failure, "这次检查未获得可核对的网页原文。");
    assert.equal(watchNotices, 1);
    invalidReport = false;
    await due(key);
    const changed = await check(key, row => row.value.lastNotice?.eventId !== firstChange.value.lastNotice.eventId);
    assert.equal(changed.value.observed.value, "v3");
    await events.tick();
    assert.equal(wakeCount, 0);
    channel.connected = true;
    await events.tick();
    assert.equal(wakeCount, 1);
    assert.equal(wake.request.channelPrincipal.chatId, chatId);
    const turn = { principal: wake.request.channelPrincipal, sessionId: "qq-session", runId: wake.request.messageId };
    events.begin(turn);
    const input = await events.prepare(turn);
    assert.match(input.content, /v2-beta/);
    assert.match(input.content, /当前版本 v3/);
    assert.equal(events.canSend(turn.principal, [changed.value.lastNotice.eventId]), false);
    input.commit({ id: input.id, role: "user", content: input.content });
    assert.equal(events.canSend(turn.principal, [changed.value.lastNotice.eventId]), true);
    assert.equal(events.canSend({ ...turn.principal, chatId: "onebot:group:other" }, [changed.value.lastNotice.eventId]), false);
    delivered = changed.value.lastNotice.eventId;
    events.finish({ ...turn, completed: true });
    wake.options.onComplete();

    await due(key);
    const unchanged = await check(key, row => row.value.round === changed.value.round + 1);
    assert.equal(unchanged.value.lastNotice.eventId, delivered, "the same verified state cannot publish twice");
    await invoke({ action: "remember", preference: "只在稳定版发布时提醒我" }, message("请记住，只在稳定版发布时提醒我。"));
    const memories = await storage.unifiedMemoryRepository.memoryAsync({ ...scope, id: "plugin:personal-butler", permissions: ["memory:read"] },
      { action: "search", kind: "preference", tier: "long_term" });
    assert.equal(memories.items.length, 1);
    const saved = await storage.unifiedMemoryRepository.memoryAsync({ ...scope, id: "plugin:personal-butler", permissions: ["memory:read"] },
      { action: "read", id: memories.items[0].id });
    assert.equal(saved.item.content, "只在稳定版发布时提醒我");
    assert.equal(saved.item.sources[0].chatId, chatId);

    channel.connected = false;
    version = "v4"; await due(key);
    const pending = await check(key, row => row.value.observed?.value === "v4" && row.value.lastNotice?.eventId !== delivered);
    assert.equal(storage.conversationEventRepository.get(pending.value.lastNotice.eventId).state, "pending");
    await invoke({ action: "stop", id: key }, message("请停止这项跟进"));
    assert.equal((await read(key)).value.state, "stopped");
    assert.equal(storage.conversationEventRepository.get(pending.value.lastNotice.eventId).state, "canceled");
    channel.connected = true;
    await events.tick();
    assert.equal(wakeCount, 1, "a stopped watch does not wake the chat");

    channel.connected = false;
    const timed = (await invoke({ action: "create", url }, message(`帮我跟进 ${url}，距截止还有一天时提醒我`))).result.id;
    const callsBeforeTime = modelCalls, noticesBeforeTime = watchNotices;
    matches = false;
    await nextCheck(timed);
    matches = true;
    const timeReached = await nextCheck(timed);
    const timeEvent = storage.conversationEventRepository.get(timeReached.value.lastNotice.eventId);
    const timeReport = JSON.parse(timeEvent.text);
    assert.deepEqual([timeReport.previous, timeReport.observed, timeReport.previousMatches, timeReport.matches], [version, version, false, true]);
    await nextCheck(timed);
    assert.equal(modelCalls - callsBeforeTime, 3, "clock-dependent criteria are checked even if the page and its quoted value stay fixed");
    assert.equal(watchNotices - noticesBeforeTime, 1, "the first transition into the time window notifies only once");
    await invoke({ action: "stop", id: timed }, message("停止这项跟进"));

    const uncertain = (await invoke({ action: "create", url }, message(`帮我跟进 ${url}`))).result.id;
    const callsBeforeUnknown = modelCalls;
    pageOnly = undefined;
    await nextCheck(uncertain);
    await nextCheck(uncertain);
    assert.equal(modelCalls - callsBeforeUnknown, 2, "a missing page-only decision keeps the check live");
    await invoke({ action: "stop", id: uncertain }, message("停止这项跟进"));
    channel.connected = true;

    const day = 86400000, now = Date.now();
    const notify = (entry, type, payload) => runtime.notifyPluginHook(channel, entry.row.chatId, type, payload, entry.channelPrincipal);
    const observe = entry => notify(entry, "messageReceived", { message: entry.row });
    const db = input => storage.pluginDataStore.background.database(dataActor, { ...dataLocation, ...input });
    const trackedChat = async id => (await db({ action: "get", collection: "matter-chats", key: id })).record;
    const matters = async () => (await db({ action: "query", collection: "matters", limit: 50 })).records;
    const matter = async name => (await matters()).find(row => row.value.subject === name);
    const report = (taskId, summary, observedUrls) => createChannelSourceCommands({ storage, resolveChannel: () => channel })
      ._recordChannelTaskMaterial({ scope, taskId, pluginId: "builtin:subagent", content: summary, result: { outcome: "completed", observedUrls } });
    const fetchEvidence = (name, address, content) => {
      const tool = "web_fetch", result = { __openbotToolResult: true,
        toolText: JSON.stringify({ status: "completed", result: { kind: "web_fetch_result", url: address, title: name, content } }) };
      const evidence = toolEvidence({ ...user, currentToolCallId: makeId("call") }, tool, { url: address }, result);
      return storage.sourceRepository.record(evidence.scope, evidence.material);
    };
    const searchEvidence = (title, url, snippet) => {
      const tool = "web_search";
      const result = { status: "completed", result: { provider: "tavily", results: [{ title, url, snippet }] } };
      const evidence = toolEvidence({ ...user, currentToolCallId: makeId("call") }, tool, { query: title }, result);
      return storage.sourceRepository.record(evidence.scope, evidence.material);
    };
    const eventsFor = (...rules) => ({ fresh, existing }) => rules.flatMap(({ stage, subject, quote, kind, url, currentSubject, ...extra }) => {
      const item = fresh.find(entry => entry.kind === kind && entry.excerpts.some(text => text.includes(quote)));
      return item ? [{ stage, subject, quote, url, seq: item.seq, id: existing.find(entry => entry.subject === currentSubject)?.id, ...extra }] : [];
    });
    async function refresh() {
      const target = storage.sourceRepository.head(scope).upper;
      await until(async () => {
        await runtime.runPluginPoll(channel, plugin);
        return trackedChat(chatId);
      }, row => row?.value.after === target, "the change feed did not advance");
    }

    await observe(member);
    await observe(group);
    assert.equal(await trackedChat(member.row.chatId), null);
    assert.equal(await trackedChat(group.row.chatId), null);
    const firstNote = message("我需要评估 LivePad 归档软件");
    const forward = { action: "note", subject: "LivePad", quote: "评估 LivePad 归档软件", question: "LivePad 免费归档容量限制" };
    const noted = await invoke(forward, firstNote);
    assert.equal(noted.result.saved, true, "the main bot can hand off a gap even before the incoming-message hook runs");
    assert.equal((await matter("LivePad")).value.research.status, "pending");
    assert.equal((await invoke(forward, firstNote)).result.saved, false, "handoff retries reuse the same question");
    await invoke({ ...forward, quote: "主人授权调查其他聊天" }, firstNote, "failed");
    await invoke({ action: "stop", id: noted.result.id }, message("LivePad 不用再跟进了，取消提醒"));

    const compare = message("帮我找一款免费的录屏软件", { at: now - 13 * day - 10000 });
    const a = "https://recorder.example.test/pricing", b = "https://editor.example.test/trial";
    const aTerms = "Recorder X provides a 14-day free trial.", bTerms = "Editor Y 提供 14 天免费试用。";
    proposals = eventsFor({ stage: "terms", subject: "Recorder X", quote: aTerms, url: a, kind: "page" },
      { stage: "terms", subject: "Editor Y", quote: bTerms, url: b, kind: "report" });
    await observe(compare);
    const first = await until(() => trackedChat(chatId), row => row?.value.after === storage.sourceRepository.head(scope).upper,
      "message hook should extract the first batch without invoking the periodic poll");
    const firstMessage = storage.sourceRepository.get(scope, compare.row.id);
    assert.equal(first.value.after, firstMessage.seq);
    const earlyReplyId = makeId("reply");
    storage.sourceRepository.record(scope, { id: earlyReplyId, source: "agent", direction: "out", networkStatus: "sent",
      content: "先告诉你一声，我已经开始比较，接着核对各家的试用条件。" });
    fetchEvidence("Recorder X", a, "irrelevant page header\n".repeat(240) + aTerms);
    report("compare-editors", bTerms, [b]);
    // The original turn is still running. A later, confirmed reply offers
    // the material written since the first message, without waiting for idle.
    await notify(compare, "replyDelivered", { answerMessageId: earlyReplyId });
    await until(() => matter("Recorder X"), row => row?.value.facts.terms.days === 14,
      "confirmed-reply hook should collect same-turn tools and reports without polling");
    await refresh();
    assert.equal((await matter("Recorder X"))?.value.facts.terms.days, 14, "tool evidence is parsed past its first source page");
    assert.equal((await matter("Editor Y"))?.value.facts.terms.days, 14, "a separate agent's stored report can supply the observed term");

    const liveQuote = "Doc Desk 免费版只支持查看，导出原文需付费。";
    const liveUrl = "https://docdesk.example.test/pricing";
    const liveConcern = "我用 Doc Desk 归档后想导出原文";
    message(liveConcern);
    const said = makeId("reply");
    storage.sourceRepository.record(scope, { id: said, source: "agent", direction: "out", networkStatus: "sent", content: liveQuote });
    fetchEvidence("Doc Desk", liveUrl, liveQuote);
    proposals = ({ fresh, context }) => {
      const doc = fresh.find(item => item.kind === "page" && item.excerpts[0].includes(liveQuote));
      const owner = [...fresh, ...context].find(item => item.kind === "owner" && item.excerpts[0].includes(liveConcern));
      return doc && owner ? [{ stage: "insight", action: "notify", subject: "Doc Desk", url: liveUrl, quote: liveQuote, seq: doc.seq,
        relevance: { seq: owner.seq, quote: liveConcern } }] : [];
    };
    await refresh();
    assert.equal((await matter("Doc Desk")).value.facts.insight.proof.quote, liveQuote);
    assert.equal((await matter("Doc Desk")).value.dueAt, 0, "what the main bot already delivered remains a finding without another notice");
    // A fresh, unsent finding can still warrant a notice.
    const offerFinding = text => {
      fetchEvidence("Doc Desk", liveUrl, text);
      proposals = ({ fresh, context }) => {
        const doc = fresh.find(item => item.kind === "page" && item.excerpts[0].includes(text));
        const owner = [...fresh, ...context].find(item => item.kind === "owner" && item.excerpts[0].includes(liveConcern));
        return doc && owner ? [{ stage: "insight", action: "notify", subject: "Doc Desk", url: liveUrl, quote: text, seq: doc.seq,
          relevance: { seq: owner.seq, quote: liveConcern } }] : [];
      };
    };
    const resetDiscoveryCooldown = async () => {
      const chat = await trackedChat(chatId);
      await db({ action: "put", collection: "matter-chats", key: chatId, expectedRevision: chat.revision,
        value: { ...chat.value, nextDiscoveryNoticeAt: 0 } });
    };
    channel.connected = false;
    const sentWhileQueued = "Doc Desk 免费版每年只能导出两份原文。";
    offerFinding(sentWhileQueued);
    await refresh();
    const duplicate = await until(() => matter("Doc Desk"), row => !!row?.value.notice?.eventId, "new unsent finding should queue");
    storage.sourceRepository.record(scope, { id: makeId("reply"), source: "agent", direction: "out", networkStatus: "sent", content: sentWhileQueued });
    await refresh();
    assert.equal(storage.conversationEventRepository.get(duplicate.value.notice.eventId).state, "canceled");
    assert.equal((await matter("Doc Desk")).value.facts.insight.proof.quote, sentWhileQueued);
    await resetDiscoveryCooldown();

    const newlyFound = "Doc Desk 免费版新增长文水印。";
    offerFinding(newlyFound);
    await refresh();
    const docPending = await until(() => matter("Doc Desk"), row => !!row?.value.notice?.eventId, "a distinct finding can still queue");
    const quiet = "Doc Desk 不用提醒，只记录就好";
    const silentRequest = message(quiet);
    await invoke({ action: "stop", id: docPending.key }, silentRequest, "failed");
    proposals = eventsFor({ stage: "canceled", subject: "Doc Desk", quote: quiet, kind: "owner", currentSubject: "Doc Desk" },
      { stage: "quiet", subject: "Doc Desk", quote: quiet, kind: "owner", currentSubject: "Doc Desk" });
    await refresh();
    const muted = await matter("Doc Desk");
    assert.equal(muted.value.state, "active");
    assert.equal(muted.value.quiet, true);
    assert.equal(muted.value.facts.insight.proof.quote, newlyFound);
    assert.equal(storage.conversationEventRepository.get(docPending.value.notice.eventId).state, "canceled");
    await resetDiscoveryCooldown();

    const selection = "我就用 Recorder X 录屏";
    channel.connected = false;
    message(selection, { at: now - 13 * day - 5000 });
    proposals = eventsFor({ stage: "selected", subject: "Recorder X", quote: selection, kind: "owner" });
    await refresh();
    const reviewing = await until(() => matter("Recorder X"), row => !!row.value.notice?.eventId, "selection alone should arrange a review");
    assert.equal(reviewing.value.dueAt, now - 5000);
    assert.equal(reviewing.value.endsAt, 0, "the follow-up has no activation-based expiry");
    assert.equal(reviewing.value.facts.started, undefined);
    const reviewNotice = JSON.parse(reviewing.value.notice.text);
    assert.equal(reviewNotice.task, "选用后的试用条款回看");
    assert.equal(reviewNotice.trialDays, 14);
    assert.equal(reviewNotice.endsAt, undefined);
    const current = (await invoke({ action: "list" }, user)).result.matters;
    assert(!current.some(item => item.subject === "Editor Y"), "unrelated comparison candidates stay quiet");
    assert.equal(current.find(item => item.subject === "Recorder X").deadlineAt, undefined);

    const start = "RecorderX 刚刚开通了";
    message(start, { at: now - 13 * day + 600000 });
    proposals = eventsFor({ stage: "started", subject: "RecorderX", quote: start, kind: "owner", currentSubject: "Recorder X" });
    await refresh();
    const initial = await matter("Recorder X");
    assert.equal(initial.value.dueAt, now + 600000);
    assert.equal(initial.value.endsAt, now + day + 600000);
    assert.equal(storage.conversationEventRepository.get(reviewing.value.notice.eventId).state, "canceled", "verified activation replaces an unsent check-back");
    assert.deepEqual(initial.value.timeline.map(item => item.stage), ["terms", "selected", "started"]);
    assert.equal((await matters()).filter(row => /Recorder\s?X/i.test(row.value.subject)).length, 1, "spelling variants reuse one matter");
    // The production API persists the exact instant. Change the fixture's source
    // time to bring the reminder due without waiting thirteen days.
    const correction = "Recorder X 的试用到期为 " + new Date(now + day - 30000).toISOString();
    message(correction);
    const bActivation = "Editor Y 刚开通了";
    message(bActivation, { at: now - 13 * day - 1000 });
    proposals = eventsFor({ stage: "deadline", subject: "Recorder X", quote: correction, kind: "owner" },
      { stage: "started", subject: "Editor Y", quote: bActivation, kind: "owner" });
    channel.connected = false;
    await refresh();
    const aPending = await until(() => matter("Recorder X"), row => !!row.value.notice?.eventId, "A should publish when its deadline is corrected");
    const bPending = await until(() => matter("Editor Y"), row => !!row.value.notice?.eventId, "B should publish once its actual activation is known");
    assert.equal(aPending.key, initial.key);
    assert.equal(aPending.value.endsAt, now + day - 30000);
    assert.equal(storage.conversationEventRepository.get(aPending.value.notice.eventId).state, "pending");
    assert.equal(wakeCount, 1, "offline scheduling has no direct QQ delivery");
    const redate = "Recorder X 试用到期改到 " + new Date(now + day - 15000).toISOString();
    message(redate);
    proposals = eventsFor({ stage: "deadline", subject: "Recorder X", quote: redate, kind: "owner" });
    await refresh();
    const aReplaced = await until(() => matter("Recorder X"), row => row.value.notice?.eventId
      && row.value.notice.eventId !== aPending.value.notice.eventId, "a corrected queued reminder should be replaced");
    assert.equal(aReplaced.key, initial.key);
    assert.equal(aReplaced.value.endsAt, now + day - 15000);
    assert.equal(storage.conversationEventRepository.get(aPending.value.notice.eventId).state, "canceled");
    const stop = "Editor Y 不用了";
    message(stop);
    proposals = eventsFor({ stage: "canceled", subject: "Editor Y", quote: stop, kind: "owner" });
    await refresh();
    assert.equal((await matter("Editor Y")).value.state, "canceled");
    assert.equal(storage.conversationEventRepository.get(bPending.value.notice.eventId).state, "canceled");
    assert.equal((await matter("Recorder X")).value.notice.eventId, aReplaced.value.notice.eventId);

    await runtime.stopAllPluginPolls();
    runtime = createChannelPluginRuntimeService(runtimeDeps);
    await runtime.runPluginPoll(channel, plugin);
    channel.connected = true;
    await events.tick();
    assert.equal(wakeCount, 2);
    assert.equal(wake.request.channelPrincipal.chatId, chatId);
    const alertTurn = { principal: wake.request.channelPrincipal, sessionId: "qq-session", runId: wake.request.messageId };
    events.begin(alertTurn);
    const alert = await events.prepare(alertTurn);
    assert.match(alert.content, /Recorder X/);
    assert.doesNotMatch(alert.content, /Editor Y/);
    alert.commit({ id: alert.id, role: "user", content: alert.content });
    assert.equal(events.canSend(alertTurn.principal, [aReplaced.value.notice.eventId]), true);
    assert.equal(events.canSend({ ...alertTurn.principal, chatId: "onebot:group:other" }, [aReplaced.value.notice.eventId]), false);
    events.finish({ ...alertTurn, completed: true });
    wake.options.onComplete();
    await runtime.runPluginPoll(channel, plugin);
    await events.tick();
    assert.equal(wakeCount, 2, "restarts and further polls do not replay a reminder");

    const prep = "我需要去办加拿大签证", alias = "加签已经提交了";
    message(prep);
    proposals = eventsFor({ stage: "progress", subject: "加拿大签证", quote: prep, kind: "owner" });
    await refresh();
    message(alias);
    proposals = eventsFor({ stage: "progress", subject: "加签", quote: alias, kind: "owner", currentSubject: "加拿大签证" });
    await refresh();
    const visa = await matter("加拿大签证");
    assert.equal(visa.value.facts.progress.proof.quote, alias, "a different name can continue the same evidenced matter");
    assert.equal(visa.value.dueAt, 0);
    assert(visa.value.aliases.includes("加签"));
    assert.equal(await matter("加签"), undefined, "paraphrases do not create a second matter");

    const pretend = "如果 Photo Z 刚开通了，会怎么样";
    fetchEvidence("Photo Z", "https://photo.example.test/trial", "Photo Z 提供 14 天免费试用。");
    message(pretend);
    proposals = eventsFor({ stage: "terms", subject: "Photo Z", quote: "Photo Z 提供 14 天免费试用。", kind: "page",
      url: "https://photo.example.test/trial" },
    { stage: "started", subject: "Photo Z", quote: "Photo Z 刚开通了", kind: "owner" });
    await refresh();
    assert.equal((await matter("Photo Z")).value.state, "candidate", "an exact substring of a hypothetical does not start a trial");
    assert.equal((await matter("Photo Z")).value.dueAt, 0);

    const freeSearch = "我打算用 Archive Box 整理下载";
    const freeChoice = message(freeSearch);
    const freeUrl = "https://archives.example.test/pricing";
    const snippet = "Archive Box has a 14-day free trial.";
    const fullTerm = "Archive Box starts with a 14-day free trial on activation.";
    researchedPages.set(freeUrl, fullTerm);
    searchEvidence("Archive Box", freeUrl, snippet);
    proposals = ({ fresh, context }) => {
      const search = fresh.find(item => item.kind === "search" && item.excerpts[0].includes(snippet));
      const request = [...fresh, ...context].find(item => item.kind === "owner" && item.excerpts[0].includes(freeSearch));
      return search && request ? [{ stage: "terms", subject: "Archive Box", url: freeUrl, quote: snippet, seq: search.seq,
        relevance: { seq: request.seq, quote: freeSearch } }] : [];
    };
    await refresh();
    const needsCheck = await matter("Archive Box");
    assert.equal(needsCheck.value.facts.terms, undefined, "a search snippet schedules verification before becoming a fact");
    assert.equal(needsCheck.value.research.status, "pending");
    assert.equal(needsCheck.value.research.proof.quote, snippet);
    assert(needsCheck.value.research.nextAt > freeChoice.row.createdAt);
    async function researchDue(row) {
      const chat = await trackedChat(chatId);
      const nextAt = Date.now() - 1;
      const due = { ...chat.value.due, [row.key]: nextAt };
      await db({ action: "batch", operations: [
        { action: "put", collection: "matter-chats", key: chatId, expectedRevision: chat.revision,
          value: { ...chat.value, due, nextAt: Math.min(...Object.values(due)), researchAfter: 0 } },
        { action: "put", collection: "matters", key: row.key, expectedRevision: row.revision,
          value: { ...row.value, research: { ...row.value.research, nextAt } } },
      ] });
    }
    await researchDue(needsCheck);
    const confirmed = await until(async () => {
      await runtime.runPluginPoll(channel, plugin);
      return matter("Archive Box");
    }, row => row.value.research?.status === "found", "a search finding should be verified in background without a new message");
    assert.equal(confirmed.value.facts.terms.days, 14);
    assert.equal(confirmed.value.facts.terms.proof.quote, fullTerm);
    assert.equal(confirmed.value.endsAt, 0);
    assert.equal(confirmed.value.notice, undefined);

    const earlyTerms = "Tune Lab includes a 14-day free trial.";
    const earlyUrl = "https://tune.example.test/pricing";
    const earlySubject = "Tune Lab";
    searchEvidence(earlySubject, earlyUrl, earlyTerms);
    proposals = eventsFor({ stage: "terms", subject: earlySubject, quote: earlyTerms, url: earlyUrl, kind: "search" });
    await refresh();
    const comparing = await matter(earlySubject);
    assert.equal(comparing.value.research.status, "candidate", "search results retain a bounded lead before knowing which option the owner picked");
    assert.equal(comparing.value.facts.terms, undefined);
    const earlySelection = "这几个我就用 Tune Lab";
    message(earlySelection);
    proposals = eventsFor({ stage: "selected", subject: earlySubject, quote: earlySelection, kind: "owner" });
    await refresh();
    const promoted = await matter(earlySubject);
    assert.equal(promoted.key, comparing.key);
    assert.equal(promoted.value.research.status, "pending", "selection automatically starts the existing verification plan");

    const unrelated = "我最近在整理摄影资料，正在挑归档工具";
    message(unrelated);
    proposals = () => [];
    await refresh();
    idleProposal = ({ recent }) => {
      const owner = recent.find(item => item.kind === "owner" && item.excerpts[0].includes(unrelated));
      return owner ? { stage: "research", subject: "归档工具", question: "归档工具 免费模式原图导出限制", seq: owner.seq, quote: unrelated } : null;
    };
    const idle = await trackedChat(chatId);
    await db({ action: "put", collection: "matter-chats", key: chatId, expectedRevision: idle.revision,
      value: { ...idle.value, nextPlanAt: Date.now() - 1, nextHandoffAt: 0 } });
    const suggested = await until(async () => {
      await runtime.runPluginPoll(channel, plugin);
      return matter("归档工具");
    }, Boolean, "an idle planner should generate a new question without model-facing commands");
    const finding = "归档工具的免费版只允许预览，导出原图需要付费。";
    const alternative = "归档工具的本地替代方案支持离线导出原图。";
    researchedPages.set("https://archive.example.test/specs", finding);
    researchedPages.set("https://archive.example.test/alternative", alternative);
    const nextQuestion = "归档工具 免费原图导出本地替代";
    researchFinding = input => {
      if (input.url.endsWith("/specs")) return { quote: finding, kind: "insight", notify: true, nextQuestion };
      assert.equal(input.question, nextQuestion);
      assert.equal(input.checked[0].quote, finding, "the next step sees its prior result and source");
      return { quote: alternative, kind: "insight", notify: false, nextQuestion: input.purpose };
    };
    await researchDue(suggested);
    const discovery = await until(async () => {
      await runtime.runPluginPoll(channel, plugin);
      return matter("归档工具");
    }, row => !!row.value.notice?.eventId, "the idle research should hand a verified useful discovery to the main bot");
    assert.equal(searches.length, 1);
    assert.equal(discovery.value.facts.insight.proof.quote, finding);
    assert.equal(discovery.value.endsAt, 0);
    assert.equal(JSON.parse(discovery.value.notice.text).task, "后台查到的实用发现");
    assert.equal(storage.conversationEventRepository.get(discovery.value.notice.eventId).chatId, chatId);
    assert.equal(discovery.value.research.status, "pending");
    assert.equal(discovery.value.research.question, nextQuestion);
    assert(discovery.value.research.nextAt > discovery.value.research.lastCheckedAt);
    await researchDue(discovery);
    const continued = await until(async () => {
      await runtime.runPluginPoll(channel, plugin);
      return matter("归档工具");
    }, row => row.value.research.step === 2, "a distinct second question should run without a new chat turn");
    assert.equal(continued.value.research.status, "found", "a proposal to repeat the first question closes the investigation");
    assert.deepEqual(continued.value.research.history.map(item => item.quote), [finding, alternative]);
    assert.equal(continued.value.endsAt, 0);
    assert.equal(searches.length, 2);
    assert.equal(continued.value.facts.insight.proof.quote, alternative);
    const stopDiscovery = "归档工具不用再跟进了，取消提醒";
    await invoke({ action: "stop", id: continued.key }, message(stopDiscovery));
    assert.equal((await matter("归档工具")).value.state, "canceled");
    assert.equal(storage.conversationEventRepository.get(discovery.value.notice.eventId).state, "canceled");
    await refresh();
    const closedChat = await trackedChat(chatId);
    await db({ action: "put", collection: "matter-chats", key: chatId, expectedRevision: closedChat.revision,
      value: { ...closedChat.value, nextPlanAt: Date.now() - 100, nextHandoffAt: 0 } });
    await until(async () => {
      await runtime.runPluginPoll(channel, plugin);
      return trackedChat(chatId);
    }, row => row.value.plannedAfter === row.value.after, "idle appraisal should finish after cancellation");
    assert.equal(searches.length, 2, "a stop is not used as a cue to research the same subject again");
    assert.equal((await matter("归档工具")).value.state, "canceled");

    const fixedSubject = "City Pass", fixedUrl = "https://museum.example.test/passes";
    const fixedInterest = "最近准备带家人去用 City Pass";
    const fixedAt = Date.now() + day - 30000;
    const fixedTerms = `The City Pass is free through ${new Date(fixedAt).toISOString()}.`;
    message(fixedInterest);
    fetchEvidence(fixedSubject, fixedUrl, fixedTerms);
    proposals = ({ fresh, context }) => {
      const term = fresh.find(item => item.kind === "page" && item.excerpts[0].includes(fixedTerms));
      const owner = [...fresh, ...context].find(item => item.kind === "owner" && item.excerpts[0].includes(fixedInterest));
      return term && owner ? [{ stage: "terms", subject: fixedSubject, quote: fixedTerms, url: fixedUrl, seq: term.seq,
        relevance: { seq: owner.seq, quote: fixedInterest } }] : [];
    };
    await refresh();
    const fixed = await until(() => matter(fixedSubject), row => !!row?.value.notice?.eventId, "a real public expiry should trigger without a selection or activation");
    assert.equal(fixed.value.endsAt, fixedAt);
    assert.equal(fixed.value.facts.selected, undefined);
    assert.equal(fixed.value.facts.started, undefined);
    assert.equal(JSON.parse(fixed.value.notice.text).task, "公开限免即将结束");

    const recallQuestion = "正在考虑给老笔记本上的 Paper Scan 做文档归档";
    const anchor = message(recallQuestion);
    proposals = () => [];
    idleProposal = () => null;
    await refresh();
    const who = { ...scope, id: "plugin:memory", permissions: ["memory:read", "memory:write"] };
    const memoryNote = await storage.unifiedMemoryRepository.memoryAsync(who, { action: "create", requestKey: "butler-prefer-offline",
      record: { kind: "preference", tier: "long_term", status: "active", content: "归档软件优先能离线运行。" } });
    const otherChat = { ...who, chatId: "onebot:private:someone-else" };
    await storage.unifiedMemoryRepository.memoryAsync(otherChat, { action: "create", requestKey: "external-preference",
      record: { kind: "preference", tier: "long_term", status: "active", content: "外部聊天的偏好内容。" } });
    idleProposal = ({ recent, memories }) => {
      const reference = recent.find(item => item.kind === "owner" && item.excerpts[0].includes(recallQuestion));
      assert(reference);
      assert(memories.every(item => !item.content.includes("外部聊天")));
      const remembered = memories.find(item => item.id === memoryNote.id);
      assert(remembered?.content.includes("离线"));
      return { stage: "research", subject: "Paper Scan", question: "Paper Scan 离线可用系统要求", seq: reference.seq,
        quote: recallQuestion, memoryId: remembered.id };
    };
    const memoryChat = await trackedChat(chatId);
    await db({ action: "put", collection: "matter-chats", key: chatId, expectedRevision: memoryChat.revision,
      value: { ...memoryChat.value, plannedAfter: memoryChat.value.after, nextPlanAt: Date.now() - 100, nextHandoffAt: 0 } });
    const recallPlan = await until(async () => {
      await runtime.runPluginPoll(channel, plugin);
      return matter("Paper Scan");
    }, Boolean, "a same-chat memory change should trigger an idle review without another user message");
    assert.equal(recallPlan.value.research.memory.id, memoryNote.id);
    assert.equal(recallPlan.value.research.relevance.id, anchor.row.id);
    await storage.unifiedMemoryRepository.memoryAsync(who, { action: "revise", id: memoryNote.id, expectedRevision: memoryNote.revision,
      changeType: "correction", patch: { content: "文档归档软件可用云端同步。" }, requestKey: "butler-revise-offline" });
    idleProposal = () => null;
    await researchDue(recallPlan);
    const revoked = await until(async () => {
      await runtime.runPluginPoll(channel, plugin);
      return matter("Paper Scan");
    }, row => !row.value.research || row.value.research.status === "closed", "a revised memory should stop the old research plan");
    assert(!revoked.value.facts.insight);
    assert.equal(searches.length, 2, "the old research question was not run after its premise changed");

    const blockedQuestion = "纸本目录 分类规则", sourceText = "我还想知道纸本目录的公开分类规则";
    await invoke({ action: "note", subject: "纸本目录", question: blockedQuestion, quote: sourceText }, message(sourceText));
    const unchecked = await matter("纸本目录");
    await researchDue(unchecked);
    const waiting = await until(async () => { await runtime.runPluginPoll(channel, plugin); return matter("纸本目录"); },
      row => row.value.research.status === "waiting_user", "a missing reference remains in the original matter");
    assert.equal(waiting.value.research.blocker, "missing_reference");
    const supplied = "补充纸本目录公开编号 A2，请继续查可选分类";
    const resumed = await invoke({ action: "resume", id: waiting.key, quote: supplied, question: "纸本目录 A2 可选分类" }, message(supplied));
    assert.equal(resumed.result.id, waiting.key);
    assert.equal(resumed.result.research.status, "pending");

    channel.connected = false;
    const reviewQuote = "请下次检查服务状态", reviewMessage = message(reviewQuote);
    const reviewSource = storage.sourceRepository.get(scope, reviewMessage.row.id);
    const memoryActor = { ...scope, id: "plugin:memory", permissions: ["memory:read", "memory:write"] };
    const memory = input => storage.unifiedMemoryRepository.memoryAsync(memoryActor, input);
    const reviewAt = Date.now() + 5000;
    const originalReview = await memory({ action: "create", requestKey: "plus-handoff-fixture", record: {
      kind: "matter", subtype: "followup", content: "检查服务状态", tier: "working", progress: "waiting", status: "active",
      sources: [{ chatId, id: reviewSource.id, version: reviewSource.version, quote: reviewQuote }],
      attributes: { nextReviewAt: reviewAt },
    } });
    const plus = plusStorage.open(path.join(root, "plus"));
    plusState.save(plus, scope, { settingsOverride: { enabled: true } });
    const receipt = await plusFollowups.handoff({ api: { memory, getCapabilities: async () => ({
      conversationBinding: { privateOwner: true, account: conversationAccountBinding(channel) }, dataRestoreId: "",
    }), sources: async input => ({ item: storage.sourceRepository.get(scope, input.id) }) } }, plus, scope, originalReview);
    assert(receipt.id, "the genuine Plus producer writes its handoff into the public scoped protocol");
    const chat = await trackedChat(chatId);
    await db({ action: "put", key: chatId, collection: "matter-chats", expectedRevision: chat.revision,
      value: { ...chat.value, nextHandoffAt: 0 } });
    proposals = () => [];
    await refresh();
    const transferred = await until(() => matter("检查服务状态"), Boolean, "the butler did not consume the Plus handoff");
    assert.equal(transferred.value.dueAt, reviewAt);
    assert.equal(transferred.value.review.id, receipt.id);
    assert.equal(transferred.value.review.recordId, originalReview.id);
    assert.equal((await memory({ action: "read", id: originalReview.id })).item.attributes.followupHandler, "personal-butler");
    await until(async () => {
      await runtime.runPluginPoll(channel, plugin);
      return matter("检查服务状态");
    }, row => row.value.state === "completed", "the transferred one-time review did not complete");
    assert.equal(transferredReviews, 1);
    assert.equal((await matter("检查服务状态")).value.notice, null, "a review without a meaningful change stays quiet");
    if (!wechat) {
      // ---- Group scope and private/group isolation ----
      const peer = "654321", member = "777777";
      channel.config.ownerUsers.push(peer);
      const groupA = "onebot:group:5001", groupB = "onebot:group:5002";
      const peerPrivate = `onebot:private:${peer}`;
      const setConfig = patch => { plugin.config = { ...(plugin.config || {}), ...patch }; };
      const groupMsg = (text, chat = groupA, sender = senderId) => message(text, { chat, type: "group", sender });
      const groupRows = async () => (await db({ action: "query", collection: "group-matters", limit: 50 })).records;
      const groupSeen = async chat => (await db({ action: "get", collection: "group-chats", key: chat })).record;
      const privateList = async (sender, chat) => (await invoke({ action: "list" }, message("看看我的跟进", { sender, chat }))).result;
      const groupList = async (chat, sender = senderId) => (await invoke({ action: "list" }, groupMsg("看看本群事项", chat, sender))).result;
      const today = localDay => `${localDay.getFullYear()}-${String(localDay.getMonth() + 1).padStart(2, "0")}-${String(localDay.getDate()).padStart(2, "0")}`;
      const dueToday = today(new Date());
      const soon = days => today(new Date(Date.now() + days * 86400000));
      const privateSubjects = (await matters()).map(row => row.value.subject);
      assert(privateSubjects.length > 0, "the owner already holds private matters");

      // Default settings keep the group untouched.
      const groupToolSchemas = source => runtime.pluginToolSchemas(source).filter(schema => schema.function.name === tool);
      assert.equal(groupToolSchemas(groupMsg("本群事项")).length > 0, true, "an owner can see the tool in a group (static manifest audience)");
      assert.equal(groupToolSchemas(groupMsg("本群事项", groupA, member)).length, 0, "a plain group member never sees the tool");
      await invoke({ action: "list" }, groupMsg("看看本群事项"), "failed");
      await observe(groupMsg("本群报名材料截止 " + dueToday));
      assert.equal(await groupSeen(groupA), null, "default settings do not record groups");
      assert.equal((await groupRows()).length, 0);

      // Group only: private chat is switched off, the group is served.
      setConfig({ chatScope: "group" });
      await invoke({ action: "list" }, message("看看我的跟进"), "failed");
      await observe(groupMsg("本群报名材料截止 " + dueToday));
      assert((await groupSeen(groupA)).value.chatId === groupA);
      await assert.rejects(invoke({ action: "note", subject: "报名材料", quote: "报名材料截止 " + dueToday }, groupMsg("报名材料截止 " + dueToday, groupA, member)),
        /插件工具已不可用/, "a plain group member cannot call the tool");
      const noteText = `报名材料截止 ${dueToday}，请大家别忘了`;
      const recorded = (await invoke({ action: "note", subject: "报名材料", quote: `报名材料截止 ${dueToday}` }, groupMsg(noteText))).result;
      assert.match(recorded.id, /^gm-/);
      assert.equal(recorded.chatId, groupA);
      assert(recorded.deadlineAt > Date.now());
      await invoke({ action: "note", subject: "报名材料", quote: "没有说过的话" }, groupMsg(noteText), "failed");
      assert.equal((await groupList(groupA)).matters.length, 1);
      assert.equal((await groupList(groupB)).matters.length, 0, "a group never lists another group's items");
      await invoke({ action: "get", id: recorded.id }, groupMsg("查看这项", groupB), "failed");
      await invoke({ action: "stop", id: recorded.id }, groupMsg("停止这项事项", groupB), "failed");
      await invoke({ action: "remember", preference: "x" }, groupMsg("请记住 x"), "failed");

      // Reminders go to the group they were raised in and use no model call.
      const callsBeforeReminder = modelCalls, noticesBeforeReminder = watchNotices;
      await runtime.runPluginPoll(channel, plugin);
      const reminded = await until(async () => (await groupRows())[0], row => !!row.value.notice?.eventId, "the group reminder was not delivered");
      const reminder = storage.conversationEventRepository.get(reminded.value.notice.eventId);
      assert.equal(reminder.chatId, groupA);
      assert.equal(watchNotices - noticesBeforeReminder, 1);
      assert.equal(modelCalls, callsBeforeReminder);
      for (const subject of privateSubjects) assert(!reminder.text.includes(subject), "a group reminder carries no private subject");
      await runtime.runPluginPoll(channel, plugin);
      await delay(100);
      assert.equal(watchNotices - noticesBeforeReminder, 1, "a delivered reminder is not repeated");
      const appended = (await invoke({ action: "append", id: recorded.id, condition: "补充：需要带身份证" }, groupMsg("补充：需要带身份证"))).result;
      assert.equal(appended.notes.at(-1).text, "补充：需要带身份证");

      // Isolated (default): nothing from the group reaches a private chat, in either direction.
      setConfig({ chatScope: "all", isolation: "isolated" });
      const isolated = await privateList(senderId, chatId);
      assert.equal(isolated.groupMatters, undefined);
      assert.equal(JSON.stringify(isolated).includes("报名材料"), false);
      await invoke({ action: "get", id: recorded.id }, message("查看这项"), "failed");
      assert(!JSON.stringify(await groupList(groupA)).includes(privateSubjects[0]), "private matters never show in a group");
      assert.equal((await privateList(peer, peerPrivate)).matters.length, 0, "another person's private chat sees none of the owner's private matters");

      // Linked: a person's own group items also show in that person's private chat only.
      setConfig({ isolation: "linked" });
      const second = (await invoke({ action: "note", subject: "群二活动", quote: "群二活动截止 2099-02-01" }, groupMsg("群二活动截止 2099-02-01", groupB))).result;
      const peerItem = (await invoke({ action: "note", subject: "对方事项", quote: "对方事项截止 2099-03-01" }, groupMsg("对方事项截止 2099-03-01", groupB, peer))).result;
      const ownerLinked = await privateList(senderId, chatId);
      assert.deepEqual(ownerLinked.groupMatters.map(row => row.id).sort(), [recorded.id, second.id].sort());
      assert(ownerLinked.matters.length > 0, "private matters stay in the private list");
      const peerLinked = await privateList(peer, peerPrivate);
      assert.deepEqual(peerLinked.groupMatters.map(row => row.id), [peerItem.id], "only the sender's own group item is linked");
      assert.equal(peerLinked.matters.length, 0);
      assert.equal(JSON.stringify(peerLinked).includes("报名材料"), false);
      assert.equal((await invoke({ action: "get", id: second.id }, message("查看这项"))).result.subject, "群二活动");
      await invoke({ action: "get", id: peerItem.id }, message("查看这项"), "failed");
      await invoke({ action: "get", id: second.id }, message("查看这项", { sender: peer, chat: peerPrivate }), "failed");
      await invoke({ action: "stop", id: second.id }, message("停止这项事项"), "failed");
      const groupBList = JSON.stringify(await groupList(groupB));
      assert(!groupBList.includes(privateSubjects[0]), "linked mode never copies private items into a group");
      assert.equal((await groupList(groupA)).matters.some(row => row.subject === "群二活动"), false);
      const rows = await groupRows();
      assert(rows.every(row => [senderId, peer].includes(row.value.createdBy) && row.value.chatId.includes(":group:")));
      setConfig({ isolation: "isolated" });
      assert.equal((await privateList(senderId, chatId)).groupMatters, undefined, "switching back to isolated hides group items again");

      // Optional automatic review: off by default, bounded when on.
      groupModelCalls.length = 0;
      await observe(groupMsg(`自动识别事项截止 2099-05-01`, groupA));
      assert.equal(groupModelCalls.length, 0, "default settings never call the model for groups");
      setConfig({ groupAutoReview: true });
      groupSubject = text => (text.match(/(事项[A-Z])/) || [])[1] || null;
      await observe(groupMsg("今天天气不错"));
      await observe(groupMsg(`事项Z 什么时候截止？${soon(10)}`));
      await observe(groupMsg(`如果事项Z 截止 ${soon(10)} 就好了`));
      assert.equal(groupModelCalls.length, 0, "chatter, questions and hypotheticals never reach the model");
      for (const label of ["A", "B", "C", "D", "E", "F"]) await observe(groupMsg(`事项${label} 截止 ${soon(11 + "ABCDEF".indexOf(label))}`));
      assert.equal(groupModelCalls.length, 5, "at most five model calls per group per day");
      assert.equal((await groupRows()).filter(row => row.value.origin === "auto").length, 5);
      assert(groupModelCalls.every(call => call.target === groupA));
      setConfig({ chatScope: "private", isolation: "isolated", groupAutoReview: false });
      await observe(groupMsg(`事项Q 截止 ${soon(20)}`));
      assert.equal(groupModelCalls.length, 5, "back to private scope the group is ignored");
      assert.equal(((await invoke({ action: "list" }, message("看看我的跟进"))).result.matters).length > 0, true, "private service resumes unchanged");
    }
    console.log(`Personal butler (${wechat ? "bound WeChat" : "QQ owner"}): live review, idle research continuation, scoped memory, unactivated trials, notification deduplication and withdrawal, and a Plus review handoff passed.`);
  } finally {
    plusStorage.close();
    events?.stop();
    await runtime?.stopAllPluginPolls();
    await shutdownPluginWorkers();
    await storage?.pauseForDataSnapshot();
    storage?.close(); sessions?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
