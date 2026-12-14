"use strict";
const assert = require("node:assert/strict"), fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const host = process.env.OPENBOT_HOST_ROOT || path.resolve(__dirname, "../../openbot");
const { createUnifiedMemoryRepository } = require(path.join(host, "electron/lib/context/unified-memory-repository.cjs"));
const organizer = require("../plugins/memory/unified-organizer.cjs"), dream = require("../plugins/memory/unified-dream.cjs");
const prompts = require("../plugins/memory/unified-dream-prompts.cjs");
const { open, close } = require("../plugins/memory/storage.cjs"), { get, put, state, save } = require("../plugins/memory/unified-state.cjs");
const forkRetries = require("../plugins/memory/unified-fork-retries.cjs");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "openbot-memory-organizer-policy-"));
const db = new DatabaseSync(":memory:"), storage = open(root), scopes = new Map();
const originalBuild = prompts.build;
let policy = "first", writeRequests = 0;
prompts.build = (...args) => { const result = originalBuild(...args); return { ...result, system: `${result.system}\n测试保存策略：${policy}` }; };
const repo = createUnifiedMemoryRepository(db, { source: (who, id) => scopes.get(who.chatId)?.messages.find(item => item.id === id) });

function harness(name) {
  const scope = { channelId: "bot", chatId: `onebot:group:${name}` }, messages = [], calls = [];
  const actor = { ...scope, id: "plugin:memory", permissions: ["memory:read", "memory:write", "memory:manage"], canReadChat: id => id === scope.chatId };
  const value = { scope, messages, calls, behavior: null };
  const ctx = { signal: new AbortController().signal, principal: { ...scope, source: "lifecycle" }, api: {
    sources: async input => {
      if (input.action === "read") return { item: messages.find(item => item.id === input.id) };
      const upper = input.upper ?? messages.at(-1)?.seq ?? 0;
      const rows = messages.filter(item => item.seq > input.after && item.seq <= upper);
      return { items: rows.slice(0, input.limit), upper, nextCursor: rows.length > input.limit ? rows[input.limit - 1].seq : null };
    },
    memory: async ({ chatId, ...input }) => { if (input.action === "batch") writeRequests++; return repo.memory(actor, input); },
    memorySpace: async ({ chatId, ...input }) => repo.memorySpace(actor, input),
    runAgent: async request => {
      calls.push(request);
      assert.deepEqual(request.tools, ["plugin__memory__organize"]); assert.equal(request.usageCategory, "memory");
      const batch = JSON.parse(request.continuation.content);
      const commit = result => organizer.tool({ ...ctx, input: { ticket: batch.ticket, operation: "commit", result } }, storage, scope);
      return value.behavior(request, batch, commit);
    },
  } };
  value.add = content => {
    const seq = messages.length + 1;
    messages.push({ id: `${name}-${seq}`, seq, version: `${name}-v${seq}`, createdAt: Date.now(), direction: "in", source: "chat",
      sender: { id: "alice", name: "阿明", isBot: false }, content });
  };
  value.run = () => dream.run(ctx, storage, scope);
  value.batch = () => get(storage, `plus:organizer-batch:${scope.chatId}`);
  value.session = () => get(storage, `plus:organizer-session:${scope.chatId}`);
  value.records = (input = {}) => repo.memory(actor, { action: "search", ...input }).items;
  value.read = id => repo.memory(actor, { action: "read", id, mode: "history" }).item;
  value.ctx = ctx;
  scopes.set(scope.chatId, value); return value;
}
const complete = request => ({ taskId: request.taskId, status: "completed", summary: "done" });
const empty = () => ({ facts: [], topics: [] });

