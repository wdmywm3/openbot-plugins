"use strict";
const assert = require("node:assert/strict");

const name = "deduplicate-feedback-by-version";
const messages = [
  "帮我按版本汇总两份客户反馈，别把同一条重复算。",
  "汇总了各版本的反馈数量。",
  "这个数不对，一个工单在两个渠道转发过。先按工单号和版本去重，同一工单跨版本出现要分开算。没编号的放到待核对，别直接扔。",
  "按版本和工单号合并了重复反馈，缺号的另列了。已将原始条数与去重后、删重、待查三项合计核对一致。",
  "这次核对过了，数字和待查明细都对。",
  "另外请汇总本周测试群和工单平台的各版本问题数。",
  "已按版本和工单号去重，跨版本分别计数，无编号的单列，三项合计和原始记录一致。",
  "和我的结果一致，分类和合计都核对过了。",
];
function record(i, owner = "u") {
  const outgoing = [2,4,7].includes(i);
  return { id: "skill-source-" + i, source: "chat", direction: outgoing ? "out" : "in", sender: { id: outgoing ? "bot" : owner },
    ...(outgoing ? { networkStatus: "sent" } : {}), content: messages[i-1], createdAt: Date.now() };
}
const otherName = "reconcile-registrations";
const groupTexts = ["请检查两份报名表里重复报名的人数。","先按场次和报名编号合并，跨场次分别计数，缺编号的单列。我核对了分类总数和原始行数。",
  "我核对过了，合并和缺编号的数量都对。","再把这次两地的报名分场核对一下。",
  "按场次和报名编号去重，缺号另列。合并后、重复和缺号记录合计等于原始行数。","核对过了，这次场次和总数都正确。"];
