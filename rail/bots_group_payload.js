/* Bots sidebar host grouping payload (mission-board:bots-host-v1).
   Appended verbatim to SidebarBotsSectionContent-*.js by rail/bots_group.py.
   Names are prefixed __mb so they cannot clash with the minified bundle.
   __mbGroup is called from the section component with plain selector values,
   so translator/selector hooks are never called conditionally. */
var __mbHostState={heads:new Map()};
function __mbHostKey(e){
  if(!e)return null;
  if(e.kind==="bot")return e.bot&&e.bot.hostId?e.bot.hostId:"local";
  if(e.kind==="group")return e.group&&e.group.hostId?e.group.hostId:"local";
  return null;
}
function __mbHostLabel(id,opts,env){
  for(var i=0;i<opts.length;i++)if(opts[i]&&opts[i].id===id&&opts[i].label)return opts[i].label;
  if(id==="local")return env.t("auto.components.sidebar.hostSection.thisComputer","This computer");
  if(typeof id==="string"&&id.indexOf("ssh:")===0){
    var target=id.slice(4);
    try{target=decodeURIComponent(target)}catch(_){}
    if(env.sshLabels&&typeof env.sshLabels.get==="function")return env.sshLabels.get(target)||target;
    return target;
  }
  if(typeof id==="string"&&id.indexOf("runtime:")===0){
    var envId=id.slice(8);
    try{envId=decodeURIComponent(envId)}catch(_){}
    if(env.runtimeEnvs&&typeof env.runtimeEnvs.find==="function"){
      var found=env.runtimeEnvs.find(function(x){return x&&x.id===envId});
      if(found&&typeof found.name==="string"&&found.name.trim())return found.name.trim();
    }
    if(env.runtimeStatus&&typeof env.runtimeStatus.get==="function"){
      var st=env.runtimeStatus.get(envId);
      var name=st&&st.status&&st.status.machineName;
      if(name&&name.trim())return name.trim();
    }
    return envId;
  }
  return id;
}
function __mbGroup(me,hostView,hostOrder,sshLabels,runtimeEnvs,runtimeStatus,t){
  __mbHostState={heads:new Map()};
  try{
    if(!me||!Array.isArray(me.rows))return me;
    var memo=__mbGroup.memo;
    if(memo&&memo.me===me&&memo.hostView===hostView&&memo.hostOrder===hostOrder&&memo.t===t&&memo.ssh===sshLabels&&memo.envs===runtimeEnvs&&memo.status===runtimeStatus){
      __mbHostState={heads:memo.heads};
      return memo.result;
    }
    var rows=me.rows,top=me.topCount||0;
    var pinned=rows.slice(0,top),rest=rows.slice(top);
    if(!rest.length)return me;
    for(var f=0;f<rest.length;f++)if(rest[f]&&rest[f].kind==="folder")return me;
    var opts=(hostView&&hostView.hostOptions)||[];
    var buckets=new Map(),seen=[];
    for(var j=0;j<rest.length;j++){
      var row=rest[j],key=__mbHostKey(row);
      if(key===null)key="\u0000none";
      var list=buckets.get(key);
      if(!list){list=[];buckets.set(key,list);seen.push(key)}
      list.push(row);
    }
    var rank=[];
    (hostOrder||[]).forEach(function(id){if(typeof id==="string")rank.push(id)});
    opts.forEach(function(o){if(o&&o.id)rank.push(o.id)});
    seen.forEach(function(k){if(k!=="\u0000none")rank.push(k)});
    var uniq=[];rank.forEach(function(k){if(uniq.indexOf(k)<0)uniq.push(k)});
    var env={t:typeof t==="function"?t:function(_,fallback){return fallback},sshLabels:sshLabels,runtimeEnvs:runtimeEnvs,runtimeStatus:runtimeStatus};
    var heads=new Map(),out=pinned.slice(),groups=[];
    for(var h=0;h<uniq.length;h++){
      var id=uniq[h],bucket=buckets.get(id);
      if(!bucket||!bucket.length)continue;
      groups.push(id);
      heads.set(bucket[0].id,{id:id,label:__mbHostLabel(id,opts,env)});
      for(var b=0;b<bucket.length;b++)out.push(bucket[b]);
    }
    var leftovers=buckets.get("\u0000none");
    if(leftovers)for(var n=0;n<leftovers.length;n++)out.push(leftovers[n]);
    __mbHostState={heads:heads};
    var result=Object.assign({},me,{rows:out,hostGroups:groups});
    __mbGroup.memo={me:me,hostView:hostView,hostOrder:hostOrder,t:t,ssh:sshLabels,envs:runtimeEnvs,status:runtimeStatus,heads:heads,result:result};
    return result;
  }catch(_){return me}
}
/* rt is Orca's `$`: the jsx-runtime object ({jsx,jsxs,Fragment}), NOT a
   callable function (calling it threw "jsx is not a function"). */
function __mbHostHeader(head,rt,clsx){
  return rt.jsx("div",{"data-bot-host-group":head.id,role:"heading","aria-level":2,
    className:clsx("flex h-7 shrink-0 items-center gap-2 px-3 pt-1 text-xs font-medium text-muted-foreground"),
    children:rt.jsx("span",{className:"truncate",children:head.label})});
}
function __mbWrap(orig,rt,clsx){
  return function(e,idx,placeholder,preview){
    var content=orig(e,idx,placeholder,preview);
    var head=e&&__mbHostState.heads.get(e.id);
    if(!head)return content;
    return rt.jsxs(rt.Fragment,{children:[__mbHostHeader(head,rt,clsx),content]});
  };
}
