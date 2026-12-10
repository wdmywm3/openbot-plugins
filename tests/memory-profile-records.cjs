"use strict";
const assert = require("node:assert/strict"), fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const host = process.env.OPENBOT_HOST_ROOT || path.resolve(__dirname, "../../openbot");
const { createUnifiedMemoryRepository } = require(path.join(host, "electron/lib/context/unified-memory-repository.cjs"));
const { factProjection } = require("../plugins/memory/lib/features/channels/channel-memory-write.cjs");
const forks = require("../plugins/memory/unified-fork-organizer.cjs"), migration = require("../plugins/memory/unified-profile-migration.cjs");
const dream = require("../plugins/memory/unified-dream.cjs");
const { open, close } = require("../plugins/memory/storage.cjs"), { put } = require("../plugins/memory/unified-state.cjs");
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "openbot-profile-records-")), db = new DatabaseSync(":memory:"), storage = open(temp);
const scope = { channelId: "bot", chatId: "onebot:group:a" }, messages = new Map(), base = Date.now() - 86400000;
const actor = { ...scope, id: "plugin:memory", permissions: ["memory:read", "memory:write", "memory:manage"], canReadChat: id => id === scope.chatId };
const repo = createUnifiedMemoryRepository(db, { source: (_, id) => messages.get(id) });
const ctx = { signal: new AbortController().signal, api: {
  memory: async input => repo.memory(actor, input), memorySpace: async input => repo.memorySpace(actor, input),
  sources: async input => ({ item: messages.get(input.id) }),
} };
let seq = 0;
const add = (content, minute, extra = {}) => {
  ++seq;
  const item = { ...scope, id: "m" + seq, version: "v" + seq, seq, createdAt: base + minute * 60000,
    sender: { id: "member", name: "小林" }, direction: "in", source: "chat", content, ...extra };
  messages.set(item.id, item); return item;
};
const search = input => repo.memory(actor, { action: "search", mode: "history", ...input }).items;
const read = id => repo.memory(actor, { action: "read", mode: "history", id }).item;
const seed = (record, requestKey) => repo.memory(actor, { action: "create", requestKey, record });
async function checkProfiles() {
  const source = add("我到现在不吃鱼", 1), content = "小林自述不吃鱼";
  const fact = { subjectId: "member", facet: "饮食偏好", value: "不吃鱼", assertion: "self" };
  const evidence = [{ id: source.id, quote: source.content }];
  const proposal = { kind: "fact", content, subjectId: "member", evidence, fact, retention: { basis: "stable", reason: "下次为这位成员推荐菜品时避开鱼。" } };
  const profile = { ...proposal, kind: "preference", profileSection: "habits" };
  const plan = await dream.plan(ctx, scope, { facts: [proposal, profile], topics: [] }, [source], []);
  assert.equal(plan.operations.length, 1);
  assert.equal(plan.operations[0].record.category, "profile");
  assert.equal(plan.operations[0].record.kind, "fact");
  assert.equal(plan.operations[0].record.content, "不吃鱼");
  assert.equal(plan.operations[0].record.attributes.fact.facet, "饮食习惯");
  const original = { content, subjectRefs: ["member"], sources: [{ ...evidence[0], chatId: scope.chatId, version: source.version }],
    kind: "fact", tier: "long_term", status: "active", attributes: { fact: factProjection(fact, content), retention: { protected: false } } };
  const ordinary = seed(original, "old-fact"), canonical = seed({ ...original, kind: "preference", category: "profile",
    attributes: { ...original.attributes, profile: { basis: "self_report", section: "habits" }, retention: { protected: true } } }, "old-profile");
  const protectedRecord = seed({ ...original, attributes: { ...original.attributes, retention: { protected: true } } }, "protected");
  const differentSource = add("我确实没吃鱼", 2);
  const distinct = seed({ ...original, sources: [{ chatId: scope.chatId, id: differentSource.id, version: differentSource.version, quote: differentSource.content }] }, "other-source");
  const soySource = add("我平时爱喝豆浆", 3), soyText = "小林平时爱喝豆浆";
  const soy = seed({ ...original, content: soyText, sources: [{ chatId: scope.chatId, id: soySource.id, version: soySource.version, quote: soySource.content }],
    attributes: { fact: factProjection({ ...fact, value: "爱喝豆浆" }, soyText), retention: { protected: false, basis: "stable" } } }, "standalone-food-fact");
  put(storage, migration.key(scope), { after: 200, complete: true });
  assert(migration.pending(storage, scope));
  while ((await migration.classify(ctx, storage, scope)).pending) {}
  assert(!migration.pending(storage, scope));
  assert.equal(read(protectedRecord.id).status, "active"); assert.equal(read(distinct.id).status, "active");
  assert.equal(read(ordinary.id).status, "archived");
  assert.equal(read(soy.id).category, "profile"); assert.equal(read(soy.id).attributes.profile.section, "habits");
  assert(read(canonical.id).relations.some(link => link.id === ordinary.id));
  assert.equal(read(canonical.id).content, "不吃鱼");
  assert.equal(read(canonical.id).attributes.fact.facet, "饮食习惯");
  assert.equal(repo.memory(actor, { action: "read", id: canonical.id, revision: 1 }).item.content, content);
  assert.equal(read(canonical.id).sources[0].quote, "我到现在不吃鱼");
  assert.equal(repo.memory(actor, { action: "read", id: ordinary.id, revision: 1 }).item.content, content);
  const repeat = await dream.plan(ctx, scope, { facts: [profile], topics: [] }, [source], []);
  assert(!repeat.operations.some(op => op.action === "create"));
  assert.equal((await migration.classify(ctx, storage, scope)).pending, false);
  const likes = add("我一直很喜欢这套漫画", 4);
  const likePlan = await dream.plan(ctx, scope, { facts: [{ ...profile, content: "小林自述一直喜欢这套漫画", profileSection: "interests",
    fact: { ...fact, facet: "兴趣爱好", value: "喜欢这套漫画" }, evidence: [{ id: likes.id, quote: likes.content }] }], topics: [] }, [likes], []);
  assert.equal(likePlan.operations[0].record.attributes.profile.basis, "self_report");
}
async function checkGender() {
  const sender = { id: "helper", name: "小青" };
  const gender = async (source, value) => dream.plan(ctx, scope, { facts: [{ kind: "fact", content: `小青自述性别为${value}`, subjectId: sender.id, profileSection: "identity",
    retention: { basis: "stable", reason: "在后续需要本人性别资料时使用本人确认的说法。" },
    fact: { subjectId: sender.id, facet: "性别", value, assertion: "self" }, evidence: [{ id: source.id, quote: source.content }] }], topics: [] }, [source], []);
  const g = add("我是女生。", 5, { sender }), gp = await gender(g, "女");
  assert.equal(gp.operations[0].record.attributes.profile.value, "女");
  const originalGender = seed(gp.operations[0].record, "first-gender");
  const updated = await gender(add("之前写错了，我的性别是非二元。", 10, { sender }), "非二元");
  assert.equal(updated.operations[0].id, originalGender.id); assert.equal(updated.operations[0].patch.attributes.profile.value, "非二元");
  for (const quote of ["我不是女生。", "她是女生。", "我是女生的朋友。", "头像看着像女生。", "她说：“我是女生。”"]) {
    assert.equal((await gender(add(quote, 12, { sender }), "女")).operations.length, 0);
  }
}
async function checkRetiredProfileReview() {
  const sender = { id: "guide", name: "小安" };
  const days = [0, 1, 2].map(i => add("先把完整的报错发出来，我帮你看看。" + i, -7500 + i * 1560, { sender }));
  const branches = [];
  ctx.api.conversationForks = async req => {
    if (req.action === "list") return { snapshots: [{ id: "help", boundary: "segment", at: days.at(-1).createdAt }] };
    if (req.action === "sources") return { items: days, nextOffset: null };
    branches.push(...req.branches);
    return { results: req.branches.map(branch => ({ key: branch.key, output: JSON.stringify(branch.key === "profiles"
      ? { impressions: [{ subjectId: sender.id, behavior: "常先问清别人试过什么", impression: "有条理",
        evidence: days.map(s => ({ id: s.id, quote: s.content })) }], usages: [{ type: "expression", messageId: days[0].id, expression: "先把完整" }] } : {}) })) };
  };
  assert.equal((await forks.run(ctx, storage, scope, "manual")).saved, 0);
  assert.equal(search({ subjectId: sender.id, category: "profile" }).length, 0, "model-proposed impressions or usages are ignored");
  const prompt = branches.find(branch => branch.key === "profiles").instruction;
  assert(!/impressions|usages/.test(prompt), "profile prompt no longer requests impressions or usages");
  assert(!/impressions|usages/.test(require("../plugins/memory/unified-dream-prompts.cjs").build(ctx, storage, scope).system));
}
async function checkActiveTool() {
  const runtime = require("../plugins/memory/unified-runtime.cjs"), sender = { id: "active-member", name: "阿晓" };
  const source = add("我不吃香菜。", -65, { sender });
  const fields = { category: "profile", kind: "preference", content: "阿晓自述不吃香菜", subjectRefs: [sender.id],
    attributes: { profile: { section: "habits" }, fact: { subjectId: sender.id, facet: "饮食偏好", value: "不吃香菜", assertion: "self" } } };
  const call = input => runtime.memory({ ...ctx, dataRoot: temp, message: source, principal: scope, plugin: { id: "memory" }, input });
  const first = await call({ action: "remember", record: fields, sourceQuote: source.content });
  assert.equal(read(first.id).category, "profile"); assert.equal(read(first.id).sources[0].quote, source.content);
  assert.equal(read(first.id).content, "不吃香菜"); assert.equal(read(first.id).attributes.profile.basis, "self_report");
  const wrong = { ...fields, content: "不喜欢吃香菜", attributes: { ...fields.attributes, fact: { ...fields.attributes.fact, value: "不喜欢吃香菜" } } };
  await assert.rejects(call({ action: "remember", record: wrong, sourceQuote: source.content }), { code: "PROFILE_EVIDENCE" });
  const positive = { ...fields, content: "吃香菜", attributes: { ...fields.attributes, fact: { ...fields.attributes.fact, value: "吃香菜" } } };
  await assert.rejects(call({ action: "remember", record: positive, sourceQuote: "吃香菜" }), { code: "PROFILE_EVIDENCE" });
  const different = add("我不喜欢吃香菜，有时也会吃。", 2, { sender });
  const savedTaste = await call({ action: "remember", record: wrong, sourceMessageId: different.id, sourceQuote: "我不喜欢吃香菜" });
  assert.notEqual(savedTaste.id, first.id); assert.equal(read(savedTaste.id).kind, "preference");
  assert.equal(read(savedTaste.id).attributes.fact.facet, "饮食偏好");
  const qualified = add("我只在公司不吃香菜。", 3, { sender });
  const kept = await call({ action: "remember", record: { ...fields, content: "阿晓自述只在公司不吃香菜",
    attributes: { ...fields.attributes, fact: { ...fields.attributes.fact, conditions: ["在公司"] } } }, sourceMessageId: qualified.id, sourceQuote: qualified.content });
  assert.equal(read(kept.id).content, "只在公司不吃香菜");
  assert.deepEqual(read(kept.id).attributes.fact.conditions, ["在公司"]);
  const duplicate = await call({ action: "remember", record: fields, sourceQuote: source.content, requestKey: "another-request" });
  assert.equal(duplicate.id, first.id);
  await assert.rejects(call({ action: "remember", record: { ...fields, subjectRefs: ["other"] }, sourceQuote: source.content }), /原话/);
  await assert.rejects(call({ action: "remember", record: fields, sourceQuote: "我喜欢香菜" }), /原话/);
  const prepared = await dream.plan(ctx, scope, { facts: [{ kind: "preference", subjectId: sender.id, content: fields.content, fact: fields.attributes.fact,
    profileSection: "habits", retention: { basis: "stable", reason: "以后在群内推荐饮食时避开香菜。" }, evidence: [{ id: source.id, quote: source.content }] }], topics: [] }, [source], []);
  assert(!prepared.operations.some(op => op.action === "create"));
}
(async () => {
  try { await checkProfiles(); await checkGender(); await checkRetiredProfileReview(); await checkActiveTool(); console.log("Personal memory: active tool and organizer share profiles, with gender self-report and no background profile review."); }
  finally { db.close(); close(); fs.rmSync(temp, { recursive: true, force: true }); }
})().catch(error => { console.error(error); process.exitCode = 1; });
