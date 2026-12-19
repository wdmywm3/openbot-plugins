"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const host = path.resolve(process.env.OPENBOT_HOST_ROOT || path.join(__dirname,"../../openbot"));
const sdk = name => require(path.join(host,"electron/lib",name));
const { createConversationSourceRepository } = sdk("context/conversation-source-repository.cjs");
const { createPluginSources } = sdk("plugins/plugin-sources.cjs");
const { open, close } = require("../plugins/memory/storage.cjs");
const { save, get } = require("../plugins/memory/unified-state.cjs");
const { run, material, select, compile } = require("../plugins/memory/skill-learning.cjs");
const { openSkills, catalog, load } = require("../plugins/memory/skill-store.cjs");
const { createUnifiedMemoryRepository } = sdk("context/unified-memory-repository.cjs");
const { toolEvidence } = sdk("context/conversation-materials.cjs");
const { put } = require("../plugins/memory/unified-state.cjs");
const root = fs.mkdtempSync(path.join(os.tmpdir(),"openbot-group-knowledge-"));
const db = new DatabaseSync(":memory:");
db.exec("CREATE TABLE channel_events(channel_id TEXT,chat_id TEXT,event_id TEXT,event_encoding TEXT,event_json BLOB,PRIMARY KEY(channel_id,chat_id,event_id))");
const sources = createConversationSourceRepository(db);
const mem = createUnifiedMemoryRepository(db,{source:(scope,id)=>sources.get(scope,id)});
const stream = createPluginSources({repository:sources,excludedFromMemory:mem.sourceExcluded});
const scope = {channelId:"bot",chatId:"onebot:group:original:thread:design"};
const other = {...scope,chatId:"onebot:group:destination"};
const actor = {...scope,id:"plugin:memory",permissions:["read","write","manage","forget"].map(x=>"memory:"+x)};
const storage = open(root), name = "check-export-color";
const rules = [
  {when:"印刷交付",then:"核对印厂的色彩配置"},
  {when:"屏幕交付",then:"核对目标设备的色域"},
];
function add(i, content) {
  const id = "original-" + i;
  sources.record(scope,{id,source:"chat",direction:"in",sender:{id:"speaker-"+i,name:"发言者"+i},content,createdAt:Date.now()});
  const raw = sources.get(scope,id);
  return {chatId:scope.chatId,id,version:raw.version};
}
const background = "这是交付时的背景。".repeat(80);
const refs = rules.map(({when,then},i)=>add(i,"请记住，"+background+when+"时，应该"+then+"。"+background));
let nextMemory=0;
function remember(i, content, extra={}) {
  return mem.memory({...actor,id:"user:speaker-"+i},{action:"create",requestKey:"remember-"+ ++nextMemory,
    record:{kind:"fact",tier:"long_term",status:"active",sources:[refs[i]],content,...extra}});
}
let account = "same-bot", registered = 0, generate = 0, home, rejected = false, mutate;
const ctx = {signal:new AbortController().signal,hook:{query:"核对交付"},api:{
  getCapabilities:async()=>({features:{learnedSkills:true},conversationBinding:{account,groupChatId:scope.chatId,privateOwner:false}}),
  sources:async input=>{assert.equal(input.chatId,scope.chatId);return stream(scope,input);},
  memorySpace:async input=>{
    assert.equal(input.chatId,scope.chatId);
    const list = mem.memorySpace(actor,input);
    home=list.spaces.find(s=>s.kind==="chat" && s.ownerId===scope.chatId)?.id;
    return {spaces:[{kind:"chat",id:"shared",ownerId:other.chatId},...list.spaces]};
  },
  memory:async input=>{
    assert.equal(input.chatId,scope.chatId);
    if(input.action==="changes")assert.equal(input.spaceId,home);
    if(input.action==="read")assert.notEqual(input.id,"foreign");
    const value = mem.memory(actor,input);
    if(input.action==="changes")value.items.push({spaceId:"shared",id:"foreign",revision:1});
    return value;
  },
  registerLearnedSkill:async input=>{
    registered++;
    assert.deepEqual(input.sources,refs.map(({id,version})=>({id,version})));
    assert(!/speaker-|发言者|original-|记忆摘要/.test(input.content));
    return {receipt:"1".repeat(64)};
  },
  generate:async ({prompt})=>{
    generate++;
    const data=JSON.parse(prompt);
    assert(!/speaker-|发言者|original-|onebot:|不应被读到/.test(prompt));
    const records=data.records || data.evidence;
    const plan=rules.map(rule=>({...rule,source:records.find(r=>r.teaching && r.text.includes(rule.when))?.n})).filter(r=>r.source);
    if(data.dimension==="skill_discover"){
      assert(data.memories?.some(m=>m.direct && m.text.includes("记忆摘要") && m.partial && m.text.includes("结尾纠正")));
      assert(plan.length,"directions in the middle of a long teaching statement should be available");
      assert.equal(records.filter(r=>r.teaching).length,plan.length);
      assert.equal(new Set(records.filter(r=>r.teaching).map(r=>r.speaker)).size,plan.length);
      return {text:{action:"create",name,lesson:"依照媒介选择色彩核对项。",rules:plan,refs:plan.map(r=>r.source)}};
    }
    if(data.dimension==="skill_author"){
      assert(!data.memories,"write from selected original evidence only");
      return {text:{title:"按交付媒介检查颜色",trigger:"核对文件导出色彩",exclude:"仅修订文字",
      steps:plan.map(r=>({text:r.when+"时，"+r.then,refs:[r.source]})),
      check:{text:"确认目标媒介和色彩配置一致。",refs:plan.map(r=>r.source)}}};
    }
    assert.equal(data.dimension,"skill_review");
    assert.equal(data.skill.name,name);
    mutate?.();
    return {text:{transferable:!rejected,sameTaskType:true,grounded:true,useful:true,scoped:true,positive:"海报送印先核实印厂配置",
      negative:"只修改标题",reason:"不同媒介需要不同的色彩判断。"}};
  }
}};