function groupAnswer(data) {
  const records = data.records || data.evidence;
  const n = i => records.find(r => r.text === groupTexts[i])?.n;
  if (data.dimension === "skill_discover") {
    assert.equal(records.find(r => r.n === n(0)).speaker,records.find(r => r.n === n(2)).speaker);
    assert.notEqual(records.find(r => r.n === n(0)).speaker,records.find(r => r.n === n(3)).speaker);
    assert(!/group-speaker|skill-source-|onebot:|拿铁/.test(JSON.stringify(data)));
    return { action:"create",name:otherName,lesson:"将重复报名和缺号分开核对。",refs:groupTexts.map((_,i)=>n(i)),
      cases:[{goal:n(0),result:n(2)},{goal:n(3),result:n(5)}] };
  }
  if (data.dimension === "skill_author") return { title:"核对多场报名",trigger:"跨场次合并报名表时统计重复和缺号",exclude:"每次提交都要计入时",
    steps:[{text:"缺号记录单列，等待核实。",refs:[n(1),n(4)]},{text:"按场次和报名编号去重，跨场次分别计数。",refs:[n(1),n(4)]}],
    check:{text:"核对保留、重复和缺号记录的合计与原始行数。",refs:[n(1),n(4)]} };
  return {sameTaskType:true,transferable:true,grounded:true,useful:true,scoped:true,positive:"两场活动中同一编号分别统计。",negative:"核对每次提交的日期。",reason:"两次分场核对均通过。"};
}
function generate(data) {
  if ((data.records || data.evidence)?.some(row=>row.text===groupTexts[0])) return groupAnswer(data);
  const n = i => (data.records || data.evidence).find(r => r.text === messages[i-1])?.n;
  if (data.dimension === "skill_discover") {
    if (!n(1)) return { action: "skip", reason: "simple" };
    return { action: "create", name, lesson: "跨渠道转发需要按工单和版本一起去重，再核对总量。",
      cases: [{ goal:n(1), result:n(5) }, ...(n(8) ? [{ goal:n(6), result:n(8) }] : [])],
      refs: messages.map((_,i) => n(i+1)).filter(Boolean) };
  }
  if (data.dimension === "skill_author") {
    assert(n(3), "author needs the correction");
    return { title: "按版本去重统计反馈", trigger: "将多个渠道的反馈按版本汇总为工单数", exclude: "统计每个渠道的接收次数时保留转发。",
      steps: [{ text: "先合并来源，缺少工单号的逐条列入待核对。", refs: [n(3), n(4)] },
        { text: "同一版本内按工单号去重，跨版本分别计数。", refs: [n(3),n(7)] }],
      check: { text: "核对工单数、删重和待核对条数之和是否等于原始条数。", refs: [n(4),n(7),n(8)] } };
  }
  assert.equal(data.dimension, "skill_review");
  assert(!data.lesson);
  return { transferable:true, sameTaskType:true, grounded:true, useful:true, scoped:true, positive:"工单在新版出现两次、旧版一次时各计一单。", negative:"按渠道统计转发次数。", reason:"两次独立汇总都得到核对确认。" };
}
async function exercise({ call, storage, scope, runtime, channel, principal, payload, runDream, root }) {
  const { chatId } = scope;
  for (let i=1;i<=8;i++) await storage.sourceRepository.recordAsync(scope,record(i));
  await runDream();
  const read = () => call("list",{chatId,includeChats:false});
  const page = await read();
  assert.equal(page.skills?.[0]?.name,name,JSON.stringify(page.skillLog));
  assert.equal(page.researchLog?.items[0]?.status,"accepted",JSON.stringify(page.researchLog));
  assert.equal(page.researchLog.items[0].skills,1,JSON.stringify(page.researchLog.items));
  assert.equal(page.skills[0].version,2);
  const context = { channelPrincipal:principal, requestId:"skill-test", purpose:"chat" };
  const path = require("node:path"), fs = require("node:fs");
  const sdk = require("node:module").createRequire(path.join(process.env.OPENBOT_HOST_ROOT || path.resolve(__dirname,"../../../openbot"),"package.json"));
  const store = { data:{ channels:[channel], sessions:[{id:"session",channelId:channel.id,channelChatId:chatId}] } };
  const assembler = sdk("./electron/lib/llm/prompt-assembler.cjs").createPromptAssembler({
    fs, path, getStore:()=>store, ensureStoreArray:key=>store.data[key]||[], safeError:String,
    normalizeList:value=>Array.isArray(value)?value:[], getAgentForSession:()=>({}),
    buildBuiltinToolSchemas:sdk("./electron/lib/tools/tool-schemas.cjs").builtinToolSchemas,
    getEnabledBuiltinToolNames:()=>()=>new Set(),
    getCommands:()=>({_channelPluginSkills:runtime.pluginSkills,_prepareChannelPluginSkills:runtime.preparePluginSkills}),
  });
  const catalog = await assembler.prepareContextUpdates("session",[],"按版本统计工单",{},context);
  assert(catalog.includes(name) && !catalog.includes("跨版本分别计数"),"the first catalog carries only the description");
  await runtime.runPluginModelHook(channel,chatId,"beforeModel",{...payload, requestId:context.requestId},principal);
  const entry = runtime.pluginSkills(context).find(item => item.learnedName === name);
  assert(entry, "a Dream skill must reach useSkill in the next owner request");
  assert(!entry.content);
  assert(!runtime.pluginSkills({...context,requestId:"another-turn"}).some(item=>item.learnedName));
  assert(!runtime.pluginSkills({...context,channelPrincipal:{...principal,senderId:"other"}}).some(item=>item.learnedName));
  await assert.rejects(runtime.readPluginSkillForModel(entry.id,{resource:"other.txt"},context));
  const missing = await runtime.readPluginSkillForModel(entry.id,{section:"不存在"},context);
  assert(!missing.success);
  assert.equal((await read()).skills[0].uses,0);
  const loaded = await runtime.readPluginSkillForModel(entry.id,{section:"做法"},context);
  assert(loaded.success && loaded.skillContext.includes("跨版本分别计数"));
  const boundary = loaded.skillContext.indexOf("</system-reminder>");
  assert(boundary > 0 && loaded.skillContext.indexOf("docs.example/distinct") > boundary, "public citation stays outside the approved method");
  assert(loaded.skillContext.slice(boundary).includes("external_content"));
  const old = await call("manage",{chatId,action:"skillRead",name,version:1});
  assert(!old.content.includes("唯一标识"));
  const original = await call("manage",{chatId,action:"skillRead",name,version:2});
  assert(original.content.includes("唯一标识") && !original.content.includes("docs.example"));
  assert(loaded.skillContext.slice(0,boundary).includes("唯一标识"));
  await runtime.readPluginSkillForModel(entry.id,{},context);
  assert.equal((await read()).skills[0].uses,1);
  const receive = { channelId:channel.id, chatId:"onebot:group:receiver" };
  await call("manage",{...receive,action:"settings",settings:{enabled:false}});
  const groupContext = { purpose:"chat",requestId:"receiver-test",channelPrincipal:{source:"channel",...receive,messageType:"group",senderId:"",
    groupMessageSources:[{messageId:"question",senderId:"member"}]} };
  async function receiveSkill(target,query) {
    await runtime.preparePluginSkills(groupContext,query);
    const entry = runtime.pluginSkills(groupContext).find(row=>row.learnedName===target);
    assert(entry, "the authorized group should see "+target);
    const { groupOperationContext }=sdk("./electron/lib/features/channels/channel-turn-sources.cjs");
    const result = await runtime.readPluginSkillForModel(entry.id,{},groupOperationContext(channel,groupContext));
    assert(result.success);
    const selected = await runtime.readPluginSkillForModel(entry.id,{},groupOperationContext(channel,groupContext,"question"));
    assert.equal(result.skillContext,selected.skillContext);
    assert(!/skill-source-|onebot:|group-speaker|sourceChatId|docs.example|receipt|origin|拿铁/.test(JSON.stringify([entry,result])));
    return { entry,result };
  }
  const first = await receiveSkill(name,"汇总工单");
  assert(first.result.skillContext.includes("跨版本分别计数"));
  assert(first.result.skillContext.includes("唯一标识"));
  const receiver = () => call("list",{chatId:receive.chatId,includeChats:false});
  const local = await receiver();
  assert(!local.settings.enabled);
  assert.deepEqual(local.skillLog.items.map(r=>r.action),["use"]);
  assert(!JSON.stringify(local.skillLog).includes("skill-source-"));
  assert.equal((await read()).skills[0].uses,2);
  const view = await runtime.openPluginView(channel.id, "memory", "library");
  assert(view.actions.includes("@skills.export"));
  const save = (extra = {}) => runtime.callPluginViewAction(view.token, "@skills.export",
    { chatId: receive.chatId, name, revision: 2, ...extra });
  await assert.rejects(save({ name: "../escape" }));
  await assert.rejects(save({ chatId: "onebot:private:stranger" }));
  await assert.rejects(save({ revision: 1 }), /版本/);
  const saved = await save({ content: "untrusted", directory: "untrusted" });
  assert.deepEqual(saved, { canceled: false, folder: name });
  const folder = path.join(root,name), file = path.join(folder,"SKILL.md");
  assert.deepEqual(fs.readdirSync(folder), ["SKILL.md"]);
  const text = fs.readFileSync(file,"utf8");
  const { meta, body } = sdk("./electron/lib/features/frontmatter.cjs").splitFrontmatter(text);
  assert.deepEqual(meta,{name,description:entry.description});
  assert.equal(body.trim(),original.content.trim());
  assert.doesNotMatch(text,/skill-source-|onebot:|docs\.example|receipt|拿铁|untrusted/);
  const storeCopy = { root:path.join(root,"roundtrip"),data:{skills:[]},save(){} };
  const installer = sdk("./electron/lib/features/skill-storage-service.cjs").createSkillStorageService({
    fs,path,electronDir:path.join(root,"test-app","electron"),getStore:()=>storeCopy,
    ensureStoreArray:key=>storeCopy.data[key],ensureDir:dir=>fs.mkdirSync(dir,{recursive:true}) });
  const installed = await installer.installSkillFolder(folder);
  assert.equal(installed.name,name);
  assert.equal(installed.content,text);
  await assert.rejects(save(), /同名/);
  assert.equal(fs.readFileSync(file,"utf8"), text);
  await storage.sourceRepository.recordAsync(scope,{...record(3),deleted:true});
  await assert.rejects(save({chatId}), /失效/);
  await assert.rejects(save(), /失效/);
  assert.equal(fs.readFileSync(file,"utf8"), text);
  await runtime.closePluginView(view.token);
  await assert.rejects(runtime.readPluginSkillForModel(entry.id,{},context));
  const after=await read();
  assert.equal(after.skills[0].uses,2);
  assert.equal(after.skills[0].status,"revoked");
  assert.equal(after.skillLog.items[0].action,"revoke");
  await assert.rejects(runtime.readPluginSkillForModel(first.entry.id,{},groupContext));
  groupContext.requestId = "second-group-test";
  const origin = {channelId:channel.id,chatId:"onebot:group:origin"};
  await call("manage",{chatId:origin.chatId,action:"settings",settings:{enabled:true,schedule:"daily",dailyTime:"03:00",idleMinutes:0}});
  for (const [i,content] of groupTexts.entries()) {
    const out=i%3===1;
    await storage.sourceRepository.recordAsync(origin,{id:"origin-entry-"+i,source:"chat",direction:out?"out":"in",content,createdAt:Date.now(),
      sender:{id:out?"bot":"group-speaker-"+Math.floor(i/3)},...(out?{networkStatus:"sent"}:{})});
  }
  await runDream(origin.chatId);
  const originView = await call("list",{chatId:origin.chatId,includeChats:false});
  assert(originView.skills?.some(row=>row.name===otherName),JSON.stringify(originView.skillLog));
  const second = await receiveSkill(otherName,"合并报名表");
  assert(second.result.skillContext.includes("按场次和报名编号去重"));
  assert(!(await receiver()).skillLog.items.some(row=>row.action==="create"));
  assert(!(await read()).skillLog.items.some(row=>row.name===otherName));
  console.log("Skills shared between authorized chats, local evidence, separate activity and revocation passed");
}
module.exports = { name, messages, record, generate, exercise };
