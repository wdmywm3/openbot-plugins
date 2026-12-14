"use strict";
const assert = require("node:assert/strict"), fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const host = path.resolve(process.env.OPENBOT_HOST_ROOT || path.join(__dirname, "../../openbot"));
const fromHost = require("node:module").createRequire(path.join(host, "package.json"));
const { createAuditFixture } = fromHost("./scripts/audit-prompt-cache.cjs");
const { createUnifiedMemoryRepository } = fromHost("./electron/lib/context/unified-memory-repository.cjs");
const { createPluginMaterialResolver } = fromHost("./electron/lib/plugins/plugin-material-resolver.cjs");
const { applyPluginPrompt } = fromHost("./electron/lib/plugins/plugin-prompt.cjs");
const plus = require("../plugins/memory/unified-runtime.cjs"), { close } = require("../plugins/memory/storage.cjs");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "openbot-plus-context-")), db = new DatabaseSync(path.join(root, "host.sqlite"));
const scope = { channelId: "bot", chatId: "onebot:group:1" };
(async () => {
  const info = console.info; console.info = () => {};
  try {
    const sourceScope = { ...scope, chatId: "onebot:private:owner" }, sources = new Map();
    const repo = createUnifiedMemoryRepository(db, { source: (owner, id) => sources.get(`${owner.chatId}:${id}`),
      sourceAllowed: (owner, ref) => owner.canReadChat?.(ref.chatId) ?? owner.chatId === ref.chatId });
    const actor = { ...scope, id: "plugin:memory", explicitForget: true,
      permissions: ["memory:read", "memory:write", "memory:manage", "memory:forget", "memory:share"] };
    let a = repo.memory(actor, { action: "create", requestKey: "a", record: { content: "咖啡偏好 ORIGINAL_ESPRESSO", status: "active" } });
    repo.memory(actor, { action: "create", requestKey: "b", record: { content: "茶叶偏好 ORIGINAL_TEA", status: "active" } });
    const plugin = { id: "memory", permissions: [...actor.permissions, "hook:beforeModel", "prompt:system"] };
    const resolve = createPluginMaterialResolver({ resolveChannel: () => ({ id: "bot" }), botPluginsFor: () => [plugin], permitted: () => true, memories: repo });
    let query = "咖啡", hasPublicNote = false;
    const ctx = { dataRoot: path.join(root, "plugin"), principal: { channelId: "bot", senderId: "123" }, plugin: { namespace: "bot" },
      config: {}, signal: new AbortController().signal, input: { chatId: scope.chatId },
      api: { memory: async ({ chatId, ...input }) => repo.memory({ ...actor, chatId: chatId || scope.chatId }, input) } };
    const fixture = createAuditFixture(root, { channel: true, contextUpdates: true, extraCommands: {
      _resolveChannelContextResource: resolve,
      runChannelModelHook: async args => {
        if (args.type !== "beforeModel") return args.payload;
        const result = await plus.beforeModel({ ...ctx, hook: args.payload, message: { id: args.payload.requestId, chatId: scope.chatId, content: query } });
        if (hasPublicNote) {
          assert(result.requestContext?.includes("docs.example/sqlite"),"the matched revision carries its public reference");
          assert(!result.requestContext.includes("青石复盘"),"no second copy of private records");
          assert(!result.systemPromptAppend.includes("docs.example"));
        } else assert.equal(result.requestContext, undefined, "no transient copy of recalled bodies");
        return applyPluginPrompt({ ...args.payload }, result, plugin, { scope, resolveResource: item => resolve(item, { channelPrincipal: scope }) });
      },
    } });
    const turn = async text => { query = text; await fixture.turn(text); };
    const body = () => JSON.stringify(fixture.bodies.at(-1).messages);
    const records = () => fixture.store.data.messages.audit.filter(row => row.contextUpdates?.some(item => item.kind === "plugin_material"));
    await turn("咖啡"); assert.match(body(), /ORIGINAL_ESPRESSO/);
    const initial = fixture.bodies.at(-1).messages;
    await turn("咖啡"); await turn("咖啡");
    assert.deepEqual(fixture.bodies[1].messages.slice(0, initial.length), initial);
    assert.deepEqual(fixture.bodies[2].messages.slice(0, fixture.bodies[1].messages.length), fixture.bodies[1].messages);
    assert.equal(records().length, 1);
    await turn("茶叶"); assert.match(body(), /ORIGINAL_TEA/); assert.match(body(), /ORIGINAL_ESPRESSO/); assert.equal(records().length, 2);
    await turn("咖啡"); assert.equal(records().length, 2, "switching topics back does not duplicate an already visible version");
    a = repo.memory(actor, { action: "revise", id: a.id, expectedRevision: 1, requestKey: "a2", changeType: "edit", patch: { content: "咖啡偏好 UPDATED_ESPRESSO" } });
    const previous = fixture.bodies.at(-1).messages;
    await turn("咖啡"); assert.deepEqual(fixture.bodies.at(-1).messages.slice(0, previous.length), previous);
    assert.match(body(), /ORIGINAL_ESPRESSO/); assert.match(body(), /UPDATED_ESPRESSO/);
    repo.memory(actor, { action: "forget", id: a.id, expectedRevision: a.revision, requestKey: "forget", reason: "用户遗忘" });
    await turn("咖啡"); assert.doesNotMatch(body(), /ORIGINAL_ESPRESSO|UPDATED_ESPRESSO/);
    assert.doesNotMatch(JSON.stringify(records()), /ORIGINAL_ESPRESSO|UPDATED_ESPRESSO|ORIGINAL_TEA/, "session stores references rather than duplicate memory bodies");

    const now = Date.now();
    const existing = [
      ["入场路线", "入场路线走东门 ROUTE_FACT", { kind: "fact", tier: "long_term" }],
      ["我的山地运动偏好", "山地运动喜欢越野跑 SPORTS_PREFERENCE", { kind: "preference", category: "profile", subjectRefs: ["123"] }],
      ["展览筹备", "展览筹备还在等展位图 EXHIBIT_MATTER", { kind: "matter", progress: "waiting" }],
      ["有猫饼", "有猫饼是有毛病的谐音 MEME_DEFINITION", { kind: "fact", category: "meme" }],
      ["名单如何去重", "我上次整理报名名单时按 QQ 号去重 OLDER_EXPERIENCE", { kind: "experience" }],
    ];
    for (const [query, content, fields] of existing) {
      repo.memory(actor, { action: "create", requestKey: fields.kind + query, record: { content, status: "active", ...fields } });
    }
    for (const [status, marker, fields] of [
      ["pending", "PENDING_ROUTE", {}], ["archived", "ARCHIVED_ROUTE", {}],
      ["active", "EXPIRED_ROUTE", { expiresAt: now - 1000 }],
    ]) {
      repo.memory(actor, { action: "create", requestKey: marker, record: { content: `入场路线 ${marker}`, status, ...fields } });
    }
    for (const [query, content] of existing) {
      await turn(query); assert(body().includes(content.split(" ").at(-1)), `serialized chat input for ${query}`);
    }
    assert.doesNotMatch(body(), /PENDING_ROUTE|ARCHIVED_ROUTE|EXPIRED_ROUTE/);

    const source = { id: "reminder-source", version: "v1", content: "上次负片扫描要先清理底片。" };
    sources.set(`${sourceScope.chatId}:${source.id}`, source);
    const owner = { ...actor, ...sourceScope };
    const shared = repo.memory(owner, { action: "create", requestKey: "private-experience", record: {
      content: "我学到负片扫描前要清理底片 SCAN_SHARED", kind: "experience", status: "active",
      sources: [{ chatId: sourceScope.chatId, id: source.id, version: source.version, quote: source.content }],
    } });
    repo.memory(owner, { action: "create", requestKey: "private-neighbor", record: {
      content: "我在私聊得知负片扫描清单 SCAN_PRIVATE", kind: "experience", status: "active",
    } });
    await turn("负片扫描前要做什么"); assert(!/SCAN_SHARED|SCAN_PRIVATE/.test(body()), "before sharing, private experiences are absent");
    const destination = repo.memorySpace(actor, { action: "list" }).spaces.find(space => space.ownerId === scope.chatId);
    const desktop = { ...actor, desktop: true, canReadChat: id => id === sourceScope.chatId || id === scope.chatId };
    const grant = repo.memorySpace(desktop, { action: "grant", requestKey: "grant-experience",
      spaceId: shared.spaceId, targetSpaceId: destination.id, recordIds: [shared.id], capabilities: ["read"] });
    await turn("负片扫描前要做什么"); assert(body().includes("SCAN_SHARED"), "a warm catalog sees a new record-specific grant");
    assert(!body().includes("SCAN_PRIVATE"), "another record in the same space was not shared");
    repo.memorySpace(desktop, { action: "revoke", requestKey: "revoke-experience", spaceId: shared.spaceId, id: grant.id, expectedRevision: grant.revision });
    await turn("负片扫描前要做什么"); assert.doesNotMatch(body(), /SCAN_SHARED|SCAN_PRIVATE/);

    // Native group attribution, corrections and lookup use the same repository as Plus.
    const channel = { id:scope.channelId, config:{ownerUsers:["owner"]} };
    const unified = fromHost("./electron/lib/features/channels/channel-unified-memory.cjs").createChannelUnifiedMemory({
      getRepository:()=>({ memory:async (...args)=>repo.memory(...args) }),
      getSource:(s,id)=>sources.get(s.chatId+":"+id), resolveChannel:()=>channel, permitted:()=>true,
    });
    const {groupOperationContext,groupTurnPrincipal,groupMessageSources}=fromHost("./electron/lib/features/channels/channel-turn-sources.cjs");
    function chatContext(chatId, senderId, id, content) {
      const group=chatId===scope.chatId;
      const msg={id,chatId,direction:"in",source:"chat",version:"proof-"+id,content,sender:{id:senderId}};
      sources.set(chatId+":"+id,msg);
      const p={source:"channel",channelId:scope.channelId,chatId,senderId,messageId:id,messageType:group?"group":"private"};
      if(!group)return {channelPrincipal:p,purpose:"chat"};
      const turn=groupTurnPrincipal(p,groupMessageSources(chatId,[{...msg,id:"different",sender:{id:"owner"}},msg]));
      return groupOperationContext(channel,{purpose:"chat",channelPrincipal:turn},id);
    }
    for(const chatId of [scope.chatId,"onebot:private:123"]){
      const first=chatContext(chatId,"123","ask","请记住，活动复盘按自然周汇总。");
      const saved=await unified.execute({action:"remember",content:"活动复盘按自然周汇总",requestKey:"save-"+chatId},first);
      const prior=(await unified.execute({action:"read",id:saved.id},first)).item;
      assert.equal(prior.createdBy,"user:123");assert.equal(prior.sources[0].id,"ask");assert.equal(prior.tier,"long_term");
      const correction=chatContext(chatId,"123","correct","更正，活动复盘按财务周汇总。");
      const revise={action:"revise",changeType:"correction",id:saved.id,expectedRevision:1,patch:{content:"活动复盘按财务周汇总"},requestKey:"correct-"+chatId};
      if(chatId===scope.chatId)await assert.rejects(unified.execute(revise,chatContext(chatId,"other","bad","不是这样的")),{code:"MEMORY_PERMISSION"});
      const updated=await unified.execute(revise,correction);
      assert.equal(updated.revision,2);
      const record=(await unified.execute({action:"read",id:saved.id},correction)).item;
      assert.equal(record.sources[0].id,"correct");
      assert.equal(record.content,revise.patch.content);
      assert.equal((await unified.execute({action:"search",query:"活动复盘"},correction)).items[0].direct,true);
      const auto=await unified.execute({action:"create",requestKey:"uncertain-"+chatId,record:{content:"活动草案"}},correction);
      assert.equal((await unified.execute({action:"read",id:auto.id,mode:"history"},correction)).item.status,"pending");
    }
    await turn("活动复盘");assert(body().includes("财务周"));assert(!body().includes("自然周"));
    const tie=[{id:"a",preview:"活动复盘",revision:1},{id:"z",preview:"活动复盘",revision:1,direct:true},{id:"unrelated",preview:"火星",revision:1,direct:true}];
    const retrieval=require("../plugins/memory/unified-retrieval.cjs");
    const {storage}=require("../plugins/memory/unified-state.cjs").current(ctx);
    const ranked=await retrieval.search({...ctx,api:{memory:async input=>({item:{...tie.find(v=>v.id===input.id),content:"活动复盘",status:"active",kind:"fact"}})}},storage,scope,"活动复盘",3,{catalog:tie});
    assert.deepEqual(ranked.records.map(r=>r.id),["z","a"]);

    const experience=repo.memory(actor,{action:"create",requestKey:"public-example",
      record:{content:"青石复盘当时使用 SQLite 去重，含空值的记录单列。",kind:"experience",status:"active"}});
    require("../plugins/memory/unified-state.cjs").save(storage,scope,{settingsOverride:{enabled:true}});
    Object.assign(ctx.api,{
      getCapabilities:async()=>({features:{agentReadPlans:true}}),
      memorySpace:async({chatId,...input})=>repo.memorySpace({...actor,chatId},input),
      generate:async({prompt})=>{
        const data=JSON.parse(prompt);
        return {text:JSON.stringify({
          research_select:{items:[data.records?.find(row=>row.text.includes("SQLite"))?.n],terms:["SQLite","空值"],angle:"conditions"},
          research_privacy:{public:true}, research_assess:{decision:"accept",finding:"空值的比较规则会影响唯一性判断。",refs:[1]},
          research_align:{grounded:true,useful:true,conflict:false}
        }[data.dimension])};
      },
      runAgent:async request=>{
        assert(!JSON.stringify(request).includes("青石复盘"));
        return {status:"completed",confirmedEvidence:[0],data:{evidence:[{url:"https://docs.example/sqlite",quote:"空值的比较规则会影响唯一性判断。"}]}};
      }
    });
    const background=await require("../plugins/memory/public-research.cjs").run(ctx,storage,scope,true);
    assert.equal(background?.status,"accepted",JSON.stringify(background));
    const recalled=()=>plus.recall({...ctx,input:{chatId:scope.chatId,query:"SQLite"}});
    const hit=await recalled();
    assert(hit.publicReferences?.length && hit.items.some(row=>row.id===experience.id));
    assert(!JSON.stringify(hit.items).includes("docs.example"));
    hasPublicNote=true;
    await turn("SQLite");
    assert(body().includes("docs.example/sqlite"));
    assert(!JSON.stringify(records()).includes("docs.example/sqlite"),"public context is request-only");
    hasPublicNote=false;
    repo.memory(actor,{action:"revise",requestKey:"public-correction",id:experience.id,expectedRevision:1,changeType:"correction",patch:{content:"复盘数据未用 SQLite。"}});
    await turn("SQLite");
    assert(!body().includes("docs.example/sqlite"));
    assert.equal((await recalled()).publicReferences,undefined);
    assert.equal(repo.memory(actor,{action:"read",id:experience.id}).item.revision,2,"research never revises the internal record");
    console.log("Memory Plus context: actual recall and serialized model requests preserve prefixes, deduplicate across turns/topic changes, append revisions and remove forgotten references passed (controlled provider responses).");
  } finally { console.info = info; close(); db.close(); assert.equal(path.dirname(root), os.tmpdir()); assert(path.basename(root).startsWith("openbot-plus-context-")); fs.rmSync(root, { recursive: true, force: true }); }
})().catch(error => { console.error(error); process.exitCode = 1; });
