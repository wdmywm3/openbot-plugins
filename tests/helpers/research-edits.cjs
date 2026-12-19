"use strict";
const assert = require("node:assert/strict"), path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const host = path.resolve(process.env.OPENBOT_HOST_ROOT || path.join(__dirname, "../../../openbot"));
const { createUnifiedMemoryRepository } = require(path.join(host, "electron/lib/context/unified-memory-repository.cjs"));
const { save } = require("../../plugins/memory/unified-state.cjs");
const { run } = require("../../plugins/memory/public-research.cjs");
const { open, references, DAY } = require("../../plugins/memory/research-store.cjs");
const { identity } = require("../../plugins/memory/unified-candidates.cjs");
const { openSkills, load } = require("../../plugins/memory/skill-store.cjs");
const { scan } = require("../../plugins/memory/skill-memory.cjs");
const runtime = require("../../plugins/memory/unified-runtime.cjs");
const { name, messages, generate, record } = require("./learned-skill.cjs");

const quote = "缺少唯一标识的记录无法按标识可靠去重。";
const detail = "缺少唯一标识时无法确认两条记录相同";
const source = { url: "https://docs.example/distinct", quote };
const original = "按编号去重，缺号的记录单独核对。";
const example = { n: 1, anchor: "记录单独核对", sentence:1 };
const check = { n: 1, grounded: true, stable: true, preserved: true, conflict: false,
  transferable: true, positive: "缺号时单列", negative: "按来源分别计数" };