async function checkSkillPages() {
  const chat = { ...scope, chatId: "onebot:group:backfill" };
  save(storage, chat, { settingsOverride: { enabled: true } });
  const push = (id, speaker, content) => {
    sources.record(chat, { id, source:"chat", sender:{id:speaker}, content, createdAt:Date.now(),
      ...(speaker==="bot" ? {direction:"out",networkStatus:"sent"} : {direction:"in"}) });
    const row = sources.get(chat,id);
    return { id, version:row.version, seq:row.seq };
  };
  for (let i=0;i<48;i++) push("sent-"+i,"bot","收到");
  const goal = push("ask","a","帮我核对导出步骤");
  push("reply","bot","已确认格式");
  const bystander = push("other","b","聊点别的");
  let changes = 0, requests = 0, expected = "核对完了，步骤正确";
  const scanned = [];
  const records = [goal,bystander].map(({id,version})=>({id,version,chatId:chat.chatId}));
  const local = { ...ctx,api:{
    getCapabilities:async()=>({features:{learnedSkills:true},conversationBinding:{account:"backfill",groupChatId:chat.chatId}}),
    registerLearnedSkill:async()=>assert.fail("no skill should be published"),
    sources:async input=>{
      const value=stream(chat,input);
      if (input.action==="changes") scanned.push(value.items.length);
      return value;
    },
    memorySpace:async()=>({spaces:[{kind:"chat",ownerId:chat.chatId,id:"local"}]}),
    memory:async input=>input.action==="changes" ? {items:changes++?[]:[{id:"note",spaceId:"local",revision:1}],upper:1}
      : {item:{id:"note",spaceId:"local",revision:1,kind:"fact",content:"导出步骤",status:"active",currentAvailable:true,sources:records}},
    generate:async ({prompt})=>{
      requests++;
      const {dimension,records}=JSON.parse(prompt);
      assert.equal(dimension,"skill_discover");
      assert.deepEqual(records.filter(r=>r.fresh).map(r=>r.text),[expected]);
      return {text:{action:"skip",reason:"simple"}};
    },
  }};
  const key="plus:skills:"+(await openSkills(local,storage,chat)).space;
  // Simulate a saved tail from a previous release with references ahead of the cursor.
  put(storage,key,{after:0,tail:[goal,bystander]});
  assert.equal((await run(local,storage,chat)).pending,false);
  assert.deepEqual(scanned,[24,24,3]);
  const page=get(storage,key);
  assert.equal(page.tail.length,12);
  assert(page.tail.every(r=>r.seq<=page.after));
  assert.equal(page.after,sources.head(chat).upper);
  assert.equal(requests,0,"a bystander did not confirm the original request");
  push("correction","a","结果不对");
  await run(local,storage,chat);
  assert.equal(requests,0,"a correction does not confirm a successful task");
  push("result","a",expected);
  await run(local,storage,chat);
  assert.equal(requests,1);
  assert.equal(await run(local,storage,chat),undefined);
  assert.equal(requests,1);
  const complete = async (requestId, senderId) => {
    const proof = toolEvidence({requestId,channelPrincipal:{source:"channel",...chat,messageType:"group",senderId:"",
      groupMessageSources:[{messageId:goal.id,senderId}]}}, "compare", {requestMessageId:goal.id}, {ok:true});
    sources.record(chat,proof.material);
    await run(local,storage,chat);
  };
  expected = "compare";
  await complete("wrong-speaker","b");
  assert.equal(requests,1,"a receipt must match both the request and its sender");
  await complete("matching-speaker","a");
  assert.equal(requests,2,"a new matching result can supply evidence on its own page");
  push("sent-again","bot","已送达");
  await run(local,storage,chat);
  assert.equal(requests,2,"an earlier tool result cannot retrigger learning");
}

