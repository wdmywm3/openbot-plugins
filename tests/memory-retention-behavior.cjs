"use strict";
const assert = require("node:assert/strict"), fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const host = process.env.OPENBOT_HOST_ROOT || path.resolve(__dirname, "../../openbot");
const { createUnifiedMemoryRepository } = require(path.join(host, "electron/lib/context/unified-memory-repository.cjs"));
const dream = require("../plugins/memory/unified-dream.cjs");
const retention = require("../plugins/memory/unified-retention.cjs");
const { close } = require("../plugins/memory/storage.cjs");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "openbot-memory-retention-")), db = new DatabaseSync(path.join(root, "host.sqlite"));
const scope = { channelId: "bot", chatId: "onebot:group:team" }, otherScope = { ...scope, chatId: "onebot:group:other" };
const sources = new Map(), requests = [];
let clock = Date.now(), sequence = 0;
const repo = createUnifiedMemoryRepository(db, { now: () => clock,
  source: (who, id) => sources.get(JSON.stringify([who.chatId, id])) });
const actor = who => ({ ...who, id: "plugin:memory", permissions: ["read", "write", "manage"].map(name => `memory:${name}`),
  canReadChat: chatId => chatId === who.chatId });
function context(who = scope, signal = new AbortController().signal) {
  return { dataRoot: path.join(root, "plugin"), plugin: { id: "memory", namespace: "bot" }, principal: { ...who, senderId: "alice" }, signal,
    api: {
      memory: async input => { signal.throwIfAborted(); requests.push(input); const { chatId = who.chatId, ...request } = input;
        return repo.memory(actor({ ...who, chatId }), request); },
      memorySpace: async input => { signal.throwIfAborted(); const { chatId = who.chatId, ...request } = input;
        return repo.memorySpace(actor({ ...who, chatId }), request); },
    } };
}
function source(content, who = scope, id = `message-${++sequence}`) {
  const value = { id, seq: sequence, version: `version-${sequence}`, chatId: who.chatId, createdAt: clock,
    direction: "in", source: "chat", sender: { id: "alice", name: "阿明", isBot: false }, content };
  sources.set(JSON.stringify([who.chatId, id]), value); return value;
}
function proposal(material, content, retention, patch = {}) {
  return { kind: "fact", subjectId: "alice", content, evidence: [{ id: material.id, quote: material.content }],
    ...(retention ? { retention } : {}), ...patch };
}
async function extract(item, material, who = scope, extra = {}) {
  return dream.plan(context(who), who, { facts: [item], topics: [], ...extra }, [material], []);
}
function commit(plan, who = scope) {
  if (!plan.operations.length) return [];
  return repo.memory(actor(who), { action: "batch", requestKey: `proposal-${++sequence}`, operations: plan.operations }).items;
}
const read = (id, who = scope) => repo.memory(actor(who), { action: "read", id, mode: "history" }).item;
const current = (who = scope) => repo.memory(actor(who), { action: "search" }).items;