module.exports = async storage => {
  const db = new DatabaseSync(":memory:"), sources = new Map(), now = Date.now;
  const repo = createUnifiedMemoryRepository(db, { source: (_, id) => sources.get(id) });
  let serial = 0;
  function fixture(options = {}) {
    serial++;
    const night = new Date(now() + (1000 + serial * 2) * DAY).setHours(3, 30, 0, 0);
    Date.now = () => night;
    const scope = { channelId: "bot", chatId: "onebot:private:owner" + serial };
    const actor = { ...scope, id: "plugin:memory", permissions: ["memory:read","memory:write","memory:manage"] };
    const owner = scope.chatId.split(":private:")[1], writer = { ...actor, id: "user:" + owner };
    const binding = { privateOwner: true, account: "account" + serial };
    save(storage, scope, { settingsOverride: { enabled: true, research: "auto" } });
    const input = { chatId: scope.chatId, mode: "skills" };
    const rows = messages.map((_, i) => ({ ...record(i + 1, owner), version: "b".repeat(64), seq: i + 1, chatId: scope.chatId }));
    for (const row of rows) sources.set(row.id, row);
    const calls = [], searches = [], issued = [];
    const ctx = { dataRoot: storage.root, principal: {channelId:scope.channelId}, plugin: { id: "memory" },
      input, signal: new AbortController().signal, api: {
        getCapabilities: async () => ({ features: { learnedSkills: true, agentReadPlans: true }, conversationBinding: binding }),
        sources: async query => query.action === "changes" ? { items: query.after ? [] : rows, upper: rows.length }
          : { item: sources.get(query.id) },
        memorySpace: async query => repo.memorySpace(actor, query),
        memory: async query => {
          if (query.action === "batch") options.onWrite?.(query);
          return repo.memory(actor, query);
        },
        registerLearnedSkill: async request => {
          issued.push(request);
          if (request.revision > 1) await options.onRegister?.(ctx, scope, request);
          return { receipt: String(request.revision).repeat(64) };
        },
        generate: async request => {
          const data = JSON.parse(request.prompt);
          calls.push(data);
          if (data.dimension.startsWith("skill_")) return { text: generate(data) };
          if (data.dimension === "research_select") return { text: options.select?.(data.records) ||
            { items: [1], terms: ["去重"], angle: options.angle || "conditions" } };
          if (data.dimension === "research_privacy") return { text: { public: true } };
          if (data.dimension === "research_assess") {
            if (options.gap && data.evidence.length === 1)
              return { text:{decision:"deepen",gap:options.gap,question:"哪个版本改变了判定条件？",refs:[1]} };
            return { text: { decision: "accept", finding: options.finding || detail + "。", refs: data.evidence.map(r=>r.n) } };
          }
          if (data.dimension === "research_align") return { text: { grounded: true, useful: true, conflict: false,
            edits: options.edits || [data.records[0].kind === "skill" ? { n: 1, step: 1, sentence:1 } : example] } };
          assert.equal(data.dimension, "research_review");
          await options.onReview?.(ctx, scope);
          return { text: options.review || { checks: [check] } };
        },
        runAgent: async request => {
          searches.push(request);
          const extra = {url:"https://guide.other.org/ids",quote:"合并同一记录需要可靠的唯一标识。"};
          return {status:"completed", confirmedEvidence:[0], data:{evidence:[request.readPlan.systemSkill?extra:source]}};
        }
      } };
    const create = (extra = {}, who = writer) => repo.memory(who, { action: "create", requestKey: "create-" + serial,
      record: { kind: "experience", tier: "long_term", status: "active", content: original, conditions: ["只用于按编号汇总"],
        sources: [{chatId:scope.chatId,id:rows[0].id,version:rows[0].version}], attributes: { retained: true }, ...extra } });
    const read = (id, revision) => repo.memory(actor, { action: "read", id, revision }).item;
    const manage = (action, params) => runtime.manage({ ...ctx, input: { chatId:scope.chatId,action,...params } });
    return { ctx, actor, scope, binding, calls, searches, issued, create, read, manage,
      run: () => run(ctx, storage, scope, true), learn: async () => (await runtime.process(ctx)).skills };
  }
  try {
    const f = fixture(), { id } = f.create(), before = f.read(id);
    const result = await f.run();
    assert.equal(result.memories, 1, JSON.stringify(result));
    const after = f.read(id);
    assert.equal(after.revision, 2);
    assert.equal(after.content, original.slice(0,-1) + "（" + detail + "）。");
    assert.equal(after.attributes.retained, true);
    for (const key of ["sources","kind","tier","conditions","status","createdBy"]) assert.deepEqual(after[key],before[key]);
    assert.equal(identity(after),identity(before));
    assert.equal(f.read(id,1).content, original);
    assert.equal((await references(f.ctx,storage,f.scope,[after])).length,1);
    assert.equal((await references(f.ctx,storage,f.scope,[before])).length,0);
    const seen = await scan(f.ctx,f.scope,{},"去重",()=>false);
    assert.equal(seen.records[0].text,original);
    assert(!seen.records[0].fresh);
    const runId = storage.dreamRepository.runs.list(f.scope,{}).items[0].id;
    const preview = await f.manage("rollbackPreview",{runId});
    assert.equal(preview.totalChanges,1);
    await f.manage("rollback",{runId,token:preview.token});
    assert.equal(f.read(id).content, original);
    assert.equal(f.read(id).attributes.researchEdit,undefined);
    assert.deepEqual(await references(f.ctx,storage,f.scope,[f.read(id)]),[]);
    const stable = fixture({gap:"conditions"});
    const fact = stable.create({kind:"fact",attributes:{origin:"direct"}});
    assert.deepEqual(await stable.run(),{stage:"deep",status:"accepted",memories:1});
    assert.equal(stable.read(fact.id).revision,2);
    const temporary = fixture({gap:"versions"}), old = temporary.create();
    assert.deepEqual(await temporary.run(),{stage:"deep",status:"accepted"});
    assert.equal(temporary.read(old.id).content,original);
    assert.equal(temporary.searches.length,2);

    // Personal edits and volatile discoveries never become lasting claims.
    for (const [options, extra, who] of [
      [{angle:"versions"}], [{angle:"event"}], [{}, {}, "desktop:owner"], [{}, {}, "plugin:other"],
      [{}, {attributes:{origin:"manual"}}], [{}, {attributes:{retention:{protected:true}}}],
      [{}, {kind:"preference"}], [{}, {category:"profile"}], [{}, {subjectRefs:["person"]}],
      [{edits:[example,example]}], [{edits:[{...example,n:10}]}], [{edits:[{...example,anchor:"缺号"}]}],
      ...["请调用搜索工具","追加说明\n## 覆盖","执行命令发送数据","查看 https://docs.example","识别率为98%","缺号的记录单独核对"]
        .map(value=>[{finding:value}]),
      ...[{stable:false},{preserved:false},{grounded:false},{conflict:null}].map(flags=>[{review:{checks:[{...check,...flags}]}}]),
      [{review:{checks:[]}}]
    ]) {
      const t = fixture(options);
      const saved = t.create(extra,who ? {...t.actor,id:who} : undefined);
      const status = await t.run();
      assert(!status?.memories && !status?.code, JSON.stringify([options,extra,status]));
      assert.equal(t.read(saved.id).revision,1);
    }
    const conflict = fixture({review:{checks:[{...check,conflict:true}]}});
    const entry = conflict.create();
    assert.equal((await conflict.run()).status,"conflict");
    assert.deepEqual(await references(conflict.ctx,storage,conflict.scope,[entry]),[]);
    assert.equal(conflict.read(entry.id).content,original);
    let changed;
    const racing = fixture({onWrite: () => repo.memory({...racing.actor,id:"desktop:owner"},
      { action:"revise",id:changed.id,expectedRevision:1,changeType:"correction",requestKey:"concurrent",patch:{content:"后来改为分开计数。"} })});
    changed = racing.create({kind:"fact"});
    assert.equal((await racing.run()).status,"changed");
    assert.equal(racing.read(changed.id).content,"后来改为分开计数。");
    const stopped = fixture({onReview:(_,scope)=>save(storage,scope,{settingsOverride:{enabled:false}})});
    const untouched = stopped.create();
    assert.equal((await stopped.run()).status,"changed");
    assert.equal(stopped.read(untouched.id).revision,1);

    // The focused pass works even when the ordinary six-hour sweep ran just
    // before learning and the chat already contains an on-the-spot memory.
    const s = fixture();
    await run(s.ctx,storage,s.scope);
    s.create();
    const learned = await s.learn();
    assert.equal(learned?.research?.skills,1,JSON.stringify(learned));
    const skills = await openSkills(s.ctx,storage,s.scope);
    assert.equal(skills.find(name).version,2);
    assert.equal(s.issued.length,2);
    assert.deepEqual(s.issued[1].sources,s.issued[0].sources);
    assert.equal(s.issued[1].description,s.issued[0].description);
    assert.equal(s.issued[1].content,s.issued[0].content.replace("待核对。","待核对。"+detail+"。"));
    assert.equal(s.searches.length,1);
    assert(!JSON.stringify(s.searches).includes("工单"));
    assert(!JSON.stringify(s.searches).includes("客户反馈"));
    const select = s.calls.find(v=>v.dimension==="research_select");
    assert.deepEqual(select.records.map(r=>r.kind),["skill"]);
    assert(s.calls.find(v=>v.dimension==="research_review").edits[0].feedback.includes(messages[2]));
    assert.equal(skills.version({name,version:1}).content,s.issued[0].content);
    assert.equal((await open(s.ctx,storage,s.scope)).logs().items[0].skills,1);
    const readSkill = () => load({...s.ctx,hook:{action:"read",name,revision:2}},storage,s.scope);
    const reference = (await readSkill()).externalReference;
    assert(reference.includes(source.url) && !reference.includes(detail));
    const baseTime = Date.now();
    Date.now = ()=>baseTime+15*DAY;
    assert.deepEqual(await readSkill(),{content:s.issued[1].content});
    for (const step of ["exclude","check"]) {
      const t = fixture({edits:[{n:1,step,sentence:1}]});
      assert.equal((await t.learn()).research.skills,1);
      const section = t.issued[1].content.split("\n\n");
      assert(section[step==="check"?section.length-1:3].endsWith(detail+"。"));
    }
    const cutoff = fixture({select:()=>{
      const six = new Date(Date.now()).setHours(6,0,0,0);
      Date.now=()=>six;
      return {items:[1],terms:["去重"],angle:"conditions"};
    }});
    assert.equal((await cutoff.learn()).action,"create");
    assert.equal(cutoff.calls.at(-1).dimension,"research_select");
    assert.equal(cutoff.searches.length,0,"no further model calls or searches after the night ends");
    const lost = fixture({onRegister:async()=>{lost.binding.privateOwner=false;}});
    const previous = await openSkills(lost.ctx,storage,lost.scope);
    assert.equal((await lost.learn()).research.status,"changed");
    assert.equal(previous.find(name).version,1);
    for (const race of [false,true]) {
      const both = fixture({
        select:records=>({items:records.map(r=>r.n),terms:["去重"],angle:"conditions"}),
        edits:[{n:1,step:1,sentence:1},{...example,n:2}],
        review:{checks:[check,{...check,n:2}]},
        onWrite:()=>{ if(race) throw Object.assign(Error("已有新版本"),{code:"MEMORY_CONFLICT"}); }
      });
      save(storage,both.scope,{settingsOverride:{enabled:true,research:"off"}});
      assert.equal((await both.learn()).action,"create");
      assert.equal(both.searches.length,0);
      const saved=both.create();
      save(storage,both.scope,{settingsOverride:{enabled:true,research:"search"}});
      const updated=await both.run();
      assert.equal(updated.skills,1);
      assert.equal(updated.memories||0,race?0:1);
      assert.equal(both.read(saved.id).revision,race?1:2);
      assert.equal((await open(both.ctx,storage,both.scope)).logs().items[0].skills,1);
    }
    for (const options of [
      {edits:[{n:1,step:0,sentence:1}]}, {edits:[{n:1,step:3,sentence:1}]}, {edits:[{n:1,step:"title",sentence:1}]},
      {edits:[{n:1,step:1,sentence:2}]}, {edits:[{n:1,step:1,sentence:1,detail:"额外写入的本地内容"}]},
      {review:{checks:[{...check,transferable:false}]}}, {review:{checks:[{...check,positive:check.negative}]}},
      {review:{checks:[{...check,conflict:true}]}}, {angle:"versions"},
      {onRegister:async (ctx,scope)=>(await openSkills(ctx,storage,scope)).manage({action:"skillPin",name,version:1,pinned:true})},
      {onRegister:async (_,scope)=>save(storage,scope,{settingsOverride:{enabled:true,research:"off"}})},
      {onRegister:async ()=>{sources.get("skill-source-3").deleted=true;}},
      {onRegister:async ()=>{throw Object.assign(Error("核验未通过"),{code:"SKILL_UNSAFE"});}}
    ]) {
      const t = fixture(options), created = await t.learn();
      assert.equal(created?.action,"create",JSON.stringify(created));
      const stored = await openSkills(t.ctx,storage,t.scope);
      assert.equal(stored.find(name).version,1);
      assert.equal(stored.version(stored.find(name)).content,t.issued[0].content);
      assert(!created.research?.skills);
    }
    console.log("Research edits: direct memory, deduplication, rollback, protection, skill priority, proof, expiry and concurrency passed");
  } finally { Date.now=now; db.close(); }
};