async function checkOldCaseTriggers() {
  const chat = { ...scope, chatId:"onebot:group:old-case" };
  save(storage,chat,{settingsOverride:{enabled:true}});
  const reads = [], calls = [];
  const local = {signal:ctx.signal,api:{
    getCapabilities:async()=>({features:{learnedSkills:true},conversationBinding:{account:"cases",groupChatId:chat.chatId}}),
    registerLearnedSkill:async()=>assert.fail("unexpected publish"),
    sources:async input=>{
      if(input.action==="read")reads.push(input.id);
      return stream(chat,input);
    },
    generate:async ({prompt})=>{
      const {records}=JSON.parse(prompt);
      calls.push(records.map(r=>r.text));
      return {text:{action:"skip",reason:"simple"}};
    },
  }};
  const push=(id,who,content)=>{
    sources.record(chat,{id,source:"chat",sender:{id:who},content,createdAt:Date.now(),
      ...(who==="bot"?{direction:"out",networkStatus:"sent"}:{direction:"in"})});
    const {version,seq}=sources.get(chat,id);
    return {id,version,seq};
  };
  const goal="按版本统计工单", reply="已按版本去重";
  const refs=[push("goal","a",goal),push("sent","bot",reply),push("confirmed","a","数量正确")];
  const {signals}=require("../plugins/memory/skill-memory.cjs");
  const key="plus:skills:"+(await openSkills(local,storage,chat)).space;
  put(storage,key,{after:refs.at(-1).seq,cases:[{name:"count",words:signals(goal),refs}]});
  for(let i=0;i<30;i++)push("chat-"+i,"a",i%2?"今天的天气":"工单还在排队");
  assert.equal((await run(local,storage,chat)).pending,false);
  assert.equal(calls.length,0,"a prior case cannot turn another comment into a confirmation");
  assert(!reads.includes("goal"),"do not fetch old cases to decide whether learning is due");
  assert.equal(get(storage,key).after,sources.head(chat).upper);
  assert.equal(get(storage,key).cases.length,1);
  for(let i=0;i<14;i++)push("unrelated-"+i,"b","风景拍摄");
  await run(local,storage,chat);
  push("ask-photo","b","调整照片曝光");
  push("sent-photo","bot","完成");
  push("check-photo","b","效果很好");
  await run(local,storage,chat);
  assert.equal(calls.length,1);
  assert(!reads.includes("goal") && !calls[0].includes(reply),"an unrelated case stays out of discovery");
  push("ask-count","c","请按版本统计本周工单");
  push("sent-count","bot","按版本分组完成");
  await run(local,storage,chat);
  assert.equal(calls.length,1);
  push("check-count","c","工单数量已确认");
  await run(local,storage,chat);
  assert.equal(calls.length,2);
  assert(calls[1].includes(goal) && calls[1].includes(reply),"the next page can finish a related task");
  push("next-topic","c","今天下雨");
  await run(local,storage,chat);
  assert.equal(calls.length,2,"a completed exchange in the tail cannot trigger another unrelated batch");

  // Old source references can also arrive through memory search, independently of saved cases.
  put(storage,key,{after:sources.head(chat).upper,memoryAfter:1,memoryIndex:[{id:"old",revision:1,words:signals(goal)}]});
  local.api.memorySpace=async()=>({spaces:[{kind:"chat",ownerId:chat.chatId,id:"local"}]});
  local.api.memory=async input=>input.action==="changes" ? {items:[],upper:1} :
    {item:{id:"old",spaceId:"local",revision:1,kind:"experience",content:goal,status:"active",
      sources:refs.map(r=>({...r,chatId:chat.chatId}))}};
  reads.length=0;
  push("new-comment","a","工单不在这里");
  await run(local,storage,chat);
  assert.equal(calls.length,2);
  assert(!reads.includes("sent"),"a recalled memory cannot supply the triggering delivery");
}