async function checkDetails() {
  const home = { ...scope, chatId: "onebot:private:alice" };
  const runtime = require("../plugins/memory/unified-runtime.cjs");
  const retrieval = require("../plugins/memory/unified-retrieval.cjs");
  const ctx = { ...context(home), config: {}, input: home };
  const { storage } = require("../plugins/memory/unified-state.cjs").current(ctx);
  const use = "增印时让排版师照这套版式出片", loss = "字会被书脊遮住，整批内页要报废";
  const binding = { object: "浮光图册", attribute: "装订留量", value: "九毫米", anchor: "内侧留", conditions: ["锁线版"],
    cues: ["书脊边距", "订口留多少"], loss };
  function fact(row, lookup, reason = use) {
    return proposal(row, row.content, { basis: "stable", reason, lookup });
  }
  const persist = async (text, field, reason) => {
    const row = source(text, home);
    return commit(await extract(fact(row, field, reason), row, home), home)[0];
  };
  const index = async () => {
    for (let i = 0; i < 10; i++) if (!(await retrieval.index(ctx, storage, home)).pending) return;
    assert.fail("文字索引未推进");
  };
  const search = async query => (await runtime.recall({ ...ctx, input: { ...home, query, limit: 1 } })).items[0];
  const note = "浮光图册锁线版内侧留九毫米";
  const book = await persist(note, binding);
  const old = read(book.id, home);
  assert.equal(old.tier, "long_term");
  assert.deepEqual(old.conditions, ["锁线版"]);
  assert.equal((await persist(note, binding)).id, book.id);
  const glue = await persist("浮光图册胶装版内侧留十二毫米", { ...binding, value: "十二毫米", conditions: ["胶装版"] });
  assert.notEqual(glue.id, book.id);
  const second = await persist("春山图册锁线版内侧留九毫米", { ...binding, object: "春山图册" });
  assert.notEqual(second.id, book.id);
  const kiln = { object: "松月釉", attribute: "降温曲线", value: "每小时降八十度", anchor: "出窑前", cues: ["冷却速度", "降温多快"],
    loss: "骤冷会让釉面开裂，整窑都得重烧" };
  const fired = await persist("松月釉出窑前每小时降八十度", kiln, "烧下一批茶盏时给窑炉设程序");
  assert.equal(read(fired.id, home).status, "active");
  for (const [i, title] of ["封面", "扉页", "目录", "色样", "书签", "书套", "环衬", "衬纸", "页码", "封底"].entries()) {
    await persist("浮光图册锁线版" + title + "用色号" + (i + 10), { ...binding, attribute: title + "色号", value: "色号" + (i + 10),
      anchor: title + "用", cues: [title + "配色"], loss: "混用油墨会导致色差和返工" });
  }
  const untyped = source("浮光图册锁线版内侧留九毫米", home);
  assert.equal(retention.admission(fact(untyped, undefined), [untyped], home).status, "pending");
  for (const patch of [{ anchor: "未出现的依据" }, { value: "十一毫米" }, { loss: "" }, { loss: use },
    { conditions: ["精装版"] }, { object: "春山图册" }, { cues: ["一","二","三","四","五"] }]) {
    assert.equal(retention.admission(fact(untyped, { ...binding, ...patch }), [untyped], home), null);
  }
  for (const prefix of ["我猜", "这次临时", "听说", "不要记", "密码是123456，"]) {
    const row = source(prefix + note, home);
    const attempted = fact(row, binding);
    attempted.content = attempted.evidence[0].quote = note;
    assert.equal((await extract(attempted, row, home)).operations.length, 0);
  }
  clock += 366 * 86400000;
  await index();
  // 在同属性的前 512 个指针之外仍能按对象定位。模拟目录与正文读取分开，确保只回读命中项。
  const crowded = { ...home, chatId: "onebot:private:stress" };
  const candidates = [], indexer = require("../plugins/memory/unified-lookup-index.cjs");
  storage.db.exec("SAVEPOINT many_objects");
  try {
    for (let i = 0; i <= 600; i++) {
      const object = "画册第" + i + "卷", content = object + "内侧留九毫米";
      const row = { id: "book-" + i, revision: 1, kind: "fact", content,
        attributes: { retention: { lookup: { ...binding, object } } } };
      indexer.sync(storage, crowded.chatId, row.id, row);
      candidates.push({ id: row.id, revision: row.revision, kind: row.kind, preview: content });
    }
    const picked = await indexer.priorities(ctx, storage, crowded, indexer.focus("画册第600卷的书脊边距"),
      new Map(candidates.map(item => [item.id, item])), [], {});
    assert.deepEqual([...picked.keys()], ["book-600"]);
    let reads = 0;
    const selected = await retrieval.search({ ...ctx, api: { memory: async input => {
      reads++;
      assert.equal(input.id, "book-600");
      return { item: { ...candidates[600], content: candidates[600].preview } };
    } } }, storage, crowded, "画册第600卷的书脊边距", 1, { catalog: candidates });
    assert.equal(selected.records[0].id, "book-600"); assert.equal(reads, 1);
  } finally { storage.db.exec("ROLLBACK TO many_objects; RELEASE many_objects"); }
  const before = requests.length;
  assert.equal((await search("浮光图册锁线版的书脊边距是多少？")).id, book.id);
  assert.equal(requests.slice(before).filter(r => r.action === "read").length, 1, "已索引的线索在读正文前完成排序");
  assert.equal((await search("浮光图册胶装版订口留多少？")).id, glue.id);
  assert.equal((await search("春山图册书脊边距")).id, second.id);
  assert.equal((await search("松月釉冷却速度")).id, fired.id);
  const ask = source("那冷却速度呢？", home);
  const turn = { ...ctx, message: ask, hook: { requestId: ask.id, messages: [{ role: "user", senderId: "alice", content: "松月釉的烧制流程" }] } };
  assert.equal((await runtime.beforeModel(turn)).contextItems.find(item => item.memory)?.memory.id, fired.id);
  await runtime.afterModel(turn);
  const newField = { ...kiln, value: "每小时降六十度", anchor: "出窑前改为", changeType: "change" };
  const change = await persist("松月釉出窑前改为每小时降六十度", newField, "新批次烧制前设置冷却程序");
  assert.equal(change.id, fired.id);
  assert.equal((await search("松月釉冷却速度")).revision, change.revision);
  await index();
  assert.equal((await search("松月釉降温多快")).content, "松月釉出窑前改为每小时降六十度");
  const pointer = () => storage.db.prepare("SELECT revision FROM memory_lookup WHERE chat_id=? AND id=?").get(home.chatId, fired.id);
  assert.equal(pointer().revision, change.revision);
  sources.get(JSON.stringify([home.chatId, read(fired.id, home).sources[0].id])).deleted = true;
  assert.notEqual((await search("松月釉降温多快"))?.id, fired.id);
  await index();
  assert.equal(pointer(), undefined);
  const direct = source("雨燕号出航前听两声短铃", home);
  const directField = { object: "雨燕号", attribute: "开船信号", anchor: "出航前听", value: "两声短铃",
    loss: "错过集合全队要等下一班", cues: ["起航提示"] };
  const remember = (lookup, text = direct.content) => runtime.memory({ ...ctx, message: direct,
    api: { ...ctx.api, sources: async () => ({ item: direct }) }, input: { action: "remember",
      record: { content: text, attributes: { retention: { reason: "参加下一次巡游时判断集合时间", lookup } } } } });
  const bell = await remember(directField);
  assert.equal((await remember(directField)).id, bell.id);
  await assert.rejects(remember({ ...directField, value: "三声短铃" }), /原话/);
  await index();
  assert.equal((await search("雨燕号起航提示")).id, bell.id);
  assert(!require("../plugins/memory/unified-material-policy.cjs").localKnowledge(read(bell.id, home), bell.spaceId));
  const embedded = require("../plugins/memory/unified-lookup-index.cjs").embedding(read(bell.id, home));
  assert(require("../plugins/memory/retrieval.cjs").ids(embedded)[0].input.text.includes("起航提示"));
  assert(!JSON.stringify(embedded.title).includes(directField.loss));
  const withoutHints = repo.memory(actor(home), { action: "create", requestKey: "old-note", record: { content: "旧版样本的封蜡用松香", status: "active" } });
  assert.equal((await search("旧版样本的封蜡")).id, withoutHints.id);
  const bare = repo.memory(actor(home), { action: "create", requestKey: "legacy-place", record: { content: "露营灯平时收在西屋", status: "active" } });
  for (let n = 0; n < 6; n++) repo.memory(actor(home), { action: "create", requestKey: "legacy-noise-" + n,
    record: { content: "露营灯照明模式" + n, status: "active" } });
  assert.equal((await search("露营灯放哪了")).id, bare.id);
  const directHost = repo.memory({ ...actor(home), id: "user:alice" }, { action: "create", requestKey: "host-direct", record: {
    content: "夏至剧团谢幕时用三次闪灯", tier: "long_term", status: "active", subjectRefs: ["alice"],
    attributes: { retention: { reason: "巡演时确认下一幕时间", lookup: { object: "夏至剧团", attribute: "返场约定",
      anchor: "谢幕时用", value: "三次闪灯", cues: ["再上台的提示"], loss: "错过提示会让舞台空场" } } } } });
  const offline = { ...ctx, api: { ...ctx.api, embeddings: async () => ({ ready: false, id: "missing" }), vectorIndex: assert.fail } };
  await retrieval.index(offline, storage, home);
  assert.equal((await search("夏至剧团再上台的提示")).id, directHost.id);
  assert(storage.db.prepare("SELECT 1 FROM memory_lookup WHERE chat_id=? AND id=?").get(home.chatId, directHost.id));
  repo.memory(actor(home), { action: "transition", requestKey: "hide-bell", id: bell.id, expectedRevision: bell.revision, reason: "归档", patch: { status: "archived" } });
  assert.notEqual((await search("雨燕号起航提示"))?.id, bell.id);
  await index();
  assert(!storage.db.prepare("SELECT 1 FROM memory_lookup WHERE chat_id=? AND id=?").get(home.chatId, bell.id));
  console.log("跨领域按需记忆通过对象、属性、条件、证据、追问、直写、更新和撤权检查。");
}

