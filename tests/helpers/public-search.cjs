"use strict";
// The real plugin tools, host task runner and tool executor cooperate here.
// Only the model's decisions and remote MCP responses are controlled.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const root = path.resolve(process.env.OPENBOT_HOST_ROOT || path.join(__dirname,"../../../openbot"));
const host = name => require(path.join(root, "electron/lib", name));
const searchRoot = path.join(__dirname, "../../plugins/search");
const manifest = require(path.join(searchRoot, "plugin.json"));
const { search } = require("../../plugins/memory/research-evidence.cjs");
module.exports = async () => {
  const sandbox = vm.createContext({ module: { exports: {} } });
  vm.runInContext(fs.readFileSync(path.join(searchRoot,"index.js"),"utf8"), sandbox);
  const provider = sandbox.module.exports, settings = manifest.extensions["com.openbot"];
  const plugin = { id:manifest.name, name:settings.displayName, enabled:true, tools:settings.tools, config:{ webProvider:"anysearch" } };
  const channel = { id:"scope", enabled:true, config:{ modelId:"primary" } };
  const scope = {channelId:channel.id,chatId:"onebot:group:g"};
  const state = new Map(), sent = [];
  const urls = ["https://spec.example/test","https://guide.other.org/page","https://paper.another.net/report"];
  const bodies = ["空值不能充当稳定的唯一标识。","空值比较行为取决于版本。","不同版本间应区分空值判断。"];
  const api = { getSecret:async()=>"",request:async(_endpoint,{body})=>{
    if(body.method==="initialize")return {ok:true,status:200,body:{id:body.id,result:{protocolVersion:"2025-03-26"}}};
    if(!body.id)return {ok:true,status:202,body:""};
    const {name,arguments:args}=body.params;
    sent.push([name,JSON.parse(JSON.stringify(args))]);
    const text=name==="search"?JSON.stringify(urls.map(url=>({url}))):bodies[urls.indexOf(args.url)];
    assert(text);
    return {ok:true,status:200,body:JSON.stringify({id:body.id,result:{content:[{type:"text",text}]}})};
  }};
  const bridge = host("plugins/plugin-agent-bridge.cjs").createPluginAgentBridge({
    resolveChannel:()=>channel,botPluginsFor:()=>[plugin],store:{save(){}},inlineWaitMs:0,
    getPluginState:(_c,_p,_s,chat,key)=>state.get(chat+key),
    setPluginState:(_c,_p,_s,chat,key,value)=>state.set(chat+key,structuredClone(value)),
    run:(_plugin,_channel,_actor,tool,input)=>provider[tool.export]({config:plugin.config,input,api})
  });
  const skill={id:"system:deep-research",source:"system",name:"deep-research",enabled:true,
    content:fs.readFileSync(path.join(root,"resources/agent/bundled_skills/deep-research/SKILL.md"),"utf8")};
  const store={data:{skills:[skill],settings:{},channels:[channel]}};
  const normalizeList=v=>Array.isArray(v)?v:[];
  const role={id:"test",systemPrompt:"内部上下文"};
  const commands={_channelPluginToolSchemas:bridge.definitions,_channelNativePluginTool:bridge.native};
  const executor=host("tools/openbot-tool-executor.cjs").createOpenBotToolExecutor({
    fs,path,getStore:()=>store,getCommands:()=>commands,normalizeList,safeError:String,wrapExternalContent:s=>s,
    ensureStoreArray:key=>store.data[key]||[],getAgentForSession:()=>role,
    ...host("tools/builtin-tools.cjs").createBuiltinToolHelpers({normalizeList,parseJsonLoose:JSON.parse})
  });
  let phase=0;
  const run=host("features/channels/channel-plugin-agent-service.cjs").createPluginAgentService({
    getStore:()=>store,channelAgentProfileByRef:()=>role,chatOverrideFor:()=>({}),
    getModelForSession:()=>({id:"primary"}),getExactModelById:()=>({id:"primary"}),
    llmToolSchemas:async(_agent,context)=>[...bridge.definitions(context),{function:{name:"useSkill"}}],
    streamLlm:async(_model,messages,_signal,_out,_usage,context)=>{
      const deep=phase++===1;
      assert.equal(messages[0].content.includes(skill.content),deep);
      assert(!JSON.stringify(messages).includes(role.systemPrompt));
      const [lookup,read]=context.agentToolSchemas;
      const queries=lookup.function.parameters.properties.query.enum;
      const invoke=(schema,input)=>executor.executeLlmToolWithTimeout(schema.function.name,JSON.stringify(input),context);
      for(const query of queries)assert.equal((await invoke(lookup,{query})).status,"completed");
      const evidence=[];
      for(const i of deep?[1,2]:[0]){
        const result=await invoke(read,{url:urls[i]});
        assert.equal(result.status,"completed",result.error);
        evidence.push({url:urls[i],quote:result.result.content[0].text});
      }
      evidence.push({url:urls[0],quote:"这句模拟结论没有出现在网页正文中。"});
      context.taskResultSubmit({outcome:"completed",summary:"已完成公开查证",data:{evidence}});
    }
  });
  const signal=new AbortController().signal;
  const ctx={signal,api:{runAgent:request=>run({channel,plugin:{id:"memory"},request,signal,assertActive(){},
    executionPrincipal:{source:"channel",...scope,senderId:"plugin:memory",messageType:"group",role:"member"}})}};
  try {
    const spec={subject:"SQLite 空值",topic:"SQLite 空值 适用条件 限制"};
    const initial=await search(ctx,scope,spec);
    assert.deepEqual(initial,[{url:urls[0],quote:bodies[0]}]);
    assert.equal(phase,1);
    const more=await search(ctx,scope,spec,{gap:"versions",question:"版本变化会影响空值判断吗？",sources:initial});
    assert.deepEqual(more,[1,2].map(i=>({url:urls[i],quote:bodies[i]})));
    assert.deepEqual(sent.filter(([method])=>method==="search").map(([,args])=>args.query),[spec.topic,"SQLite 空值 发布说明 变更","SQLite 空值 兼容性 迁移文档"]);
    assert.deepEqual(sent.filter(([method])=>method==="extract").map(([,args])=>args.url),urls);
  } finally { await bridge.pauseForDataSnapshot(); }
};
