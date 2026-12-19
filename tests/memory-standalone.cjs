"use strict";
// Plugin-owned policy tests. The public host APIs below are test doubles;
// transactional host repositories and real workers remain in test:integration.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path"), os = require("node:os");
const runtime = require("../plugins/memory/unified-runtime.cjs");
const scheduling = require("../plugins/memory/unified-scheduling.cjs");
const material = require("../plugins/memory/unified-material-policy.cjs");
const { candidates } = require("../plugins/memory/unified-candidates.cjs");
const { current, state, save, get, put } = require("../plugins/memory/unified-state.cjs");
const { close } = require("../plugins/memory/storage.cjs");
const { visibleRecallDialogue, contextualRecallInput } = require("../plugins/memory/lib/features/channels/channel-recall-input.cjs");
{
  const question = { role: "user", content: "比较两款耳机的续航" };
  const answer = "第二款是紫色耳机";
  const delivered = { role: "user", source: "channel_reply_delivery_receipt", hostObservationId: "receipt-1",
    replyDelivery: { status: "sent", publicContent: answer }, content: "not a display contract" };
  const draft = { role: "assistant", content: "未发出的工具说明", toolCalls: [{ id: "call" }] };
  const followup = contextualRecallInput("那第二款呢？", [question, draft, delivered]);
  assert.ok(!followup.retrievalContext.contextualQuery.includes(draft.content));
  assert.ok(followup.retrievalContext.contextualQuery.includes(answer));
  for (const status of ["pending", "unsent", "failed", "unknown"]) {
    const receipt = { ...delivered, replyDelivery: { status, publicContent: answer } };
    assert.deepEqual(visibleRecallDialogue([receipt]), []);
  }
  assert.deepEqual(visibleRecallDialogue([{ ...delivered, source: "context_update" }]), []);
  assert.deepEqual(visibleRecallDialogue([{ ...delivered, hostObservationId: undefined }]), []);
  assert.deepEqual(visibleRecallDialogue([{ ...delivered, replyDelivery: { status: "sent", reactionOnly: true, publicContent: answer } }]), []);
  assert.deepEqual(visibleRecallDialogue([{ ...delivered, replyDelivery: { status: "partial", publicContent: "第一句" } }]),
    [{ role: "assistant", content: "第一句" }]);
}
const root = fs.mkdtempSync(path.join(os.tmpdir(), "openbot-memory-standalone-"));
const chatId = "onebot:private:owner", source = { id: "message", version: "v1", chatId, content: "我喜欢茶", direction: "in", event: { type: "message" } };
const jobs = [], writes = []; let generated = 0, head = { upper: 1, observedAt: 0 }, now = Date.UTC(2026, 10, 1, 12), passed = 0;
const realNow = Date.now;
const ctx = { dataRoot: root, plugin: { namespace: "opaque-plugin-namespace" }, principal: { channelId: "bot", senderId: "owner" },
  message: { id: "message", chatId }, input: { chatId }, config: {}, signal: new AbortController().signal,
  api: {
    getCapabilities: async () => ({ features: { unifiedMemory: true, persistentContextItems: true, visibleContextItems: true, sourceHead: true } }),
    sources: async input => input.action === "head" ? head : input.action === "read" ? { item: source } : { scopes: [{ chatId }], items: [], upper: 0, nextCursor: null },
    memory: async input => { if (input.action === "search") return { items: [], nextOffset: null };
      if (input.action === "changes") return { items: [], upper: 0, nextCursor: null };
      if (input.action === "read") return { item: { id: input.id, revision: 1, content: "已保存", nextOffset: null } };
      writes.push(input); return { ok: true, id: "mem-new", revision: 1 }; },
    jobs: async input => { jobs.push(input); return input.action === "list" ? { jobs: [] } : { id: `job-${jobs.length}` }; },
    generate: async () => { generated++; throw Error("unexpected model call"); },
  } };