(async () => {
  try {
    const cached = harness("cached-prefix");
    cached.behavior = async (request, _batch, commit) => { await commit(empty()); return complete(request); };
    cached.add("今天随便聊聊，没有需要保存的新内容。"); await cached.run();
    cached.add("继续随便聊聊，同样不需要增加记忆。"); await cached.run();
    assert.equal(cached.calls.length, 2);
    assert.equal(cached.calls[0].taskId, cached.calls[1].taskId, "unchanged instructions reuse the authorized persistent conversation");
    assert.equal(cached.calls[0].prompt, cached.calls[1].prompt, "the complete system prefix stays identical for provider cache reuse");
    assert.deepEqual(cached.calls.map(item => item.continuation.sequence), [1, 2]);
    const count = cached.calls.length; await cached.run(); assert.equal(cached.calls.length, count, "an unchanged source cursor needs no model turn");

    const pending = harness("pending-ticket"); pending.add("暂时没有值得长期保存的内容。");
    pending.behavior = async request => complete(request);
    await assert.rejects(pending.run(), /未收到记忆提交回执/);
    const prior = pending.batch(), priorSession = pending.session();
    assert.equal(prior.sequence, 2); assert.equal(priorSession.nextSequence, 2);
    assert.equal(state(storage, pending.scope).cursor, 0, "a terminal model answer without commit never consumes source progress");
    policy = "second";
    pending.behavior = async (request, batch, commit) => {
      assert.notEqual(request.taskId, priorSession.id);
      assert.equal(request.continuation.sequence, 1, "a changed prompt starts the replacement conversation at sequence one");
      assert.equal(batch.ticket, prior.ticket);
      assert.equal(request.continuation.content, prior.input, "the uncommitted source batch, context and ticket survive a prompt change intact");
      await commit(empty()); return complete(request);
    };
    await pending.run();
    assert.equal(pending.batch(), null); assert.equal(state(storage, pending.scope).cursor, 1);
    assert.equal(pending.session().nextSequence, 2);

    const committed = harness("committed-receipt");
    committed.add("请记住，我的 NAS 备份目录是 /srv/backup，后续备份讨论使用这个目录。");
    committed.behavior = async (_request, batch, commit) => {
      const source = batch.messages[0];
      await commit({ facts: [{ kind: "fact", subjectId: "alice", content: "阿明的 NAS 备份目录为 /srv/backup。",
        retention: { basis: "explicit", reason: "本人要求后续备份讨论持续使用这一目录。" }, evidence: [{ id: source.id, quote: source.text }] }], topics: [] });
      throw Error("provider response lost after commit");
    };
    await assert.rejects(committed.run(), /provider response lost/);
    const receipt = committed.batch().receipt, oldSession = committed.session(), writes = writeRequests;
    assert(receipt.ok); assert.equal(committed.records().length, 1);
    assert.equal(state(storage, committed.scope).cursor, 1);
    policy = "third";
    committed.behavior = async () => { throw Error("a committed ticket must not be sent to another model conversation"); };
    const replayed = await committed.run();
    assert.equal(replayed.runId, receipt.runId); assert.equal(replayed.saved, receipt.saved);
    assert.notEqual(committed.session().id, oldSession.id);
    assert.equal(committed.session().nextSequence, 1);
    assert.equal(committed.calls.length, 1, "a prompt change reuses an existing receipt without invoking the model again");
    assert.equal(writeRequests, writes, "reconciling a committed receipt does not repeat its memory transaction");
    assert.equal(committed.records().length, 1); assert.equal(committed.batch(), null);
    assert.equal(state(storage, committed.scope).error, "", "a recovered receipt clears the transient provider failure shown to the user");
    assert.equal(state(storage, committed.scope).failures, 0); assert.equal(state(storage, committed.scope).retryAt, 0);
    committed.add("今天不用再补充记忆。");
    committed.behavior = async (request, _batch, commit) => { await commit(empty()); return complete(request); };
    await committed.run();
    const next = committed.calls.at(-1);
    assert.equal(next.taskId, committed.session().id); assert.equal(next.continuation.sequence, 1);
    assert.notEqual(next.prompt, committed.calls[0].prompt, "only a new source ticket enters the updated policy session");
    assert.equal(committed.records().length, 1);

    const slang = harness("public-memes"), triggers = [];
    const runtime = require("../plugins/memory/unified-runtime.cjs");
    const meme = (source, term, meaning, extra = {}) => ({
      term, meaning, evidence: [{ id: source.id, quote: source.text ?? source.content }], ...extra,
    });
    const meaning = "是「有毛病」的谐音，用于玩笑式吐槽。";
    let reviews = 0;
    const slangContext = { ...slang.ctx, dataRoot: root, plugin: { id: "memory", namespace: "bot" }, config: {},
      input: { chatId: slang.scope.chatId, mode: "auto" },
      api: { ...slang.ctx.api, sources: input => input.action === "head"
        ? { upper: slang.messages.at(-1).seq, observedAt: Date.now() - 6 * 60000 } : slang.ctx.api.sources(input),
      generate: async input => {
        reviews++;
        assert.match(input.systemPrompt, /原话明确支持通用含义/);
        const { records } = JSON.parse(input.prompt);
        assert(records.every(item => item.category === "meme"));
        return { text: JSON.stringify({ decisions: records.map(({ id, revision }) => ({
          id, revision, action: "promote", basis: "stable", tier: "long_term", reason: "原话明确解释了常见的网络用法",
        })) }) };
      } } };
    slang.add("有猫饼就是有毛病的谐音，逗人用的");
    slang.add("有猫饼！");
    slang.add("群里把阿明叫作硬盘侠");
    slang.add("@群友 在这群里叫你八爪鱼");
    slang.add("小电视是指猫应激的叫声");
    slang.messages.at(-1).sender.isBot = true;
    slang.behavior = async (request, batch, commit) => {
      triggers.push(state(storage, slang.scope).job.trigger);
      assert.match(request.prompt, /公开网络梗/);
      const [explanation, standalone, personal, mention, bot] = batch.messages;
      await commit({ ...empty(), memes: [
        meme(explanation, "有猫饼", meaning),
        meme(standalone, "有猫饼", meaning),
        meme(personal, "硬盘侠", "是阿明的专属称呼。"),
        meme(mention, "八爪鱼", "是这一群的专属称呼。"),
        meme(personal, "硬盘侠", "是群友的绰号。", { subjectId: "alice" }),
        meme(bot, "小电视", "是猫应激叫声的拟声。"),
      ] });
      return complete(request);
    };
    save(storage, slang.scope, { settingsOverride: { enabled: true, idleMinutes: 5 }, maintenanceNextRun: Date.now() + 60000 });
    assert.equal((await runtime.process(slangContext)).saved, 1);
    assert.equal(reviews, 0, "idle extracts candidates without scheduling a review model");
    const [candidate] = slang.records({ mode: "history", category: "meme" });
    assert.equal(candidate.status, "pending");
    assert.equal(slang.records({ category: "meme" }).length, 0, "unreviewed meme meanings are ineligible for recall");
    const detail = slang.read(candidate.id);
    assert.deepEqual(detail.subjectRefs, [], "a public meme is not assigned to the member who explained it");
    assert.deepEqual(detail.sources.map(source => source.id), [slang.messages[0].id]);

    slang.add("网上说的有猫饼，是把有毛病换成近音开玩笑");
    slang.add("老吴原本是模仿猫应激的叫声，网上也用来称呼猫");
    slang.behavior = async (request, batch, commit) => {
      triggers.push(state(storage, slang.scope).job.trigger);
      const [repeated, newTerm] = batch.messages;
      await commit({ ...empty(), memes: [
        meme(repeated, " 有猫饼 ", meaning),
        meme(newTerm, "老吴", "在猫梗里用来称呼猫，来自猫应激时的叫声。"),
      ] });
      return complete(request);
    };
    save(storage, slang.scope, { maintenanceNextRun: Date.now() - 1 });
    await runtime.process(slangContext);
    assert.deepEqual(triggers, ["idle", "scheduled"]);
    assert.equal(reviews, 1);
    assert.equal(slang.records({ category: "meme" }).length, 2, "scheduled extraction adds a new word and reviews the idle candidate");
    const reviewed = slang.read(candidate.id);
    assert.equal(reviewed.status, "active");
    assert.equal(reviewed.tier, "long_term");
    assert.deepEqual(reviewed.sources.map(source => source.id), [slang.messages[0].id, slang.messages[5].id]);
    assert.equal(harness("other-group").records({ category: "meme" }).length, 0, "a universal definition still follows memory sharing permissions");

    const message = { id: "recall", content: "我的朋友说有猫饼，我想知道怎么接这个梗", sender: { id: "alice", name: "阿明" } };
    const recall = await require("../plugins/memory/utterance-recall.cjs").recall({
      ...slangContext, message, hook: { requestId: "recall-request", messages: [], inputMessages: [message] },
    }, storage, slang.scope, []);
    assert(recall.memories.some(item => item.id === reviewed.id), "a reviewed meme can be recalled even with a participant constraint");
    const nickname = slang.messages[2];
    const revision = await dream.plan(slang.ctx, slang.scope, { ...empty(), revisions: [{
      supersedes: { id: reviewed.id, revision: reviewed.revision }, changeType: "correction",
      content: "有猫饼是本群给阿明起的外号。", evidence: [{ id: nickname.id, quote: nickname.content }],
    }] }, [{ ...nickname, chatId: slang.scope.chatId }], [reviewed]);
    assert.equal(revision.operations.length, 0, "ordinary fact revisions cannot replace a public definition with a nickname");

    const idleExperience = harness("idle-experience");
    idleExperience.add("这次补发的是修正后的活动日程，下次按修正版核对。");
    idleExperience.add("这是我补发的修正版活动日程。");
    Object.assign(idleExperience.messages[1], { direction: "out", source: "agent", networkStatus: "sent", sender: { id: "bot", isBot: true } });
    idleExperience.behavior = async (request, batch, commit) => {
      const [heard, sent] = batch.messages;
      assert.equal(heard.experienceEvidence, "heard"); assert.equal(sent.experienceEvidence, "sent");
      assert.match(request.prompt, /从当前 Bot 自己的视角/);
      await commit({ ...empty(), records: [{ kind: "experience", parts: [
        { kind: "heard", text: "我听阿明说下次按修正版活动日程核对。", evidence: [{ id: heard.id, quote: heard.text }] },
        { kind: "did", text: "我补发了修正版活动日程。", evidence: [{ id: sent.id, quote: sent.text }] },
      ], retention: { basis: "observed", reason: "下次核对活动日程时使用本次补发的修正版。" } }] });
      return complete(request);
    };
    await idleExperience.run();
    const [idleRecord] = idleExperience.records({ kind: "experience" });
    assert.equal(idleRecord.status, "active");
    assert.deepEqual(idleExperience.read(idleRecord.id).sources.map(ref => ref.id), idleExperience.messages.map(row => row.id));

    const forked = harness("forked");
    forked.add("请记住，接龙截止在每周日晚上。");
    forked.add("有猫饼是有毛病的谐音，常用作玩笑式吐槽。");
    forked.add("我把报名清单发给大家了，共十二人。");
    forked.add("模型从来没有看到这句话。");
    const [fact, publicMeme, outbound, unseen] = forked.messages;
    forked.add("下次安排座位要用到今天发的报名人数和名单。");
    const purpose = forked.messages.at(-1);
    forked.add("请以后在本群别回复阿甲。");
    forked.add("请以后在本群别回复阿乙。");
    const [unchecked, confirmed] = forked.messages.slice(-2);
    Object.assign(outbound, { direction: "out", source: "agent", networkStatus: "sent", sender: { id: "bot", isBot: true } });
    forked.add("改昵称的人被算了两次，报名名单请按 QQ 号去重。");
    forked.add("我已按 QQ 号去重，下面是更正后的报名名单。");
    forked.add("我没有发出那份报名名单。");
    const [feedback, corrected, failed] = forked.messages.slice(-3);
    Object.assign(corrected, { direction: "out", source: "agent", networkStatus: "sent", sender: { id: "bot", isBot: true } });
    Object.assign(failed, { direction: "out", source: "agent", networkStatus: "failed", sender: { id: "bot", isBot: true } });
    const visible = [fact, publicMeme, outbound, purpose, unchecked, confirmed, feedback, corrected, failed];
    const captured = [], snapshots = [{ id: "segment", boundary: "segment", at: Date.now() }];
    const part = (kind, text, ...rows) => ({ kind, text, evidence: rows.map(row => ({ id: row.id, quote: row.content })) });
    const experienceProposal = (...parts) => ({ kind: "experience", parts,
      retention: { basis: "observed", reason: "以后整理报名名单时防止改昵称的人被连续算两次。" } });
    const branches = new Map([
      ["facts", { facts: [{ kind: "fact", subjectId: "alice", content: fact.content, evidence: [{ id: fact.id, quote: fact.content }],
        retention: { basis: "explicit", reason: "后续有人问何时结束接龙时使用这个约定。" } },
      { kind: "fact", content: unseen.content, evidence: [{ id: unseen.id, quote: unseen.content }] }],
      verificationRequests: [unchecked, confirmed, unseen, outbound].map(source => ({ evidence: [{ id: source.id, quote: source.content }] })) }],
      ["profiles", { facts: [] }],
      ["memes", { memes: [meme(publicMeme, "有猫饼", meaning)] }],
      ["experience", { records: [
        { kind: "experience", content: "我把十二人的报名清单发到了群里，供下次排座。", retention: { basis: "ongoing", reason: "下次排座需要核对已公布的报名人数。", sourceId: purpose.id },
          evidence: [purpose, outbound].map(row => ({ id: row.id, quote: row.content })) },
        { kind: "experience", content: "我发了一条群消息，已经送达。", evidence: [{ id: outbound.id, quote: outbound.content }] },
        experienceProposal(
          part("heard", "我听到阿明指出改昵称的人被重复统计。", feedback),
          part("did", "我在群里发送了按 QQ 号去重的更正报名名单。", corrected),
          part("learned", "我学到整理报名名单时先按 QQ 号去重。", feedback, corrected)),
        experienceProposal(part("did", "我把只见于用户消息的动作当作已完成。", feedback)),
        experienceProposal(part("did", "我已经发出那条发送失败的回复。", failed)),
        experienceProposal(part("heard", "我从自己发送的回复中听到用户说法。", corrected)),
        experienceProposal(part("learned", "我把自己的说法当成用户反馈。", corrected)),
        experienceProposal(part("heard", "我听到了模型从未看到的话。", unseen)),
      ] }],
    ]);
    const lookups = [], notices = [];
    forked.ctx.api.getCapabilities = async () => ({ features: { operationReceipts: true } });
    forked.ctx.api.sources = async input => {
      assert.equal(input.action, "operationReceipts", "fork extraction must not sweep the raw source feed");
      const source = [unchecked, confirmed].find(item => item.id === input.id);
      assert(source, "only actual visible inbound user's evidence reaches the receipt lookup");
      assert.equal(input.version, source.version);
      assert.equal(input.chatId, forked.scope.chatId);
      lookups.push(input.id);
      return { available: true, receipts: source === confirmed ? [{ id: "existing", status: "completed" }] : [] };
    };
    forked.ctx.api.publishConversationEvent = async event => {
      notices.push(event);
      return { id: "confirmation-notice" };
    };
    forked.ctx.api.conversationForks = async request => {
      if (request.action === "list") return { snapshots };
      if (request.action === "sources") return { items: visible, nextOffset: null };
      captured.push(request);
      return { results: request.branches.map(branch => ({ key: branch.key, output: JSON.stringify(branches.get(branch.key)) })) };
    };
    const nativeMemory = forked.ctx.api.memory, requestKeys = [];
    forked.ctx.api.memory = async input => {
      const result = await nativeMemory(input);
      if (input.action === "batch") {
        requestKeys.push(input.requestKey);
        if (requestKeys.length === 1) throw Error("write acknowledgement lost");
        if (requestKeys.length === 2) return { ...result, items: result.items.slice(1) };
      }
      return result;
    };
    save(storage, forked.scope, { settingsOverride: { enabled: true, idleMinutes: 5 }, maintenanceNextRun: Date.now() + 60000 });
    const forkCtx = { ...forked.ctx, dataRoot: root, message: { chatId: forked.scope.chatId }, input: { mode: "dream" } };
    const queued = [];
    forked.ctx.api.jobs = async request => queued.push(request);
    const boundaryCtx = { ...forkCtx, hook: { snapshot: snapshots[0] } };
    await runtime.conversationBoundary(boundaryCtx);
    assert.deepEqual(queued.map(item => [item.actionId, item.chatId, item.input.mode]), [["process", forked.scope.chatId, "dream"]]);
    await assert.rejects(runtime.process(forkCtx), /acknowledgement lost/);
    put(storage, forkRetries.key(forked.scope), get(storage, forkRetries.key(forked.scope), []).map(item => ({ ...item, retryAt: 0 })));
    await assert.rejects(runtime.process(forkCtx), /回执不完整/);
    put(storage, forkRetries.key(forked.scope), get(storage, forkRetries.key(forked.scope), []).map(item => ({ ...item, retryAt: 0 })));
    await runtime.process(forkCtx);
    assert.equal(captured.length, 1);
    assert.deepEqual(captured[0].branches.map(branch => branch.key), [...branches.keys()]);
    assert.deepEqual(requestKeys, Array(3).fill(requestKeys[0]), "lost or incomplete receipts retry the same write without calling the model again");
    assert.deepEqual(lookups, [unchecked.id, confirmed.id], "replaying a memory commit does not recheck the same operations");
    assert.equal(notices.length, 1);
    assert.equal(notices[0].chatId, forked.scope.chatId);
    assert.equal(notices[0].delivery, "piggyback");
    assert.equal(JSON.parse(notices[0].text).sourceMessageId, unchecked.id);
    assert.equal(forked.records({ mode: "history" }).length, 4, "valid fact, meme and both supported experiences share one write");
    assert.deepEqual(storage.dreamRepository.runs.list(forked.scope, { meaningfulOnly: true }).items[0].counts, { created: 4 });
    const experience = forked.records({ mode: "history", kind: "experience" });
    assert.equal(experience.length, 2);
    assert.equal(experience.find(record => record.status === "pending").tier, "working", "existing ongoing experiences retain their review status");
    const [recalledExperience] = forked.records({ kind: "experience" });
    assert.equal(recalledExperience.status, "active"); assert.equal(recalledExperience.tier, "working");
    const observed = forked.read(recalledExperience.id);
    assert.equal(observed.content.split("\n").length, 3);
    assert.match(observed.content, /我学到整理报名名单时先按 QQ 号去重/);
    assert.deepEqual(observed.sources.map(ref => ref.id), [feedback.id, corrected.id]);
    const recallMessage = { id: "experience-recall", chatId: forked.scope.chatId, content: "重复统计报名名单时怎么按 QQ 号去重？" };
    const recallCtx = { ...forkCtx, config: {}, message: recallMessage, hook: { requestId: recallMessage.id, messages: [] } };
    assert((await runtime.beforeModel(recallCtx)).contextItems.some(item => item.memory?.id === observed.id));
    await runtime.afterModel(recallCtx);
    assert(!forked.records({ mode: "history" }).some(item => item.content === unseen.content));
    assert.equal(state(storage, forked.scope).cursor, 0, "the raw source cursor does not track model visibility");

    forked.add("老吴是在模仿猫应激时发出的叫声，网上也用来指猫。");
    const newer = forked.messages.at(-1);
    visible.push(newer);
    snapshots.push({ id: "current", boundary: null, at: Date.now() });
    branches.set("memes", { memes: [meme(newer, "老吴", "模仿猫应激的叫声，也用来称呼猫。")] });
    assert.equal((await runtime.process(forkCtx)).reason, "not_due", "idle settings no longer extract on a fork-capable host");
    save(storage, forked.scope, { nextRun: Date.now() - 1, maintenanceRetryAt: Date.now() + 60000 });
    await runtime.process(forkCtx);
    assert.equal(captured.length, 2);
    assert.equal(captured[1].id, "current");
    assert(state(storage, forked.scope).nextRun > Date.now(), "extraction advances the daily schedule even during maintenance backoff");
    assert(!JSON.stringify(captured[1].branches).includes(publicMeme.id), "daily Dream only processes remaining visible sources");
    assert.equal(forked.records({ mode: "history", category: "meme" }).length, 2);
    const retrying = harness("wake-retries");
    retrying.add("这轮只是随口聊天。");
    let fail = true, busy = false, cancel;
    const retrySnapshots = [{ id: "wake-failed", boundary: "wake", at: Date.now() }], attempts = [], retryJobs = [];
    retrying.ctx.api.jobs = async request => { retryJobs.push(request); return { id: request.requestKey }; };
    retrying.ctx.api.conversationForks = async request => {
      if (request.action === "list") return { snapshots: retrySnapshots };
      if (request.action === "sources") return { items: retrying.messages, nextOffset: null };
      attempts.push(request.id);
      if (busy) throw Object.assign(Error("foreground"), { code: "CONVERSATION_FORK_BUSY" });
      if (cancel) { cancel.abort(); throw Error("canceled"); }
      if (fail) throw Error("当前会话没有足够空间执行辅助请求");
      return { results: request.branches.map(branch => ({ key: branch.key, output: "{}" })) };
    };
    save(storage, retrying.scope, { settingsOverride: { enabled: true }, nextRun: Date.now() + 86400000,
      maintenanceNextRun: Date.now() + 86400000, failures: 5, retryAt: Date.now() + 86400000 });
    const retryCtx = { ...retrying.ctx, dataRoot: root, message: { chatId: retrying.scope.chatId }, input: { mode: "dream", snapshotId: "wake-failed" } };
    await runtime.conversationBoundary({ ...retryCtx, hook: { snapshot: retrySnapshots[0] } });
    assert.equal(retryJobs.length, 1, "a new boundary recovers chats blocked by the old chat-wide failure count");
    for (let index = 0; index < 3; index++) {
      await assert.rejects(runtime.process(retryCtx), /没有足够空间/);
      assert.equal(get(storage, forkRetries.key(retrying.scope))[0].failures, index + 1);
      if (index < 2) {
        await runtime.process(retryCtx);
        assert.equal(attempts.length, index + 1, "the same round observes its retry delay");
        put(storage, forkRetries.key(retrying.scope), get(storage, forkRetries.key(retrying.scope)).map(item => ({ ...item, retryAt: 0 })));
      }
    }
    await runtime.process(retryCtx);
    await runtime.conversationBoundary({ ...retryCtx, hook: { snapshot: retrySnapshots[0] } });
    assert.equal(attempts.length, 3, "three failed attempts stop this round, even when the old boundary is delivered again");
    assert.equal(retryJobs.length, 1);
    fail = false;
    retrySnapshots[0] = { ...retrySnapshots[0], boundary: "segment", boundaryId: "same-request-segment" };
    await runtime.conversationBoundary({ ...retryCtx, hook: { snapshot: retrySnapshots[0] } });
    await runtime.process({ ...retryCtx, input: retryJobs.at(-1).input });
    assert.equal(attempts.length, 4, "a new segment retries even when it refers to the same captured request as the failed wake");
    assert.notEqual(retryJobs[0].requestKey, retryJobs[1].requestKey);
    for (const boundary of ["wake", "segment", "compaction"]) {
      retrying.add(`这是 ${boundary} 后的新一轮闲聊。`);
      const snapshot = { id: `new-${boundary}`, boundary, at: Date.now() + retrySnapshots.length };
      retrySnapshots.push(snapshot);
      await runtime.conversationBoundary({ ...retryCtx, hook: { snapshot } });
      await runtime.process({ ...retryCtx, input: retryJobs.at(-1).input });
      assert.equal(attempts.at(-1), snapshot.id, `${boundary} processes fresh work instead of retrying the exhausted snapshot`);
    }
    const canceled = { id: "canceled-fork", boundary: "wake", at: Date.now() + 100 };
    retrying.add("新一轮消息用于检查后台让路。");
    retrySnapshots.push(canceled); busy = true;
    const busyCtx = { ...retryCtx, input: { mode: "dream", snapshotId: canceled.id } };
    assert.equal((await runtime.process(busyCtx)).busy, true);
    assert(!get(storage, forkRetries.key(retrying.scope)).some(item => item.id === canceled.id), "busy is not a failed attempt");
    busy = false; cancel = new AbortController();
    await assert.rejects(runtime.process({ ...busyCtx, signal: cancel.signal }), /canceled/);
    assert(!get(storage, forkRetries.key(retrying.scope)).some(item => item.id === canceled.id), "cancellation is not a failed attempt");
    for (let index = 0; index < 3; index++) forkRetries.failed(storage, retrying.scope, "prepared-write", Error("receipt lost"));
    forkRetries.reopenPrepared(storage, retrying.scope, "prepared-write", "prepared-write");
    assert.equal(forkRetries.ready(storage, retrying.scope, "prepared-write"), false);
    forkRetries.reopenPrepared(storage, retrying.scope, "prepared-write", "fresh-boundary");
    assert.equal(forkRetries.ready(storage, retrying.scope, "prepared-write"), true, "a new boundary can resume an existing idempotent write");
    forkRetries.failed(storage, retrying.scope, "prepared-write", Error("receipt still lost"));
    forkRetries.reopenPrepared(storage, retrying.scope, "prepared-write", "fresh-boundary");
    assert.equal(forkRetries.ready(storage, retrying.scope, "prepared-write"), false, "the same new boundary cannot reset its retry delay");

    const usageChat = harness("fork-usage");
    usageChat.add("帮我查一下今天的咖啡预算。");
    usageChat.messages.push({ id: "usage-bot-1", seq: 2, version: "v2", createdAt: Date.now(), direction: "out", source: "agent",
      networkStatus: "sent", sender: { id: "bot", isBot: true }, content: "记得你喜欢拿铁，预算按去年的 30 元算。" });
    usageChat.messages.push({ id: "usage-correction", seq: 3, version: "v3", createdAt: Date.now(), direction: "in", source: "chat",
      sender: { id: "alice", name: "阿明", isBot: false }, content: "你记错了，今年预算已经改了。" });
    const usageActor = { ...usageChat.scope, id: "plugin:memory", permissions: ["memory:read", "memory:write", "memory:manage"], canReadChat: id => id === usageChat.scope.chatId };
    const usedMem = repo.memory(usageActor, { action: "create", requestKey: "u-used", record: { content: "喜欢拿铁", status: "active" } });
    const misappliedMem = repo.memory(usageActor, { action: "create", requestKey: "u-mis", record: { content: "去年咖啡预算 30 元", status: "active" } });
    const unusedMem = repo.memory(usageActor, { action: "create", requestKey: "u-unused", record: { content: "周末去爬山", status: "active" } });
    const memoryRefs = [usedMem, misappliedMem, unusedMem].map(item => ({ id: item.id, revision: item.revision }));
    const usageSnapshots = [{ id: "usage-seg-1", boundary: "segment", at: Date.now() }];
    const usageCaptured = [], queuedModes = [];
    let failUsageCommit = true;
    const baseMemory = usageChat.ctx.api.memory;
    usageChat.ctx.api.memory = async input => {
      if (input.action === "batch" && failUsageCommit) { failUsageCommit = false; throw Error("usage receipt lost"); }
      return baseMemory({ ...input, chatId: usageChat.scope.chatId });
    };
    usageChat.ctx.api.getCapabilities = async () => ({ features: { unifiedMemory: true, persistentContextItems: true, visibleContextItems: true, sourceHead: true, conversationForks: true, memoryUsage: true } });
    usageChat.ctx.api.jobs = async input => { if (input.action === "start") queuedModes.push(input.input?.mode); return { id: input.requestKey, status: "queued" }; };
    usageChat.ctx.api.conversationForks = async req => {
      if (req.action === "list") return { snapshots: usageSnapshots };
      if (req.action === "sources") {
        const offset = req.offset || 0;
        if (req.id === "usage-multipage") {
          return offset === 0
            ? { items: usageChat.messages.slice(0, 2), memoryRefs, nextOffset: 2 }
            : { items: usageChat.messages.slice(2), memoryRefs, nextOffset: null };
        }
        return { items: usageChat.messages, memoryRefs: [...memoryRefs, memoryRefs[0]], nextOffset: null };
      }
      usageCaptured.push(req);
      if (req.id === "usage-reply-only") {
        assert.deepEqual(req.branches.map(b => b.key), ["experience"]);
        assert.doesNotMatch(req.branches[0].instruction, /heard|learned|usage-bot-1|usage-correction/);
        return { results: [{ key: "experience", output: JSON.stringify({
          records: [experienceProposal(part("did", "我发出了新的采购清单。", usageChat.messages.at(-1)))],
          memoryUsages: [{ id: usedMem.id, revision: usedMem.revision, outcome: "used", evidenceId: "usage-bot-3" }],
        }) }] };
      }
      assert.deepEqual(req.branches.map(b => b.key), ["facts", "profiles", "memes", "experience"]);
      return { results: req.branches.map(b => ({ key: b.key, output: JSON.stringify(b.key === "facts" ? {
        facts: req.id === "usage-seg-1" ? [{ kind: "fact", content: "今年咖啡预算已经调整",
          evidence: [{ id: "usage-correction", quote: "今年预算已经改了。" }],
          retention: { basis: "explicit", reason: "用户明确说明预算已变更，后续按新预算计算。" } }] : [],
      } : b.key === "experience" ? {
        records: [],
        memoryUsages: [
          { id: usedMem.id, revision: usedMem.revision, outcome: "used", evidenceId: "usage-bot-1" },
          { id: misappliedMem.id, revision: misappliedMem.revision, outcome: "misapplied", evidenceId: "usage-correction" },
          { id: unusedMem.id, revision: unusedMem.revision, outcome: "used", evidenceId: "usage-correction" },
          { id: "missing-id", revision: 1, outcome: "used", evidenceId: "usage-bot-1" },
        ],
      } : {}) })) };
    };
    usageChat.ctx.api.generate = async () => { throw Error("fork-capable host must not invoke standalone generate for usage assessment"); };
    save(storage, usageChat.scope, { settingsOverride: { enabled: true, idleMinutes: 5 }, nextRun: Date.now() + 60000, maintenanceNextRun: Date.now() + 60000 });
    await runtime.beforeModel({ ...usageChat.ctx, dataRoot: root, message: { id: "bm-1", chatId: usageChat.scope.chatId, content: "测试" },
      hook: { requestId: "bm-1", messages: [], inputMessages: [], visibleContextItems: [{ state: "active", resource: { type: "memory", id: usedMem.id, revision: usedMem.revision } }] } });
    await runtime.afterModel({ ...usageChat.ctx, dataRoot: root, message: { id: "bm-1", chatId: usageChat.scope.chatId }, hook: { requestId: "bm-1" } });
    assert.equal(get(storage, `plus:turn:${usageChat.scope.chatId}:bm-1`), null, "fork-capable host skips recording plus:turn backlog");
    put(storage, `plus:turn:${usageChat.scope.chatId}:legacy-turn`, { delivered: true, answerMessageId: "usage-bot-1", memories: memoryRefs });
    usageChat.ctx.api.sources = async input => input.action === "scopes" ? { scopes: [{ chatId: usageChat.scope.chatId }] } : { items: [], upper: 3, nextCursor: null };
    await runtime.recover({ ...usageChat.ctx, dataRoot: root, input: {} });
    assert(!queuedModes.includes("assess"), "recover does not queue standalone assess when conversationForks is available");
    const usageDreamCtx = { ...usageChat.ctx, dataRoot: root, message: { chatId: usageChat.scope.chatId }, input: { mode: "dream", snapshotId: "usage-seg-1" } };
    await assert.rejects(runtime.process(usageDreamCtx), /usage receipt lost/);
    assert.equal(get(storage, `plus:score:${usedMem.id}:${usedMem.revision}`), null, "failed commit does not record partial usage scores");
    put(storage, forkRetries.key(usageChat.scope), get(storage, forkRetries.key(usageChat.scope), []).map(item => ({ ...item, retryAt: 0 })));
    await runtime.process(usageDreamCtx);
    assert.equal(usageCaptured.length, 1);
    assert.match(usageCaptured[0].branches.find(b => b.key === "experience").instruction, new RegExp(usedMem.id));
    assert.deepEqual(get(storage, `plus:score:${usedMem.id}:${usedMem.revision}`), { selected: 1, used: 1, misapplied: 0, updatedAt: get(storage, `plus:score:${usedMem.id}:${usedMem.revision}`).updatedAt });
    assert.deepEqual(get(storage, `plus:score:${misappliedMem.id}:${misappliedMem.revision}`), { selected: 1, used: 0, misapplied: 1, updatedAt: get(storage, `plus:score:${misappliedMem.id}:${misappliedMem.revision}`).updatedAt });
    assert.deepEqual(get(storage, `plus:score:${unusedMem.id}:${unusedMem.revision}`), { selected: 1, used: 0, misapplied: 0, updatedAt: get(storage, `plus:score:${unusedMem.id}:${unusedMem.revision}`).updatedAt });
    assert.equal(get(storage, `plus:turn:${usageChat.scope.chatId}:legacy-turn`).assessed, true);
    assert.equal(get(storage, `plus:turn:${usageChat.scope.chatId}:legacy-turn`).viaFork, true);
    await require("../plugins/memory/unified-assessment.cjs").syncUsage({ ...usageChat.ctx, dataRoot: root }, storage, usageChat.scope);
    assert.equal(repo.memory(usageActor, { action: "read", id: usedMem.id }).item.successfulRecallCount, 1);

    usageChat.add("补充一条新消息让多页快照再次推进。");
    usageChat.messages.push({ id: "usage-bot-2", seq: 5, version: "v5", createdAt: Date.now(), direction: "out", source: "agent",
      networkStatus: "sent", sender: { id: "bot", isBot: true }, content: "收到，已经记下了。" });
    usageSnapshots.push({ id: "usage-multipage", boundary: "segment", at: Date.now() + 10 });
    const multiCtx = { ...usageChat.ctx, dataRoot: root, message: { chatId: usageChat.scope.chatId }, input: { mode: "dream", snapshotId: "usage-multipage" } };
    await runtime.process(multiCtx);
    await runtime.process(multiCtx);
    assert.equal(get(storage, `plus:score:${usedMem.id}:${usedMem.revision}`).selected, 2, "multi-page fork snapshot increments selected only once");
    usageChat.messages.push({ ...usageChat.messages.at(-1), id: "usage-bot-3", seq: 6, version: "v6", content: "发出采购清单，拿铁按新预算核算。" });
    usageSnapshots.push({ id: "usage-reply-only", boundary: "wake", at: Date.now() + 20 });
    const replies = { ...multiCtx, input: { mode: "dream", snapshotId: "usage-reply-only" } };
    await runtime.process(replies);
    assert.equal(usageChat.records({ kind: "experience" }).length, 1);
    assert.equal(get(storage, `plus:score:${usedMem.id}:${usedMem.revision}`).used, 2);
    const beforeRepeat = usageCaptured.length;
    usageSnapshots.push({ id: "usage-repeat", boundary: "compaction", at: Date.now() + 30 });
    await runtime.process({ ...replies, input: { mode: "dream", snapshotId: "usage-repeat" } });
    assert.equal(usageCaptured.length, beforeRepeat, "overlapping snapshots with no new evidence require no model request");
    console.log("Memory organizer policy: wake/segment/compaction boundaries, three attempts per round, fresh-boundary recovery, cancellation, daily Dream, evidence and idempotent receipts passed.");
  } finally {
    prompts.build = originalBuild; close(); db.close();
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir())); assert(path.basename(root).startsWith("openbot-memory-organizer-policy-"));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