async function checkBulkDiscovery(){
  const chat={...scope,chatId:"onebot:group:night"};
  save(storage,chat,{settingsOverride:{enabled:true}});
  const addPages=(start,count)=>{
    for(let i=start;i<start+count;i++) for(let j=0;j<24;j++){
      const bot=j===1 || j===4 || j>=6;
      sources.record(chat,{id:"night-"+i+"-"+j,source:"chat",createdAt:Date.now(),
        sender:{id:bot?"bot":"reader-"+i},content:"第"+i+"批第"+j+"条"+(bot?"已经完成汇总并核对原始明细。":j%3?"已经核对过结果，完全正确。":"请按类别分类汇总并核对数量。"),
        ...(bot?{direction:"out",networkStatus:"sent"}:{direction:"in"})});
    }
  };
  addPages(0,30);
  const seen=[], costs=[], registrations=[], reviews=[];
  let author=0;
  const local={signal:ctx.signal,api:{
    getCapabilities:async()=>({features:{learnedSkills:true},conversationBinding:{account:"night",groupChatId:chat.chatId}}),
    sources:async input=>stream(chat,input),
    registerLearnedSkill:async input=>{registrations.push(input.name);return {receipt:"a".repeat(64)};},
    generate:async ({prompt,systemPrompt})=>{
      const data=JSON.parse(prompt);
      if(data.dimension==="skill_discover"){
        const {estimate}=require("../plugins/memory/skill-batches.cjs");
        costs.push(estimate(prompt)+estimate(systemPrompt));
        assert(prompt.length<=64000 && costs.at(-1)<=20000);
        assert(!prompt.includes("reader-"));
        const fresh=data.records.filter(r=>r.fresh);
        assert.equal(new Set(data.records.map(r=>r.text)).size,data.records.length,"overlapping tails are deduplicated");
        seen.push(...fresh.map(r=>r.text));
        if(costs.length>1)return {text:{action:"skip",reason:"simple"}};
        assert(costs[0]>=16000);
        assert.notEqual(fresh[0].speaker,fresh[24].speaker);
        return {text:{plans:["files","lists"].map((name,i)=>{
          const n=fresh[i*24].n;
          return {name,action:"create",lesson:"先分类再合计",cases:[{goal:n,result:n+2},{goal:n+3,result:n+5}],refs:[n,n+1,n+2,n+3,n+4,n+5]};
        })}};
      }
      if(data.dimension==="skill_author"){
        const n=data.evidence[0].n;
        assert(data.evidence.every(r=>r.text.startsWith("第"+author+"批")));
        return {text:{title:author++?"分类汇总清单":"按格式汇总文件",trigger:"核对分类结果",exclude:"只查看标题",
          steps:[{text:"按类别分组",refs:[n]},{text:"汇总数量",refs:[n+1]}],check:{text:"核对明细",refs:[n+2]}}};
      }
      assert.equal(data.dimension,"skill_review");
      reviews.push(data.skill.name);
      return {text:{transferable:true,sameTaskType:true,grounded:true,useful:true,scoped:true,positive:"分组合计",
        negative:"仅改标题",reason:"两次都核对过结果"}};
    },
  }};
  const store=await openSkills(local,storage,chat), key="plus:skills:"+store.space;
  let result=await run(local,storage,chat);
  assert.deepEqual(result.publications?.map(p=>p.name),["files","lists"]);
  assert.deepEqual(registrations,reviews);
  assert.equal(get(storage,key).cases.length,2);
  assert(result.pending);
  while(result.pending && costs.length<10)result=await run(local,storage,chat);
  assert.equal(result.pending,false);
  assert.equal(get(storage,key).after,sources.head(chat).upper);
  assert.equal(seen.length,720);
  assert.equal(new Set(seen).size,720,"all new records processed exactly once");
  assert(!JSON.stringify(get(storage,key)).includes("原始明细"));
  console.log("Skill discovery: 30 eligible pages, estimated input tokens per request",costs);

  const after=get(storage,key).after;
  addPages(30,4);
  local.api.generate=async()=>({text:{plans:[]}});
  assert.equal((await run(local,storage,chat)).failed,true);
  assert.equal(get(storage,key).after,after,"a malformed response cannot skip a pack");
  local.api.generate=async ({prompt})=>{
    assert.equal(JSON.parse(prompt).records.filter(r=>r.fresh).length,24,"retry one window");
    return {text:{action:"skip"}};
  };
  assert.equal((await run(local,storage,chat)).pending,true);
  assert.equal(get(storage,key).after,sources.get(chat,"night-30-23").seq);
}

