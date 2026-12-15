"use strict";
const api=window.openbotPlugin,$=id=>document.getElementById(id),runsOnly=api.getContext().viewId==='runs';
const states={running:'整理中',completed:'已完成',interrupted:'已中断',paused:'已中断',failed:'失败',rolled_back:'已回滚',rollback_pending:'回滚待处理'};
let chatId=api.getContext().chatId||'',snapshot,nextOffset=null,generation=0,revision=0,savedRevision=0,saveTimer,savePromise,loading=0,failed=false,styleChat=null;
const call=(action,input={})=>api.callAction(action,{...input,chatId});
let chatListPromise;
async function loadChats(){if(chatListPromise)return chatListPromise;chatListPromise=(async()=>{const rows=new Map();let offset=0;do{const result=await call('list',{chatsOnly:true,chatOffset:offset});for(const row of result.chats||[])rows.set(row.chatId,row);offset=result.chatsNextOffset??null;if(chatId&&!rows.has(chatId))rows.set(chatId,{chatId});$('chat').replaceChildren(option('',runsOnly?'选择聊天':'实例默认'),...[...rows.values()].map(row=>option(row.chatId,row.name||row.chatId)));$('chat').value=chatId;}while(offset!==null);})().finally(()=>{chatListPromise=null;});return chatListPromise;}
let maintenanceNextOffset=null,followupsNextOffset=null,pagesExpanded=false;
const maintenanceMore=document.createElement('button'),followupsMore=document.createElement('button');
maintenanceMore.type=followupsMore.type='button';maintenanceMore.textContent=followupsMore.textContent='加载更多';
maintenanceMore.hidden=followupsMore.hidden=true;$('maintenance').append(maintenanceMore);$('followups').append(followupsMore);
function renderFollowups(result,append=false){
 if(!append)$('followup-items').replaceChildren();
 for(const followup of result.followups||[]){const row=document.createElement('p');row.textContent=followup.completed?followup.notified?'复查完成，已提交待通知内容':'复查完成，无需通知':followup.paused?'复查已暂停':'等待复查';if(followup.paused&&!followup.canceled&&!followup.completed&&followup.recordRevision)row.append(button(followup.recoveryRequired?'已核对，恢复复查':'恢复复查',async()=>{await call('manage',{action:'resumeFollowup',id:followup.memoryId,revision:followup.recordRevision,reconciled:!!followup.recoveryRequired});await refresh();}));$('followup-items').append(row);}
 followupsNextOffset=result.followupsNextOffset??null;followupsMore.hidden=followupsNextOffset===null;$('followups').hidden=!$('followup-items').childElementCount&&followupsMore.hidden;
}
const researchStates={start:'开始',accepted:'已补充公开背景',gap:'普通搜索仍有疑问',insufficient:'依据不足',no_evidence:'未核实到原文',irrelevant:'未发现有用补充',conflict:'与原记录冲突，未采用',changed:'原记录或设置已变化',repeated:'24 小时内已查过',chat_limit:'本聊天已达到 24 小时查证上限',instance_limit:'本实例已达到 24 小时查证上限',excluded:'不适合公开查证',private:'跳过非公开问题',not_needed:'无需查证',cancel:'查证已中断',error:'查证失败'};
const gaps={conditions:'适用条件不全',versions:'版本差异待核实',conflict:'不同来源说法不一',timeline:'事件时间待核实'};
let earlierResearch;
function renderResearch(log,append=false){
 const target=$('research-events');
 if(!append)target.replaceChildren();
 for(const event of log?.items||[]){
   const row=document.createElement('div'),title=document.createElement('p');
   const stage={select:'选题',search:'普通搜索',deep:'深入查证'}[event.stage];
   const changes=[event.skills&&event.skills+' 项技能',event.memories&&event.memories+' 条记忆'].filter(Boolean).join('、');
   const result=changes?'已修订 '+changes:event.stage==='edit'&&event.status==='error'?'修订失败':researchStates[event.status];
   title.textContent=[new Date(event.at).toLocaleString(),stage,result,gaps[event.gap],event.expires<=Date.now()?'公开背景已过期':''].filter(Boolean).join(' · ');
   row.append(title);
   for(const value of [event.topic,event.question,event.finding,event.message,event.code].filter(Boolean)){
     const line=document.createElement('div');line.textContent=value;row.append(line);
   }
   if(event.hasSources){
     const refs=document.createElement('details'),label=document.createElement('summary'),view=generation;
     label.textContent='查看来源';refs.append(label);
     let pending=false;
     refs.ontoggle=()=>task(async()=>{
       if(!refs.open||pending||refs.childElementCount>1||view!==generation)return;
       pending=true;
       try{
         const sources=await call('manage',{action:'researchSources',id:event.id});
         if(view!==generation)return;
         for(const source of sources){
           const url=document.createElement('p'),quote=document.createElement('div');
           url.textContent=source.url;quote.textContent=source.quote;refs.append(quote,url);
         }
       }finally{pending=false;}
     });
     row.append(refs);
   }
   target.append(row);
 }
 earlierResearch=log?.next;$('research-more').hidden=!earlierResearch;
 $('research-log').hidden=!target.childElementCount;
}
$('research-more').onclick=()=>task(async()=>{
 const view=generation;
 const page=await call('manage',{action:'researchLog',before:earlierResearch});
 if(view===generation)renderResearch(page,true);
});
const skillStates={active:'可用',idle:'低频',archived:'已归档',paused:'已暂停',revoked:'依据失效'};
const skillActions={candidate:'待验证',create:'学会',revise:'修订',use:'使用',pin:'固定',unpin:'取消固定',restore:'恢复',archive:'归档',idle:'降低推荐',reject:'复核未通过',skip:'跳过',error:'学习失败',cancel:'中断',pause:'暂停',revoke:'停用'};
let earlierSkillEvents;
function renderSkillLog(log,append=false){
 const target=$('skill-events');
 if(!append)target.replaceChildren();
 for(const item of log?.items||[]){
   const line=document.createElement('div'),label=document.createElement('p');
   const name=snapshot.skills?.find(s=>s.name===item.name)?.title||item.name;
   label.textContent=[new Date(item.at).toLocaleString(),skillActions[item.action]||item.action,name,item.version?'第 '+item.version+' 版':''].filter(Boolean).join(' · ');
   line.append(label);
   if(['create','revise'].includes(item.action)&&item.version<snapshot.skills?.find(s=>s.name===item.name)?.version){
     const body=document.createElement('div'),view=generation;
     body.className='skill-body';body.hidden=true;
     const toggle=button('查看旧版',async()=>{
       if(view!==generation)return;
       if(!body.textContent)body.textContent=(await call('manage',{action:'skillRead',name:item.name,version:item.version})).content;
       body.hidden=!body.hidden;toggle.textContent=body.hidden?'查看旧版':'收起旧版';
     });
     line.append(toggle,body);
   }
   if(item.reason&&item.action!=='use'){const why=document.createElement('div');why.textContent=item.reason;line.append(why);}
   if(item.refs?.length){
     const refs=document.createElement('details'),title=document.createElement('summary');title.textContent='查看依据编号';refs.append(title);
     for(const r of item.refs){const text=document.createElement('div');text.textContent=r.id+' · '+r.version.slice(0,12);refs.append(text);}
     line.append(refs);
   }
   target.append(line);
 }
 earlierSkillEvents=log?.next;$('skill-more').hidden=!earlierSkillEvents;
}
$('skill-more').onclick=()=>task(async()=>{
 const view=generation;pagesExpanded=true;
 const page=await call('manage',{action:'skillLog',before:earlierSkillEvents});
 if(view===generation)renderSkillLog(page,true);
});
$('skills-more').onclick=()=>task(async()=>{
 const view=generation;
 const result=await call('manage',{action:'skillPage',offset:snapshot.skillsNext});
 if(view!==generation)return;
 snapshot.skills.push(...result.skills);snapshot.skillsNext=result.skillsNext;
 renderSkills(snapshot);
});
function renderSkills(result){
 const target=$('skill-items');target.replaceChildren();renderSkillLog(result.skillLog);
 $('skills-more').hidden=result.skillsNext==null;
 $('skills').hidden=!result.skills?.length&&!result.skillLog?.items?.length;
 for(const skill of result.skills||[]){
   const row=document.createElement('details'),label=document.createElement('summary'),actions=document.createElement('div'),body=document.createElement('div');
   const view=generation,invoke=(action,extra={})=>call('manage',{action,name:skill.name,version:skill.version,...extra});
   label.textContent=[skill.title,skill.pinned?'已固定':skillStates[skill.status],skill.uses?'共使用 '+skill.uses+' 次':''].filter(Boolean).join(' · ');
   if(skill.status==='revoked'){
     const inactive=document.createElement('p');inactive.textContent=label.textContent;target.append(inactive);continue;
   }
   row.append(label);target.append(row);
   row.ontoggle=()=>{if(row.open&&!body.textContent)task(async()=>{
     const value=await invoke('skillRead');if(view===generation)body.textContent=value.content.replace(/^# [^\n]+\n+/,'').replace(/^## /gm,'');
   });};
   body.className='skill-body';actions.className='maintenance-actions';
   const control=(text,action,extra)=>button(text,async()=>{if(view!==generation)return;await invoke(action,extra);if(view===generation)await refresh();});
   if(skill.status==='archived')actions.append(control('恢复','skillRestore'));
   if(['active','idle'].includes(skill.status)){
     actions.append(control(skill.pinned?'取消固定':'固定','skillPin',{pinned:!skill.pinned}));
     if(api.exportLearnedSkill){
       const save=button('导出技能',async()=>{
         if(view!==generation||save.disabled)return;
         save.disabled=true;
         try{
           const result=await api.exportLearnedSkill({chatId,name:skill.name,revision:skill.version});
           if(!result.canceled)api.notify('已导出 '+result.folder+'/SKILL.md','success');
         }finally{save.disabled=false;}
       });
       actions.append(save);
     }
     if(!skill.pinned)actions.append(control('归档','skillArchive'));
   }
   row.append(body,actions);
 }
}
function renderMaintenance(result,append=false){
 if(!append)$('maintenance-items').replaceChildren();
 for(const proposal of result.maintenance||[]){const row=document.createElement('div'),reason=document.createElement('p'),actions=document.createElement('div');reason.textContent=proposal.reason;actions.className='maintenance-actions';actions.append(button(proposal.target==='long_term'?'长期保留':'归档',async()=>{await call('manage',{action:'applyMaintenance',id:proposal.proposalId});await refresh();}),button('忽略',async()=>{await call('manage',{action:'dismissMaintenance',id:proposal.proposalId});await refresh();}));row.append(reason,actions);$('maintenance-items').append(row);}
 maintenanceNextOffset=result.maintenanceNextOffset??null;maintenanceMore.hidden=maintenanceNextOffset===null;$('maintenance').hidden=!$('maintenance-items').childElementCount&&maintenanceMore.hidden;
}
function moreSection(control,section){control.onclick=()=>task(async()=>{control.disabled=true;const current=generation;pagesExpanded=true;loading++;try{const result=await call('list',{includeChats:false,...(section==='maintenance'?{maintenanceOffset:maintenanceNextOffset}:{followupOffset:followupsNextOffset})});if(current!==generation)return;if(section==='maintenance')renderMaintenance(result,true);else renderFollowups(result,true);}finally{control.disabled=false;}});}
moreSection(maintenanceMore,'maintenance');moreSection(followupsMore,'followups');
function error(cause){$("error").hidden=!cause;$("error").textContent=cause?.message||String(cause||'');}
async function task(work,clear=true){if(clear)error('');try{await work();}catch(cause){error(cause);}}
function button(label,handler){const el=document.createElement('button');el.type='button';el.textContent=label;el.onclick=()=>task(handler);return el;}
function option(value,label){const el=document.createElement('option');el.value=value;el.textContent=label;return el;}
function dependentFields(){$("enabled-fields").hidden=$("enabled").getAttribute('aria-checked')!=='true';$("daily-time").hidden=$("schedule").value!=='daily';$("policy-fields").disabled=!!chatId&&$("inherit").value==='inherit';}
function renderSettings(){const config=snapshot.settings;$("inherit-label").hidden=!chatId;$("inherit").value=snapshot.inherited?'inherit':'override';$("enabled").setAttribute('aria-checked',String(config.enabled));$("research").value=config.research||"auto";$("schedule").value=config.schedule||'daily';$("daily-time").value=config.dailyTime||'03:00';$("advanced").hidden=!chatId;$("style").hidden=!chatId.includes(':private:');$("style-lock").checked=!!snapshot.styleLocked;
 if(styleChat!==chatId){styleChat=chatId;const fields={length:['长度',{brief:'简短',balanced:'按问题安排',detailed:'适当展开'}],tone:['语气',{calm:'平和',warm:'亲切',lively:'活泼'}],formality:['表达方式',{casual:'随意',neutral:'自然',formal:'正式'}],humor:['幽默',{little:'少开玩笑',moderate:'适度幽默'}]};$("style-fields").replaceChildren();for(const [key,[label,choices]]of Object.entries(fields)){const wrap=document.createElement('label'),select=document.createElement('select');wrap.className='field';wrap.append(label);select.dataset.key=key;select.append(option('','未指定'),...Object.entries(choices).map(([v,n])=>option(v,n)));select.value=snapshot.style?.[key]||'';wrap.append(select);$("style-fields").append(wrap);}}
 $("scan-start").hidden=!snapshot.checkpoint?.start;$("scan-start").textContent=snapshot.checkpoint?.start?'整理起点更新于 '+new Date(snapshot.checkpoint.start.at).toLocaleString():'';dependentFields();
}
async function refresh(append=false){if(append)pagesExpanded=true;const current=generation,request=++loading,result=await call('list',{includeChats:false,offset:append?nextOffset:0});if(current!==generation||request!==loading)return;snapshot=result;pagesExpanded=append;$("chat").value=chatId;
 if(revision===savedRevision&&!runsOnly)renderSettings();
 $("status").textContent=snapshot.error||(snapshot.busy?'正在整理…':snapshot.pending?'有未完成的整理':!chatId?'选择一个聊天后，可以查看记录或立即整理。':'');
 $("run").disabled=!chatId||snapshot.busy;
 if(!append)$("items").replaceChildren();for(const run of snapshot.runs?.items||[]){const row=document.createElement('div');row.className='item';row.append(button(new Date(run.createdAt).toLocaleString()+' · '+(states[run.status]||run.status)+'\n'+(run.summary||''),async()=>{await flush();if(failed)return;await api.ui.openOverlay({viewId:'details',input:{chatId,runId:run.id}});await refresh();}));$("items").append(row);}
 if(!append&&chatId&&!snapshot.runs?.items?.length)$("items").textContent='暂无整理记录';nextOffset=snapshot.runs?.nextOffset??null;$("more").hidden=nextOffset===null;
 if(!append){renderFollowups(snapshot);renderMaintenance(snapshot);renderSkills(snapshot);renderResearch(snapshot.researchLog);}
}
function draft(){const enabled=$("enabled").getAttribute('aria-checked')==='true',schedule=$("schedule").value,dailyTime=$("daily-time").value;if(enabled&&schedule==='daily'&&!dailyTime)throw Error('请选择每天的整理时间');return {action:'settings',inherit:!!chatId&&$("inherit").value==='inherit',settings:{enabled,research:$("research").value,schedule,dailyTime:dailyTime||'03:00'}};}
async function flush(){clearTimeout(saveTimer);if(savePromise)return savePromise;if(revision===savedRevision)return;
 savePromise=(async()=>{while(revision!==savedRevision){const current=revision,scope=chatId;try{$("save-status").textContent='正在保存…';await call('manage',draft());if(!$("style").hidden)await call('manage',{action:'style',locked:$("style-lock").checked,values:Object.fromEntries([...$("style-fields").querySelectorAll('select')].filter(el=>el.value).map(el=>[el.dataset.key,el.value]))});if(scope!==chatId)return;savedRevision=current;failed=false;$("retry-save").hidden=true;error('');}catch(cause){failed=true;$("retry-save").hidden=false;$("save-status").textContent='未保存';error(cause);return;}}
 api.ui.setDirty(false);$("save-status").textContent='已保存';await refresh();})().finally(()=>{savePromise=null;});return savePromise;
}
function edited(){revision++;api.ui.setDirty(true);dependentFields();$("save-status").textContent='';if(!failed){clearTimeout(saveTimer);saveTimer=setTimeout(flush,500);}}
$("enabled").onclick=()=>{$("enabled").setAttribute('aria-checked',String($("enabled").getAttribute('aria-checked')!=='true'));edited();};
$("preferences").addEventListener('change',event=>{if(event.target.matches('input,select'))edited();});
$("retry-save").onclick=()=>{failed=false;void flush();};
async function selectScope(next,publish=true){await flush();if(revision!==savedRevision&&!await api.ui.confirm({title:'放弃修改',message:'当前修改尚未保存，切换聊天会丢失这次修改。',confirmLabel:'放弃修改'})){$("chat").value=chatId;return;}chatId=next;generation++;$('skills').open=false;renderSkills({});$('research-log').open=false;renderResearch();revision=savedRevision=0;failed=false;styleChat=null;api.ui.setDirty(false);$("save-status").textContent='';$("retry-save").hidden=true;if(publish)api.ui.setContext({chatId});await refresh();}
$("chat").onchange=()=>task(()=>selectScope($("chat").value));api.ui.onContextChange(value=>{if((value.chatId||'')!==chatId)task(()=>selectScope(value.chatId||'',false));});
$("run").onclick=()=>task(async()=>{await flush();if(failed)return;await call("manage",{action:"run"});await refresh();});
$("start-now").onclick=()=>task(async()=>{await flush();if(failed)return;if(!await api.ui.confirm({title:'跳过此前记录',message:'之后从当前时间开始整理，这个聊天此前尚未整理的记录将跳过。',confirmLabel:'跳过'}))return;await call('manage',{action:'startFromNow',requestKey:'checkpoint:'+Date.now()+':'+Math.random().toString(36).slice(2)});await refresh();});
$("clear-source-index").onclick=()=>task(async()=>{if(!await api.ui.confirm({title:'清理聊天原文缓存',message:'将清理原始聊天的向量索引与缓存图片引用，不影响已提炼的正式记忆。',confirmLabel:'确认清理'}))return;const res=await call('manage',{action:'clearSourceIndex'});$("status").textContent=`已清理 ${res.clearedChats||0} 个聊天的原文索引，释放 ${res.releasedAssets||0} 个缓存图片引用。`;await refresh();});
$("style-reset").onclick=()=>task(async()=>{await flush();if(failed)return;await call('manage',{action:'style',values:{},locked:true});styleChat=null;await refresh();});
$("import").onclick=()=>task(async()=>{await flush();if(failed)return;const picked=await api.selectFiles({extensions:['json']});if(picked.files?.length)await call('import',{refs:picked.files.map(file=>file.ref)});await Promise.all([loadChats(),refresh()]);});
$("more").onclick=()=>task(()=>refresh(true));$("preferences").hidden=runsOnly;$("more-actions").hidden=runsOnly;
task(()=>Promise.all([loadChats(),refresh()]));setInterval(()=>{if(!document.hidden&&!$('skills').open&&!$('research-log').open&&!savePromise&&!pagesExpanded&&revision===savedRevision)task(()=>refresh(),false);},5000);