(async () => {
  try {
    const download = source("上午下载了一个 RVC 模型，还没有接入和测试。");
    const downloaded = "阿明上午下载了一个 RVC 模型，尚未接入测试。";
    assert.equal((await extract(proposal(download, downloaded), download)).operations.length, 0,
      "an older proposal without a retention decision cannot become a permanent fact");
    assert.equal((await extract(proposal(download, downloaded, { basis: "ephemeral", reason: "这只是本次聊天的临时下载进度。" }), download)).operations.length, 0);
    assert.equal(current().length, 0, "ordinary one-off progress stays in searchable source history");
    const sent = { ...source("我能画图，也能做 GIF。"), direction: "out", networkStatus: "sent", sender: { id: "bot", isBot: true } };
    const request = source("请记住我们交付的是 GIF，下次修改这份素材时要沿用。");
    const references = [request, sent].map(row => ({ id: row.id, quote: row.content }));
    const experience = { kind: "experience", content: "我在群里说明了能画图和做 GIF。", evidence: references.slice(1) };
    const planExperience = (item, outbound = sent) => dream.plan(context(), scope, { facts: [], topics: [], records: [item] }, [request, outbound], [], { allowExperience: true });
    assert.equal((await planExperience(experience)).operations.length, 0);
    const purpose = { basis: "explicit", reason: "下次修改交付素材时要沿用约定的 GIF 格式。", sourceId: request.id };
    for (const item of [{ ...experience, retention: purpose }, { ...experience, evidence: references, retention: { ...purpose, sourceId: sent.id } },
      { ...experience, evidence: references, retention: { ...purpose, reason: "以后可能有用" } }]) {
      assert.equal((await planExperience(item)).operations.length, 0);
    }
    const handoff = { ...experience, content: "我在群里确认了后续要沿用的 GIF 格式。", evidence: references, retention: purpose };
    assert.equal((await planExperience(handoff, { ...sent, networkStatus: "failed" })).operations.length, 0);
    const remembered = (await planExperience(handoff)).operations[0].record;
    assert.equal(remembered.status, "active"); assert.equal(remembered.attributes.retention.sourceId, request.id);
    for (const value of [{ basis: "stable", reason: "有原话依据" }, { basis: "stable", reason: "" },
      { basis: "stable", reason: "以后可能有用" }, { basis: "unknown", reason: "后续回答使用这条没有分类的内容。" }]) {
      assert.equal(retention.admission(proposal(download, downloaded, value), [download], scope), null,
        "unclassified proposals and generic save reasons cannot claim durable value");
    }
    const allegedBoundary = proposal(download, "阿明的长期边界", { basis: "boundary", reason: "后续创作必须遵守阿明本人的明确要求。" });
    for (const material of [{ ...download, direction: "out" }, { ...download, sender: { id: "alice", isBot: true } },
      { ...download, event: { type: "notice" } }, { ...download, source: "task_report" }, { ...download, sender: { id: "bob" } }]) {
      assert.equal(retention.admission(allegedBoundary, [material], scope), null,
        "bot, platform, task output and another speaker cannot create a person's durable boundary");
    }

    // Even an overly generous extraction model cannot make a first observation
    // durable merely by calling it stable. It must pass the later review lane.
    const fact = { subjectId: "alice", facet: "rvc_setup", value: "downloaded_not_tested", conditions: [], assertion: "self" };
    const pendingPlan = await extract(proposal(download, downloaded, { basis: "stable", reason: "可能有助于下次排查这台设备上的语音部署。" }, { fact }), download);
    const candidate = read(commit(pendingPlan)[0].id);
    assert.equal(candidate.status, "pending"); assert.equal(candidate.tier, "working");
    assert.equal(candidate.attributes.retention.protected, false);
    assert(candidate.expiresAt > clock && candidate.expiresAt <= Date.now() + 14 * 86400000 + 1000);
    assert.equal(current().length, 0, "unreviewed candidates do not appear as current facts or automatic recall material");

    const repeated = source("RVC 模型已经下载到本地了，但还没有测试。");
    const merged = await extract(proposal(repeated, "阿明表示已把 RVC 模型下载到本地，目前未测试。",
      { basis: "stable", reason: "可能有助于后续语音部署排查。" }, { fact }), repeated);
    const updated = commit(merged)[0];
    assert.equal(updated.id, candidate.id, "rewriting the same structured fact adds evidence to its existing candidate");
    assert.equal(read(candidate.id).sources.length, 2);
    assert.equal(read(candidate.id).status, "pending");
    assert.equal(repo.memory(actor(scope), { action: "search", mode: "history", status: "pending" }).items.length, 1);

    for (const section of ["interests", "habits", "self_description"]) {
      const classified = retention.admission(proposal(download, downloaded,
        { basis: "stable", reason: "后续语音部署排查需要核对这个状态。" }, { profileSection: section }), [download], scope);
      assert.equal(classified.status, "pending", "a profile heading cannot turn an ordinary event fact into an immediately effective trait");
      assert.equal(classified.attributes.retention.protected, false);
    }

    const boundary = source("请不要把我作为生成视频的素材，以后都不要。");
    const protectedBoundary = read(commit(await extract(proposal(boundary, "阿明明确要求以后不要将自己用于生成视频素材。",
      { basis: "boundary", reason: "后续创作和素材建议必须遵守本人的明确边界。" }, { kind: "preference", profileSection: "boundaries" }), boundary))[0].id);
    assert.equal(protectedBoundary.status, "active"); assert.equal(protectedBoundary.attributes.retention.protected, true);

    const requested = source("请记住，我的 NAS 备份目录是 /srv/backup，之后讨论备份时按这个目录。");
    const protectedRequest = read(commit(await extract(proposal(requested, "阿明的 NAS 备份目录为 /srv/backup。",
      { basis: "explicit", reason: "本人明确要求在后续备份讨论中保留和使用此目录。" }), requested))[0].id);
    assert.equal(protectedRequest.status, "active"); assert.equal(protectedRequest.attributes.retention.protected, true);

    const preference = source("以后回答我请先给结论，再给必要的解释。");
    const profile = read(commit(await extract(proposal(preference, "阿明希望后续回答先给结论，再给必要解释。",
      { basis: "stable", reason: "后续回答持续遵守本人明确的表达偏好。" }, { kind: "preference", profileSection: "communication" }), preference))[0].id);
    assert.equal(profile.status, "active"); assert.equal(profile.category, "profile");

    const elsewhere = source("RVC 模型已经下载到本地了，但还没有测试。", otherScope);
    const otherCandidate = commit(await extract(proposal(elsewhere, downloaded,
      { basis: "stable", reason: "后续处理这个聊天的语音部署问题。" }, { fact }), elsewhere, otherScope), otherScope)[0];
    assert.notEqual(otherCandidate.id, candidate.id, "same member and wording in another chat do not combine its history");
    assert.equal(read(candidate.id).sources.length, 2);
    assert(requests.filter(input => input.action === "search").every(input => input.chatId === scope.chatId || input.chatId === otherScope.chatId));

    const canceled = new AbortController(); canceled.abort(Error("用户停止整理"));
    await assert.rejects(dream.plan(context(scope, canceled.signal), scope, { facts: [proposal(preference, "已取消的新提案",
      { basis: "stable", reason: "后续回答使用稳定偏好。" })], topics: [] }, [preference], []), /用户停止整理/);
    assert.equal(current().length, 3, "canceling an extraction cannot create another active memory");

    function seedCandidates(who, count, size) {
      for (let i = 0; i < count; i++) repo.memory(actor(who), { action: "create", requestKey: `budget-${who.chatId}-${i}`,
        record: { content: String(i).padStart(4, "0") + "候".repeat(size - 4), kind: "fact", status: "pending", tier: "working",
          expiresAt: clock + 14 * 86400000, attributes: { retention: { version: 1, basis: "stable", reason: "后续具体技术协助时核对这一候选事实。", protected: false, observedAt: clock } } } });
    }
    const countScope = { ...scope, chatId: "onebot:group:count-budget" }, characterScope = { ...scope, chatId: "onebot:group:character-budget" };
    const longCharacterScope = { ...scope, chatId: "onebot:group:long-character-budget" };
    seedCandidates(countScope, 64, 100); seedCandidates(characterScope, 48, 500); seedCandidates(longCharacterScope, 24, 1000);
    for (const who of [countScope, characterScope, longCharacterScope]) {
      const material = source("我有另一台尚未完成部署的测试设备。", who); material.sender.id = "bob";
      const bounded = await extract(proposal(material, "另一位成员的测试设备尚未完成部署。",
        { basis: "ongoing", reason: "后续继续排查这台测试设备的部署条件。" }, { subjectId: "bob" }), material, who);
      assert.equal(bounded.operations.length, 0, "candidate count and text budgets stop growth without removing an older record");
    }
    assert(repo.memory(actor(longCharacterScope), { action: "search", mode: "history", status: "pending" }).items.every(item => item.preview.length < 1000),
      "the long-record budget exercises truncated host previews rather than full candidate content");

    const fullWorking = { ...scope, chatId: "onebot:group:experience-budget" };
    repo.memory(actor(fullWorking), { action: "create", requestKey: "fill-working-text-budget", record: {
      content: "已保存".repeat(Math.ceil(retention.LIMITS.workingCharacters / 3)), status: "active", tier: "working", kind: "experience",
    } });
    const learned = source("下次交付请先确认文件编号里的前导零还在。", fullWorking);
    const listening = { kind: "experience", parts: [{ kind: "heard", text: "我听阿明说下次交付要检查文件编号的前导零。",
      evidence: [{ id: learned.id, quote: learned.content }] }],
    retention: { basis: "observed", reason: "下次交付前核对原文件编号的前导零。" } };
    const fullPlan = await dream.plan(context(fullWorking), fullWorking, { facts: [], topics: [], records: [listening] }, [learned], [], { allowExperience: true });
    assert.equal(fullPlan.operations.length, 0); assert.equal(fullPlan.omitted, 1);
    assert.equal(current(fullWorking).length, 1, "automatic experiences respect the working-memory budget without replacing old records");

    const editedScope = { ...scope, chatId: "onebot:group:manually-edited" };
    const editedSource = source("我有一台临时测试设备，还没有完成部署。", editedScope);
    const editedFact = { subjectId: "alice", facet: "test_device", value: "deployment_incomplete", conditions: [], assertion: "self" };
    const editProposal = material => proposal(material, "阿明的测试设备尚未完成部署。",
      { basis: "ongoing", reason: "后续继续处理这台测试设备的部署问题。" }, { fact: editedFact });
    const editedId = commit(await extract(editProposal(editedSource), editedSource, editedScope), editedScope)[0].id;
    const priorEdit = read(editedId, editedScope);
    repo.memory({ ...actor(editedScope), id: "user:memory-editor" }, { action: "revise", id: editedId, expectedRevision: priorEdit.revision,
      changeType: "edit", requestKey: "manual-review", patch: { attributes: { ...priorEdit.attributes, note: "已人工确认需要暂时保留。" } } });
    assert.equal(retention.protected(read(editedId, editedScope)), true, "a user's manual revision protects a previously automatic candidate");
    const anotherSource = source("测试设备还是没有完成部署。", editedScope);
    commit(await extract(editProposal(anotherSource), anotherSource, editedScope), editedScope);
    assert.equal(read(editedId, editedScope).sources.length, 2);
    assert.equal(retention.protected(read(editedId, editedScope)), true, "merging later evidence must preserve manual protection after updatedBy returns to the plugin");
    const important = source("请记住，以后不要公开我的工作地址。", countScope);
    const importantId = commit(await extract(proposal(important, "阿明要求以后不要公开自己的工作地址。",
      { basis: "boundary", reason: "后续交流和内容分享必须遵守本人的隐私边界。" }, { kind: "preference", profileSection: "boundaries" }), important, countScope), countScope)[0].id;
    assert.equal(read(importantId, countScope).status, "active", "a full candidate queue cannot discard an explicit personal boundary");
    assert.equal(repo.memory(actor(countScope), { action: "search", mode: "history", status: "pending", limit: 100 }).items.length, 64,
      "admission limits do not silently delete or mutate old candidates");

    const home = { ...scope, chatId: "onebot:private:alice" }, ctx = { ...context(home), config: {} };
    const runtime = require("../plugins/memory/unified-runtime.cjs");
    const fork = require("../plugins/memory/unified-fork-organizer.cjs");
    const { storage } = require("../plugins/memory/unified-state.cjs").current({ ...ctx, input: home });
    const purposeLater = { basis: "stable", reason: "每年布置时找圣诞树，忘了要翻遍储藏室。" };
    const store = source("圣诞树平时收在储藏室最上层的蓝箱子里", home);
    const place = (object, value, anchor, changeType) => ({ object, attribute: "位置", value, anchor, changeType,
      loss: "每次取用都要翻遍整个房间", cues: ["放哪", "在哪", "收哪", "搁哪"] });
    function factFor(row, lookup = place("圣诞树", "储藏室最上层的蓝箱子里", "平时收在")) {
      return proposal(row, row.content, { ...purposeLater, lookup }, { subjectId: undefined });
    }
    const mergedFork = fork.merge({ results: fork.branches(home, [store]).map(({ key }) =>
      ({ key, output: JSON.stringify(key === "facts" ? { facts: [factFor(store)] } : {}) })) }, [store], []);
    const [saved] = commit(await dream.plan(ctx, home, mergedFork, [store], []), home);
    const initial = read(saved.id, home);
    assert.equal(initial.tier, "long_term");
    assert.equal(initial.status, "active");
    assert.equal(initial.expiresAt, null);
    assert.deepEqual(initial.subjectRefs, ["alice"]);
    assert(!require("../plugins/memory/unified-material-policy.cjs").localKnowledge(current(home)[0], initial.spaceId));
    const classified = (row, patch, who = home) => retention.admission({ ...factFor(row), ...patch }, [row], who);
    for (const row of [{ ...store, forwarded: true }, { ...store, sender: { id: "bob" } }, { ...store, chatId: scope.chatId }])
      assert.notEqual(classified(row)?.tier, "long_term");
    assert.notEqual(classified(store, { content: "圣诞树平时放在阁楼" })?.tier, "long_term");
    const groupSource = source(store.content);
    assert.notEqual(classified(groupSource, {}, scope)?.tier, "long_term");
    assert.notEqual(classified(groupSource, { subjectId: "bob" }, scope)?.tier, "long_term");
    const groupHome = { ...scope, chatId: "onebot:group:home" };
    for (const [person, place] of [["alice", "阁楼"], ["bob", "车库"]]) {
      const row = source("圣诞树平时放在" + place, groupHome);
      row.sender.id = person;
      commit(await extract({ ...factFor(row, { ...factFor(store).retention.lookup, anchor: "平时放在", value: place }), subjectId: person }, row, groupHome), groupHome);
    }
    const groupHits = await runtime.recall({ ...context(groupHome), input: { chatId: groupHome.chatId, query: "我家圣诞树放哪了" } });
    assert.deepEqual(groupHits.items.map(item => item.content), ["圣诞树平时放在阁楼"]);
    const direct = source("帐篷平时放在阳台柜子里", home);
    const savedDirect = repo.memory({ ...actor(home), id: "user:alice" }, { action: "create", requestKey: "direct", record: {
      status: "active", tier: "long_term", content: direct.content, sources: [{ chatId: home.chatId, id: direct.id, version: direct.version }] } });
    assert.equal((await extract(factFor(direct, place("帐篷", "阳台柜子里", "平时放在")), direct, home)).operations.length, 0);
    assert(!require("../plugins/memory/unified-material-policy.cjs").localKnowledge(read(savedDirect.id, home), savedDirect.spaceId));
    const spare = source("净水器专用滤芯型号是 CX09", home);
    const spareFact = { subjectId: "alice", facet: "滤芯型号", value: "CX09", assertion: "self" };
    assert.equal(classified(spare, { fact: spareFact, retention: { basis: "stable", reason: "换件时核对滤芯型号，避免买错。",
      lookup: { object: "净水器", attribute: "滤芯型号", value: "CX09", anchor: "专用滤芯", loss: "型号不合需要重新购买" } } }).tier, "long_term");
    assert.equal(classified(spare, { fact: spareFact, retention: purposeLater }).status, "pending");

    const manual = source("投影仪电源适配器是 65W", home);
    const [pending] = commit(await extract(proposal(manual, manual.content,
      { basis: "stable", reason: "下次替换适配器时核对额定功率。" }), manual, home), home);
    const proposalId = "promote-adapter";
    require("../plugins/memory/unified-state.cjs").put(storage, "plus:maintenance:" + proposalId, {
      ...pending, proposalId, chatId: home.chatId, status: "pending", target: "long_term", reason: "核对功率" });
    await runtime.manage({ ...ctx, input: { action: "applyMaintenance", id: proposalId, chatId: home.chatId } });
    clock += 366 * 86400000;
    assert.equal(repo.memory(actor(home), { action: "read", id: pending.id }).item.expiresAt, null);
    const noise = ["圣诞树有暖色灯带", "圣诞树高度为两米", "圣诞树是去年买的", "圣诞树有金属支架", "圣诞树可拆卸",
      "圣诞树灯带平时放在抽屉里", "圣诞帽放在衣柜里"].map(content => repo.memory(actor(home), {
        action: "create", requestKey: "noise-" + ++sequence, record: { status: "active", content } }));
    const query = async (text, api = ctx.api) => runtime.recall({ ...ctx, api, input: { chatId: home.chatId, query: text } });
    const ask = async content => {
      const message = source(content, home);
      const turn = { ...ctx, message, hook: { requestId: message.id, messages: [], inputMessages: [message] } };
      const injected = (await runtime.beforeModel(turn)).contextItems.filter(item => item.memory);
      await runtime.afterModel(turn);
      assert(injected.length <= 4);
      return injected.map(item => item.memory);
    };
    for (const text of ["圣诞树放哪了？", "我的圣诞树收在哪里", "圣诞树的位置", "圣诞树放在什么地方？", "那棵圣诞树在哪个箱子里？", "还记得圣诞树搁哪儿了吗"])
      assert.equal((await ask(text))[0]?.id, saved.id, text);
    assert.equal((await ask("圣诞树有多高？"))[0].id, noise[1].id);
    assert.equal((await query("圣诞帽在哪？")).items[0].id, noise.at(-1).id);
    storage.db.prepare("INSERT INTO embedding_receipts(chat_id,collection,id,revision,version,chunk_ids) VALUES(?,?,?,?,?,?)")
      .run(home.chatId, "unified-memory", noise[0].id, 1, "v", '["lamp"]');
    const hybrid = await query("圣诞树在哪？", { ...ctx.api, embeddings: async () => ({ ready: true, version: "v", id: "model" }),
      vectorIndex: async () => ({ matches: [{ id: "lamp", score: 1 }] }) });
    assert.equal(hybrid.retrieval, "hybrid"); assert.equal(hybrid.items[0].id, saved.id);

    const revise = (row, content) => dream.plan(ctx, home, { facts: [], topics: [], revisions: [{
      supersedes: { id: initial.id, revision: initial.revision }, changeType: "change", validFrom: new Date(clock).toISOString(),
      content, lookup: { value: content.endsWith("客厅") ? "客厅" : "车库", anchor: "以后都改放" }, evidence: [{ id: row.id, quote: row.content }] }] }, [row], [initial]);
    for (const text of ["圣诞树今天搬到客厅", "圣诞树暂时放这里", "我猜圣诞树平时收在客厅", "圣诞树可能以后都改放客厅了"]) {
      const row = source(text, home);
      assert.equal((await extract(factFor(row), row, home)).operations.length, 0);
      assert.equal((await revise(row, "圣诞树平时放在客厅")).operations.length, 0);
    }
    assert.equal((await revise(source("帐篷以后都改放车库了", home), "圣诞树平时放在车库")).operations.length, 0);
    const move = source("以后都改放车库了", home);
    assert.equal((await revise({ ...move, sender: { id: "bob" } }, "圣诞树平时放在车库")).operations.length, 0);
    const [changed] = commit(await revise(move, "圣诞树平时放在车库"), home);
    assert.equal(changed.id, saved.id);
    const latest = await query("圣诞树放哪了");
    assert.match(latest.items[0].content, /车库/); assert(!JSON.stringify(latest).includes("蓝箱子"));
    clock++;
    const nextMove = source("圣诞树以后都改放阁楼了", home);
    const [next] = commit(await extract(factFor(nextMove, place("圣诞树", "阁楼", "以后都改放", "change")), nextMove, home), home);
    assert.equal(next.id, saved.id); assert.equal(next.revision, 3);
    assert.match((await query("圣诞树放哪了")).items[0].content, /阁楼/);
    let published;
    await require("../plugins/memory/unified-startup-memory.cjs").run({ ...ctx, api: { ...ctx.api,
      getCapabilities: async () => ({ features: { automaticMemoryIndex: true }, conversationBinding: { privateOwner: true } }),
      sources: async ({ id }) => ({ item: sources.get(JSON.stringify([home.chatId, id])) }),
      memory: async input => input.action === "publishAutomatic" ? (published = input.items) : ctx.api.memory(input),
    } }, storage, home);
    assert.deepEqual(published, []);
    const compatibility = (message, content) => runtime.memory({ ...ctx, message, api: { ...ctx.api, sources: async () => ({ item: message }) },
      input: { action: "revise", id: saved.id, content, changeType: "change", record: { attributes: { retention: { lookup: { anchor: "以后都改放", value: "地窖" } } } } } });
    await assert.rejects(compatibility(source("临时放这里", home), "圣诞树放在客厅"), /原话/);
    clock++;
    const corrected = source("圣诞树以后都改放地窖了", home);
    assert.equal((await compatibility(corrected, "圣诞树放在地窖")).revision, 4);
    assert.equal((await ask("圣诞树放哪了"))[0].revision, 4);
    corrected.deleted = true;
    assert(!(await ask("圣诞树放哪了")).some(item => item.id === saved.id));
    const archived = repo.memory(actor(home), { action: "transition", requestKey: "archive-place", id: savedDirect.id,
      expectedRevision: savedDirect.revision, reason: "归档", patch: { status: "archived" } });
    assert(!(await ask("帐篷放哪了")).some(item => item.id === archived.id));
    repo.memory({ ...actor(home), permissions: ["memory:read", "memory:write", "memory:forget", "memory:manage"], explicitForget: true },
      { action: "forget", id: archived.id, expectedRevision: archived.revision, reason: "永久遗忘", requestKey: "forget-place" });
    const replay = await extract(factFor(direct, place("帐篷", "阳台柜子里", "平时放在")), direct, home);
    assert.throws(() => commit(replay, home), { code: "MEMORY_FORGOTTEN_SOURCE" });
    clock += 30 * 86400000;
    assert(current().some(item => item.id === protectedBoundary.id), "a rarely needed personal boundary stays valid without repeated recalls");
    assert(current().some(item => item.id === protectedRequest.id), "an explicit remember request is not silently expired like a candidate");
    await checkDetails();
    console.log("低频事实通过一年后召回、属性排序、群聊隔离、晋升、修订和遗忘检查。");
    console.log("Memory retention behavior: one-off progress rejected, generous classifications staged, paraphrased evidence merged, explicit/boundary/profile facts preserved, scoped count/text budgets, chat isolation and cancellation passed.");
  } finally {
    close(); db.close();
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir())); assert(path.basename(root).startsWith("openbot-memory-retention-"));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