function groupEvidenceChecks(){
  const speaker = (seq,speakerId)=>({id:"m"+seq,kind:"群成员",fresh:true,speakerId,seq,text:"已核对正确"});
  const items=new Map([[1,speaker(1,"one")],[2,{kind:"已送达",seq:2}],[3,speaker(3,"two")],
    [4,speaker(4,"two")],[5,{kind:"已送达",seq:5}],[6,speaker(6,"two")]]);
  const plan={action:"create",name,lesson:"检查交付",cases:[{goal:1,result:3},{goal:4,result:6}],refs:[1,3,4,6]};
  assert.equal(select(plan,items,[]).action,"skip");
  items.get(3).speakerId="one";
  assert.equal(select(plan,items,[]).action,"create");
  const windows=new Map([...items.values()].map(r=>[r.id,new Set([r.seq===1?1:2])]));
  assert.equal(select(plan,items,[],windows).action,"skip","distant replies cannot confirm an unrelated request");
  const proof=toolEvidence({requestId:"first",channelPrincipal:{source:"channel",...scope,messageType:"group",senderId:"",
    groupMessageSources:[{messageId:"m1",senderId:"one"}]}},"compare",{requestMessageId:"m1"},{ok:true,private:"原始工具输出"});
  const receipt=material({...proof.material,version:"b".repeat(64)},null);
  assert(receipt.receipt && !receipt.text.includes("原始工具输出"));
  items.set(3,{...receipt,seq:3});
  assert.equal(select(plan,items,[]).action,"create");
  items.get(3).requestMessageId="m2";
  assert.equal(select(plan,items,[]).action,"skip");
  const v={title:"核对导出",trigger:"核对颜色",exclude:"仅改文字",steps:[{text:"确认交付场景",refs:[1]},{text:"核对配置",refs:[4]}],check:{text:"检查配置",refs:[6]}};
  assert(compile(name,v,items));
  for (const title of ["本群专用","转发给群主","联系 @小张","照抄收款编号 123 456 78","沿用内部约定"])
    assert(!compile(name,{...v,title},items));
  items.get(4).speakerName="小冬";
  assert(!compile(name,{...v,title:"用小冬的数据"},items));
}