async function check(name, action) { await action(); passed++; console.log(`Memory standalone passed: ${name}`); }
async function manage(input) { return runtime.manage({ ...ctx, input: { chatId, ...input } }); }
(async () => {
  Date.now = () => now;
  try {
    await check("required capabilities fail explicitly", async () => {
      await assert.rejects(runtime.initialize({ ...ctx, api: { ...ctx.api, getCapabilities: async () => ({ features: {} }) } }), /新版 OpenBot/);
      assert.equal(writes.length, 0);
    });
    await runtime.initialize(ctx);
    await check("instance defaults reach background polls and preserve legacy settings, overrides and isolation", async () => {
      const queued = [], dataRoot = path.join(root, "legacy-defaults");
      const background = { ...ctx, dataRoot, principal: {}, message: {}, input: {}, api: { ...ctx.api,
        sources: async input => input.action === "head" ? { upper: 10, observedAt: now - 6 * 60000 }
          : input.action === "changes" ? { items: [source], upper: 10, nextCursor: null } : { scopes: [{ chatId }] },
        jobs: async input => { queued.push(input); return { id: `legacy-${queued.length}` }; },
      } };
      const desktop = { ...background, principal: ctx.principal };
      const { storage } = current(background);
      put(storage, "plus:defaults:bot", { enabled: true, schedule: "daily", dailyTime: "03:00", idleMinutes: 5 });
      assert.equal((await runtime.list(background)).settings.enabled, true, "an opaque namespace must not hide the saved instance default");
      assert.equal((await runtime.list(background)).settings.idleMinutes, 5);
      await runtime.recover(background);
      assert.equal(queued.filter(job => job.input?.mode === "dream").length, 1, "an idle poll with no principal queues real organization, independently of indexing");
      close();
      assert.equal((await runtime.list(background)).settings.idleMinutes, 5, "the migrated setting survives a storage restart");
      const configure = input => runtime.manage({ ...desktop, input: { action: "settings", ...input } });
      await configure({ settings: { enabled: false, idleMinutes: 5 } });
      assert.equal((await runtime.list(background)).settings.enabled, false, "an explicit disable wins over the old enabled row");
      await configure({ settings: { enabled: true, idleMinutes: 5 } });
      await configure({ chatId, settings: { enabled: false } });
      const before = queued.length; await runtime.recover(background);
      assert.equal(queued.slice(before).filter(job => job.input?.mode === "dream").length, 0, "chat overrides remain authoritative");
      assert.equal((await runtime.list({ ...background, dataRoot: path.join(root, "separate-instance") })).settings.enabled, false,
        "another instance's isolated directory never inherits these settings");
      assert.equal(generated, 0, "polling only admits a job; it does not run the model itself");
    });
    await check("nightly skill window follows daily Dream and stays out of daytime schedules", async () => {
      const at = (h,m=0) => new Date(2026,11,12,h,m).getTime();
      const active = {settings:{enabled:true,schedule:"daily",dailyTime:"01:30"}};
      assert.equal(scheduling.skillNight(active,at(1,29)),undefined);
      assert.equal(scheduling.skillNight(active,at(1,30)),at(1,30));
      assert.equal(scheduling.skillNight(active,at(5,59)),at(1,30));
      assert.equal(scheduling.skillNight(active,at(6)),undefined);
      assert.equal(scheduling.skillNight({...active,skillNight:at(1,30)},at(2)),undefined);
      for(const schedule of ["hourly","daily"]) {
        const live={settings:{enabled:true,schedule,dailyTime:"14:30"}};
        assert.equal(scheduling.skillNight(live,at(2,59)),undefined);
        assert.equal(scheduling.skillNight(live,at(3)),at(3));
        assert.equal(scheduling.skillNight(live,at(14,30)),undefined);
      }
    });
    await check("automatic learning waits for Dream, yields between packs and resumes next night", async () => {
      const original=now, at=(day,h,m=0)=>new Date(2026,11,day,h,m).getTime();
      const actions=[], reads=[], requests=[];
      let active=false, stopAtSix=false;
      const rows=Array.from({length:72},(_,i)=>{
        const outgoing=i%3===1;
        return {seq:i+1,id:"row-"+i,version:"a".repeat(64),source:"chat",sender:{id:outgoing?"bot":"owner"},
          content:"资料"+i+"核对结果".repeat(112),direction:outgoing?"out":"in",networkStatus:outgoing?"sent":""};
      });
      const worker={...ctx,dataRoot:path.join(root,"nightly"),input:{chatId,mode:"skills"},api:{...ctx.api,
        getCapabilities:async()=>({features:{learnedSkills:true},conversationBinding:{account:"night",privateOwner:true}}),
        registerLearnedSkill:async()=>assert.fail("no skills expected"),
        conversationForks:async()=>({snapshots:[]}),
        sources:async input=>{
          if(input.action==="scopes")return {scopes:[{chatId}]};
          if(input.action==="read")return {item:rows.find(row=>row.id===input.id)};
          assert.equal(input.action,"changes");
          reads.push(input.after);
          const end=input.after+input.limit;
          return {items:rows.slice(input.after,end),upper:rows.length,nextCursor:end<rows.length?end:null};
        },
        jobs:async input=>{
          actions.push(input.action==="start"?input.input.mode:input.action);
          return input.action==="list"?{jobs:active?[{action:"process",status:"queued"}]:[]}:{executionMs:0};
        },
        generate:async ({prompt})=>{
          requests.push(JSON.parse(prompt).records.filter(r=>r.fresh).map(r=>r.text));
          if(stopAtSix)now=at(13,6);
          return {text:{action:"skip",reason:"simple"}};
        },
      }};
      const {storage,scope}=current(worker);
      const poll=async()=>{actions.length=0;await runtime.recover({...worker,input:{},message:{}});return actions;};
      now=at(12,14);
      save(storage,scope,{settingsOverride:{enabled:true,idleMinutes:0},skillPending:true,nextRun:at(13,3),maintenanceNextRun:at(13,3)});
      assert(!(await poll()).includes("skills"));
      assert.equal((await runtime.process(worker)).reason,"not_due","legacy queued jobs also respect the window");
      now=at(13,3);
      assert((await poll()).includes("dream") && !actions.includes("skills"));
      assert.equal((await runtime.process(worker)).reason,"not_due");
      assert.equal(reads.length,0);
      save(storage,scope,{nextRun:at(14,3),maintenanceFailures:5});
      put(storage,"plus:indexRetry:"+chatId,now-1);
      assert((await poll()).includes("skills"),"a suspended maintenance cycle must not strand the learning cursor");
      assert(actions.indexOf("list")<actions.indexOf("index") && actions.indexOf("index")<actions.indexOf("skills"));
      active=true;
      assert(!(await poll()).includes("skills"),"do not queue the same nightly worker twice");
      active=false;
      scheduling.activity(storage,scope,"turn",true);
      assert.equal((await runtime.process(worker)).reason,"foreground");
      scheduling.activity(storage,scope,"turn",false);
      assert((await runtime.process(worker)).skills.pending);
      assert(actions.includes("yield"),"continue on the host queue without waiting for a minute tick");
      actions.length=0;
      now=at(13,5,59);stopAtSix=true;
      assert((await runtime.process(worker)).skills.pending);
      assert(!actions.includes("yield"));
      assert.equal((await runtime.process(worker)).reason,"not_due");
      assert.equal(requests.length,2);
      assert(!(await poll()).includes("skills"));
      now=at(14,3,1);stopAtSix=false;
      save(storage,scope,{nextRun:at(15,3)});
      assert((await poll()).includes("skills"));
      assert.equal((await runtime.process(worker)).skills.pending,false);
      assert.deepEqual(requests.flat(),rows.map(row=>row.content));
      assert(!(await poll()).includes("skills"),"no automatic rerun after catching up");
      save(storage,scope,{settingsOverride:{enabled:false},skillNight:null});
      assert.equal((await runtime.process(worker)).reason,"not_due");
      now=original;
    });
    await check("settings schedule from save time without model work", async () => {
      await manage({ action: "settings", settings: { enabled: true, schedule: "hourly", idleMinutes: 30 } });
      assert(state(current(ctx).storage, current(ctx).scope).nextRun > now); assert.equal(generated, 0);
      assert.equal((await runtime.process({ ...ctx, input: { chatId, mode: "dream" } })).reason, "not_due");
    });
    await check("legacy chat pause cannot override the saved schedule", async () => {
      const { storage } = current(ctx), key = `plus:state:${chatId}`;
      put(storage, key, { ...get(storage, key), paused: true });
      close();
      assert.equal((await runtime.list(ctx)).settings.enabled, true);
      assert.equal((await runtime.process({ ...ctx, input: { chatId, mode: "dream" } })).reason, "not_due");
      for (const action of ["pause", "resume", "stop"]) await assert.rejects(manage({ action }), /只管理整理策略/);
    });
    await check("index-only processing never invokes the model", async () => {
      const result = await runtime.process({ ...ctx, input: { chatId, mode: "index" } });
      assert.equal(result.index.mode, "text"); assert.equal(result.index.pending, false); assert.equal(result.index.sources.pending, false);
      assert.equal(generated, 0); assert.equal(writes.length, 0);
    });
    await check("idle follows latest source and foreground completion", async () => {
      const { storage, scope } = current(ctx);
      save(storage, scope, { nextRun: now + 7200000 });
      head = { upper: 10, observedAt: now - 60000 };
      assert.equal(await scheduling.due(ctx, storage, scope), "");
      head.observedAt = now - 3600000;
      assert.equal(await scheduling.due(ctx, storage, scope), "idle");
      scheduling.activity(storage, scope, "first", true); scheduling.activity(storage, scope, "second", true);
      scheduling.activity(storage, scope, "first", false);
      assert.equal(scheduling.active(storage, scope), true);
      assert.equal(await scheduling.due(ctx, storage, scope), "");
      scheduling.activity(storage, scope, "second", false);
      assert.equal(await scheduling.due(ctx, storage, scope), "");
      now += 31 * 60000;
      assert.equal(await scheduling.due(ctx, storage, scope), "idle");
    });
    await check("cross-chat input is rejected before work", async () => {
      await assert.rejects(runtime.process({ ...ctx, input: { chatId: "onebot:private:other", mode: "index" } }), /当前聊天/);
    });
    await check("manual run queues one job", async () => {
      const before = jobs.length;
      await manage({ action: "run" });
      const queued = jobs.slice(before).filter(item => item.action === "start");
      assert.equal(queued.length, 1); assert.equal(queued[0].input.dream, true); assert.equal(queued[0].chatId, chatId);
    });
    await check("unavailable and undelivered sources are excluded", () => {
      for (const key of ["deleted", "routeBlocked", "memoryExcluded"]) assert.equal(material.admit({ ...source, [key]: true }), false, key);
      for (const networkStatus of ["failed", "unknown"]) assert.equal(material.admit({ ...source, direction: "out", networkStatus }), false);
      assert.equal(material.admit(source), true); assert.equal(material.admit({ ...source, direction: "out", networkStatus: "sent" }), true);
    });
    await check("notifications and task reports cannot support personal facts", () => {
      const allowed = item => material.factsAllowed([{ id: item.id }], [item]);
      assert.equal(allowed(source), true);
      assert.equal(allowed({ ...source, event: { type: "notice" } }), false);
      assert.equal(allowed({ ...source, source: "task_report" }), false);
    });
    await check("equivalent candidates combine evidence without merging subjects or conditions", () => {
      const operations = [], before = [], add = candidates([], operations, before);
      const record = { content: "喜欢茶", kind: "preference", subjectRefs: ["owner"], conditions: ["早上"], sources: [{ id: "a", version: "v1" }] };
      add(structuredClone(record)); add({ ...record, sources: [{ id: "b", version: "v1" }] });
      assert.equal(operations.length, 1); assert.deepEqual(operations[0].record.sources.map(item => item.id), ["a", "b"]);
      add({ ...record, subjectRefs: ["other"] }); add({ ...record, conditions: ["晚上"] }); assert.equal(operations.length, 3);
    });
    await check("existing long content uses revisions to add evidence", () => {
      const operations = [], before = [], record = { id: "mem-existing", revision: 7, content: "长经历".repeat(700), sources: [{ id: "a", version: "v1" }] };
      candidates([record], operations, before)({ ...record, sources: [{ id: "b", version: "v1" }] });
      assert.equal(operations.length, 1); assert.equal(operations[0].action, "revise"); assert.equal(operations[0].expectedRevision, 7);
      assert.equal(operations[0].patch.sources.length, 2);
    });
    await check("compatibility writes use host memory and current evidence", async () => {
      const result = await runtime.memory({ ...ctx, input: { action: "remember", content: "主人喜欢茶" } });
      assert.equal(result.ok, true); assert.equal(writes.at(-1).action, "create"); assert.equal(writes.at(-1).record.sources[0].version, "v1");
      const { storage } = current(ctx);
      assert.equal(storage.db.prepare("SELECT count(*) AS count FROM channel_memories").get().count, 0);
      source.deleted = true;
      await assert.rejects(runtime.memory({ ...ctx, input: { action: "remember", content: "不得恢复" } }), /原始消息已不可用/);
      source.deleted = false;
      await assert.rejects(runtime.memory({ ...ctx, input: { action: "forget", id: "mem-existing" } }), /永久遗忘请使用宿主/);
    });
    await check("explicit cutover drops unfinished work but preserves memories and disabled settings", async () => {
      await manage({ action: "settings", settings: { enabled: false } });
      const { storage, scope } = current(ctx), beforeWrites = writes.length;
      save(storage, scope, { job: { upper: 90, prepared: true } }); put(storage, `plus:plan:${chatId}`, { operations: [{ action: "create" }] });
      head = { upper: 77, observedAt: now };
      await manage({ action: "startFromNow", requestKey: "cutover-one" });
      const page = await runtime.list(ctx);
      assert.equal(page.checkpoint.cursor, 77); assert.equal(page.pending, false); assert.equal(page.settings.enabled, false);
      assert.equal(writes.length, beforeWrites); assert.equal(get(storage, `plus:plan:${chatId}`), null);
      close(); assert.equal((await runtime.list(ctx)).checkpoint.cursor, 77, "cutover persists across storage restart");
    });
    await check("cutover retry does not skip messages received after the first request", async () => {
      head.upper = 78;
      const receipt = await manage({ action: "startFromNow", requestKey: "cutover-one" });
      assert.equal(receipt.chats[0].cursor, 77); assert.equal((await runtime.list(ctx)).checkpoint.cursor, 77);
    });
    await check("running jobs and source failures leave checkpoints unchanged", async () => {
      await assert.rejects(runtime.manage({ ...ctx, input: { chatId, action: "startFromNow", requestKey: "busy" }, api: { ...ctx.api,
        jobs: async () => ({ jobs: [{ action: "process", status: "running" }] }) } }), /请等任务结束/);
      await assert.rejects(runtime.manage({ ...ctx, input: { chatId, action: "startFromNow", requestKey: "failed-head" }, api: { ...ctx.api,
        sources: async () => { throw Error("source temporarily unavailable"); } } }), /temporarily unavailable/);
      assert.equal((await runtime.list(ctx)).checkpoint.cursor, 77);
    });
    await check("idle checks and completed empty scans share the committed cursor", async () => {
      await manage({ action: "settings", settings: { enabled: true, schedule: "hourly", idleMinutes: 5 } });
      const { storage, scope } = current(ctx); head = { upper: 78, observedAt: now - 600000 };
      assert.equal(await scheduling.due(ctx, storage, scope), "idle"); assert.equal(state(storage, scope).cursor, 77);
      const empty = { ...ctx, input: { chatId, mode: "dream" }, api: { ...ctx.api,
        sources: async input => input.action === "head" ? head : { items: [], upper: 78, nextCursor: null } } };
      await runtime.process(empty); assert.equal((await runtime.list(ctx)).checkpoint.cursor, 78);
      assert.equal(await scheduling.due(ctx, storage, scope), ""); assert.equal(generated, 0);
    });
    await check("instance cutover validates all source heads before changing any chat", async () => {
      const other = "onebot:group:second", scoped = { ...ctx, message: {}, input: { action: "startFromNow", requestKey: "instance-failure" }, api: { ...ctx.api,
        sources: async input => input.action === "scopes" ? { scopes: [{ chatId }, { chatId: other }] } : input.chatId === other ? { upper: 9 } : { upper: -1 } } };
      await assert.rejects(runtime.manage(scoped), /起点未修改/);
      assert.equal((await runtime.list(ctx)).checkpoint.cursor, 78);
      const success = await runtime.manage({ ...scoped, input: { action: "startFromNow", requestKey: "instance-success" }, api: { ...scoped.api,
        sources: async input => input.action === "scopes" ? { scopes: [{ chatId }, { chatId: other }] } : { upper: input.chatId === other ? 9 : 80 } } });
      assert.equal(success.chats.length, 2); assert.equal((await runtime.list(ctx)).checkpoint.cursor, 80);
      assert.equal(state(current(ctx).storage, { channelId: "bot", chatId: other }).cursor, 9);
    });
    await check("concurrent instance retry keeps the first committed cutover", async () => {
      let release, entered; const waiting = new Promise(resolve => { entered = resolve; });
      const scoped = { ...ctx, message: {}, input: { action: "startFromNow", requestKey: "concurrent-instance" }, api: { ...ctx.api,
        sources: async input => input.action === "scopes" ? { scopes: [{ chatId }] } : { upper: 81 } } };
      const delayed = runtime.manage({ ...scoped, api: { ...scoped.api, sources: async input => {
        if (input.action === "scopes") { entered(); await new Promise(resolve => { release = resolve; }); return { scopes: [{ chatId }] }; }
        return { upper: 82 };
      } } });
      await waiting; const first = await runtime.manage(scoped); release(); const retry = await delayed;
      assert.deepEqual(retry, first); assert.equal((await runtime.list(ctx)).checkpoint.cursor, 81);
    });
    console.log(`Memory standalone: ${passed}/${passed} plugin policy checks passed; host API doubles, real plugin SQLite, no host checkout.`);
  } finally {
    Date.now = realNow; close();
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir())); assert(path.basename(root).startsWith("openbot-memory-standalone-"));
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