(async()=>{
  try {
    groupEvidenceChecks();
    await checkSkillPages();
    await checkOldCaseTriggers();
    await checkBulkDiscovery();
    save(storage,scope,{settingsOverride:{enabled:true}});
    for(let i=2;i<20;i++)add(i,"这是一条无关话题。");
    const first=await openSkills(ctx,storage,scope);
    assert(!await openSkills(ctx,storage,other));
    assert(!await openSkills(ctx,storage,{...scope,chatId:"onebot:group:original"}));
    await run(ctx,storage,scope);
    assert.equal(generate,0);
    const key="plus:skills:"+first.space;
    assert(get(storage,key).tail.every(r=>!refs.some(old=>old.id===r.id)));
    remember(0,"记忆摘要，印刷交付的颜色核对。"+background.repeat(6)+"结尾纠正，按印厂提供的配置核对。");
    remember(0,"不应被读到的人物偏好",{kind:"preference",subjectRefs:["speaker-0"]});
    remember(0,"不应被读到的个人习惯",{subjectRefs:["speaker-0"]});
    remember(0,"不应被读到的无来源记录",{sources:[]});
    assert.equal((await run(ctx,storage,scope)).action,"candidate");
    assert.equal(registered,0);
    const secondNote=remember(1,"记忆摘要，屏幕交付的颜色核对",{kind:"experience"});
    assert.equal((await run(ctx,storage,scope)).action,"create",JSON.stringify(first.logs()));
    assert.equal(registered,1);
    assert(!JSON.stringify(get(storage,key)).includes("记忆摘要"));
    assert.equal(await run(ctx,storage,scope),undefined);
    const receiver={...ctx,api:{getCapabilities:async()=>({features:{learnedSkills:true},conversationBinding:{account,groupChatId:other.chatId}})}};
    const peer=await openSkills(receiver,storage,other);
    assert(!peer.localSources(peer.find(name)));
    assert(!get(storage,"plus:skills:"+peer.space));
    assert.equal(peer.logs().items.length,0);
    assert.deepEqual(Object.keys((await catalog(receiver,storage,other))[0]).sort(),["description","name","receipt","revision"]);
    const loaded=await load({...receiver,hook:{action:"read",name,revision:1}},storage,other);
    assert.deepEqual(Object.keys(loaded),["content"]);
    assert(loaded.content.includes("核对目标设备的色域"));
    assert(!JSON.stringify(loaded).includes("记忆摘要"));
    assert.equal((await peer.manage({action:"skillRead",name,version:1})).content,loaded.content);
    account="another-bot";
    assert.deepEqual(await catalog(receiver,storage,other),[]);
    const replay=async()=>{
      const store=await openSkills(ctx,storage,scope);
      put(storage,"plus:skills:"+store.space,{after:sources.head(scope).upper});
      const result=await run(ctx,storage,scope);
      assert.equal(store.list().length,0);
      return result;
    };
    rejected=true;assert.equal((await replay()).action,"reject");rejected=false;
    account="changed-memory";
    mutate=()=>mem.memory({...actor,explicitForget:true},{action:"forget",id:secondNote.id,requestKey:"forget-one",expectedRevision:1,reason:"撤回教学记录"});
    assert.equal((await replay()).action,"skip");
    assert.equal(registered,1);
    account="skip-old";
    save(storage,scope,{scanStart:{cursor:sources.head(scope).upper}});
    const count=generate;
    await run(ctx,storage,scope);
    assert.equal(generate,count);
    console.log("Group knowledge: linked local memories, independent statements, transfer review, source boundaries, author checks and changes during review passed");
  } finally {
    close(); db.close();
    if(path.dirname(root)===os.tmpdir() && path.basename(root).startsWith("openbot-group-knowledge-"))fs.rmSync(root,{recursive:true,force:true});
  }
})().catch(error=>{console.error(error);process.exitCode=1});
