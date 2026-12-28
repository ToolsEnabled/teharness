import{e as _,dY as U,ea as B,aL as H,eD as Q,e0 as i,e6 as G,e7 as V,e5 as Y,eE as T,eF as N}from"./index-Cywef8kb.js";import"./vendor-markdown-IkDCUhEj.js";const R=[["session_start","An agent starts a conversation"],["prompt","An agent gets a message"],["before","Before an agent uses a tool"],["after","After an agent used a tool"],["turn","An agent finishes a turn"],["error","A turn fails"],["compact","After /compact"],["session_end","An agent is ended"]],A={prompt:["context","block","exec"],turn:["note","exec"],before:["block","exec"],after:["note","exec"],session_start:["context","note","exec"],session_end:["note","exec"],error:["note","exec"],compact:["context","note","exec"]},I={claude:"Claude Code",codex:"Codex",antigravity:"Antigravity",grok:"Grok",custom:"Other models"},K={prompt:"every message",Stop:"end of a turn","SessionStart compact":"after compaction",SessionStart:"start",PreToolUse:"before a tool",PostToolUse:"after a tool",UserPromptSubmit:"a message",PreInvocation:"before a tool"},z=[1,2,3,5,10],J=[5,10,15,30,60,120],E=p=>R.find(([b])=>b===p)?.[1]||p,L=(p,b)=>({context:"Give the agent a text",block:"Stop it, with a reason",exec:"Run a command",note:b==="after"?"Add a note to the result":"Show a note in the chat"})[p]||p,j=p=>Array.isArray(p)&&p.length?p.map(b=>I[b]||b).join(", "):"All agents",F=(p,b,o)=>p[Math.max(0,Math.min(p.length-1,(p.indexOf(b)<0?p.findIndex(S=>S>=b):p.indexOf(b))+o))]??b,k="height:32px;padding:0 10px;border:1px solid var(--border-field,var(--line-2));border-radius:4px;background:var(--surface-raised,var(--sheet));color:var(--ink);font:500 12.5px var(--font-ui)";function ee(){const p=_('<div class="view-pad"><div class="te-page-shell" data-builder-shell></div></div>'),b=p.querySelector("[data-builder-shell]"),o={tab:"runtime",toolQuery:"",toolFilter:"all",leadId:"",hook:null,flow:null,setName:"",newSet:null,open:new Set},S=s=>{const l=[...s.sets?.builtIns||[],...(s.sets?.toolsets||[]).map(d=>d.name)],c=l.includes(o.setName)?o.setName:s.sets?.default||l[0]||"",m=s.sets?.toolsets?.find(d=>d.name===c)||null,a=new Set(s.tools?.presets?.[m?m.base:c]||[]);for(const d of m?.enabledTools||[])a.add(d);for(const d of m?.disabledTools||[])a.delete(d);return{name:c,own:m,tools:a,names:l}},g=(s,l,c=!1)=>`<button type="button" class="ctl-btn ${s?"armed":""}" ${l} ${c?"disabled":""}>${s?"On":"Off"}</button>`;function W(){const s=o.hook,l={before:"Which tool",after:"Which tool",prompt:"Which message",error:"Which error"}[s.event];return`
      <div style="padding:12px;margin-bottom:12px;border-radius:6px;background:var(--surface-sunken,var(--bg-2));border:1px solid var(--border-default,var(--line-2));display:flex;flex-direction:column;gap:10px">
        <div class="te-form-grid">
          <div class="te-field"><label>Name</label><input type="text" data-hf="name" value="${i(s.name)}"></div>
          <div class="te-field"><label>When</label><select data-hf="event">${R.map(([c,m])=>`<option value="${c}" ${s.event===c?"selected":""}>${m}</option>`).join("")}</select></div>
          ${s.event==="turn"?`<div class="te-field"><label>Result</label><select data-hf="matcher">${[["*","Any"],["success","Finished"],["error","Failed"],["stopped","Stopped"]].map(([c,m])=>`<option value="${c}" ${s.matcher===c?"selected":""}>${m}</option>`).join("")}</select></div>`:""}
          ${l?`<div class="te-field"><label>${l} (* is any)</label><input type="text" data-hf="matcher" value="${i(s.matcher)}"></div>`:""}
          <div class="te-field"><label>Do</label><select data-hf="action">${A[s.event].map(c=>`<option value="${c}" ${s.action===c?"selected":""}>${L(c,s.event)}</option>`).join("")}</select></div>
          <div class="te-field"><label>For</label><select data-hf="provider"><option value="">All agents</option>${Object.entries(I).map(([c,m])=>`<option value="${c}" ${s.providers?.length===1&&s.providers[0]===c?"selected":""}>${m}</option>`).join("")}</select></div>
          <div class="te-field"><label>Where</label><select data-hf="everywhere"><option value="1" ${s.everywhere?"selected":""}>Everywhere</option><option value="" ${s.everywhere?"":"selected"}>Only the folder of the chosen lead</option></select></div>
        </div>
        <div style="display:flex;gap:8px;align-items:center">
          <input type="text" data-hf="body" value="${i(s.body)}" placeholder="${{exec:"Command to run",block:"Reason"}[s.action]||"Text"}" style="flex:1;${k}">
          <button type="button" class="te-primary-btn" data-hook-save>Save</button>
        </div>
      </div>`}function M(s){if(!s.runtime)return`<section class="te-panel"><p class="te-inst-sub">${i(s.problem||"Reading from the hub…")}</p></section>`;const{settings:l,policy:c,hooks:m,promptWorkflows:a,hookWorkflows:d,layer:v,builtIn:$,programs:w}=s.runtime,r=(t,e,n)=>`<div class="te-row-item"><div><h3>${i(t)}</h3><p>${i(e)}</p></div>${n}</div>`,f=(t,e,n)=>r(e,n,g(l.policy.enabled&&l.policy[t],`data-policy="${t}"`,!l.policy.enabled));return`
        <div class="te-grid-2">
          <div style="display:flex;flex-direction:column;gap:18px">
            <section class="te-panel">
              <div class="te-panel-head">
                <h2>Hooks</h2>
                <button type="button" class="ctl-btn" data-hook-new>${o.hook?"Cancel":"+ New hook"}</button>
              </div>
              ${o.hook?W():""}
              <div class="te-row-list">
                ${m.map(t=>`
                  <div class="te-row-item">
                    <div>
                      <h3>${i(t.name||t.body.slice(0,60))} <span class="te-pill">${i(E(t.event))}</span>${t.matcher!=="*"?` <span class="te-pill">${i(t.matcher)}</span>`:""}</h3>
                      <p>${i(`${L(t.action,t.event)} · ${j(t.providers)} · ${t.scope==="*"?"everywhere":"this folder"}`)}</p>
                    </div>
                    <div style="display:flex;gap:6px">
                      <button type="button" class="ctl-btn" data-hook-edit="${t.id}">Edit</button>
                      ${g(t.enabled!==!1,`data-hook-tog="${t.id}"`)}
                    </div>
                  </div>`).join("")||'<p class="te-inst-sub">No hooks yet.</p>'}
              </div>
            </section>

            <section class="te-panel">
              <div class="te-panel-head">
                <h2>Workflows</h2>
                <button type="button" class="ctl-btn" data-flow-new>${o.flow?"Cancel":"+ New workflow"}</button>
              </div>
              ${o.flow?`
                <div style="padding:12px;margin-bottom:12px;border-radius:6px;background:var(--surface-sunken,var(--bg-2));border:1px solid var(--border-default,var(--line-2));display:flex;flex-direction:column;gap:8px">
                  <input type="text" data-flow-name value="${i(o.flow.name)}" placeholder="Name: letters, digits, . _ -" style="${k}">
                  ${o.flow.steps.map((t,e)=>`<input type="text" data-flow-step="${e}" value="${i(t)}" placeholder="Message ${e+1}" style="${k}">`).join("")}
                  <div style="display:flex;gap:6px"><button type="button" class="ctl-btn" data-flow-more>+ Add a message</button><button type="button" class="te-primary-btn" data-flow-save>Save</button></div>
                </div>`:""}
              <div class="te-row-list">
                ${a.map(t=>`
                  <div class="te-row-item" style="flex-wrap:wrap">
                    <div style="flex:1;min-width:240px"><h3>${i(t.name)} <span class="te-pill">${t.steps.length} message${t.steps.length===1?"":"s"}</span></h3><p>${i(t.steps[0])}</p></div>
                    <div style="display:flex;gap:6px"><button type="button" class="ctl-btn" data-flow-edit="${i(t.name)}">Edit</button><button type="button" class="ctl-btn" data-flow-run="${i(t.name)}">Run</button></div>
                  </div>`).join("")}
                ${d.map(t=>r(t.name,`${(t.items||[]).length} hooks together${t.description?` · ${t.description}`:""}`,g(t.enabled!==!1,`data-set-tog="${i(t.name)}" data-on="${t.enabled!==!1?1:""}"`))).join("")}
                ${a.length||d.length?"":'<p class="te-inst-sub">No workflows yet. A workflow sends its messages to a lead one after another.</p>'}
              </div>
            </section>
          </div>

          <aside style="display:flex;flex-direction:column;gap:18px">
            <section class="te-panel">
              <div class="te-panel-head"><h2>Runtime control</h2>${c.installed?"":`<span class="te-pill">${c.error?"Policy not loaded":"Policy not installed"}</span>`}</div>
              <div class="te-row-list">
                ${r("Finish check","Work that was built but is not in use goes back to the agent",g(l.finishCheck.enabled,"data-finish"))}
                ${c.installed?`
                ${r("Runtime Policy","Decides how work goes on",g(l.policy.enabled,'data-policy="enabled"'))}
                ${f("resume","Continue stopped work","After a failure or the turn time limit")}
                ${f("unfinished","Check before sending back","Only when no worker still runs")}
                ${f("asks","Wake on an open question","Works on what needs no answer")}
                ${r("Question open for","Then the lead goes on without you",`<div style="display:flex;align-items:center;gap:8px"><button type="button" class="ctl-btn" data-minutes="-1" aria-label="Less">−</button><strong style="font-family:var(--font-mono);min-width:52px;text-align:center">${l.policy.askMinutes} min</strong><button type="button" class="ctl-btn" data-minutes="1" aria-label="More">+</button></div>`)}`:""}
                ${r("Extra turns","For each request",`<div style="display:flex;align-items:center;gap:8px"><button type="button" class="ctl-btn" data-limit="-1" aria-label="Fewer">−</button><strong style="font-family:var(--font-mono);min-width:24px;text-align:center">${l.limit}</strong><button type="button" class="ctl-btn" data-limit="1" aria-label="More">+</button></div>`)}
              </div>
            </section>

            ${v?`
            <section class="te-panel">
              <div class="te-panel-head"><h2>Your runtime layer</h2><span class="te-pill">${i(v.name)}</span></div>
              <div class="te-row-list">
                ${v.parts.map(t=>r(t.label,[K[t.event]||t.event,j(t.providers),t.about].filter(Boolean).join(" · "),g(t.enabled,`data-part="${i(t.id)}"`,t.locked))).join("")}
              </div>
            </section>`:""}

            ${c.installed?`
            <section class="te-panel">
              <div class="te-panel-head"><h2>Decisions</h2><span class="te-pill">${c.decisions.length}</span></div>
              <div class="te-row-list">
                ${c.decisions.map(t=>r(`${t.lead||""} ${t.action||""}`.trim(),t.reason||"",`<span class="te-pill">${i(new Date(t.at).toLocaleTimeString([],{hour:"2-digit",minute:"2-digit"}))}</span>`)).join("")||'<p class="te-inst-sub">No decisions since the hub started.</p>'}
              </div>
            </section>`:""}

            <section class="te-panel">
              <div class="te-panel-head"><h2>Always on</h2></div>
              <div class="te-row-list">
                ${$.map(t=>r(t.label,`${E(t.event)} · ${j(t.providers)}`,"")).join("")}
                ${w.map(t=>r(I[t.provider]||t.provider,`${t.count} hook${t.count===1?"":"s"} in its own settings: ${Object.keys(t.events).join(", ")}`,"")).join("")}
              </div>
            </section>
          </aside>
        </div>`}function P(s){if(!s.tools||!s.sets)return'<section class="te-panel"><p class="te-inst-sub">Reading from the hub…</p></section>';const l=S(s),c=o.toolQuery.trim().toLowerCase(),m=a=>{const d=s.sets.toolsets.find(v=>v.name===a);return d?d.effectiveCount:(s.tools.presets[a]||[]).length};return`
        <section class="te-panel">
          <div class="te-panel-head" style="flex-wrap:wrap">
            <h2>Tool sets</h2>
            <div style="display:flex;gap:6px;flex-wrap:wrap">
              ${o.newSet?`<input type="text" data-set-name value="${i(o.newSet.name)}" placeholder="Name of the new set" style="${k}"><button type="button" class="te-primary-btn" data-set-create>Create</button><button type="button" class="ctl-btn" data-set-cancel>Cancel</button>`:`
              <button type="button" class="ctl-btn" data-set-new>+ New set from ${i(l.name)}</button>
              ${l.own?'<button type="button" class="ctl-btn danger" data-set-del>Delete</button>':""}
              <button type="button" class="te-primary-btn" data-set-def ${s.sets.default===l.name?"disabled":""}>${s.sets.default===l.name?"This is the default":"Make it the default"}</button>`}
            </div>
          </div>
          <div class="te-opt-grid">
            ${l.names.map(a=>`
              <button type="button" class="te-opt-btn ${a===l.name?"on":""}" data-set-pick="${i(a)}">
                <strong><span>${i(a)}</span>${s.sets.default===a?"<em>DEFAULT</em>":""}</strong>
                <small>${m(a)} tools${s.sets.builtIns.includes(a)?"":` · from ${i(s.sets.toolsets.find(d=>d.name===a).base)}`}</small>
              </button>`).join("")}
          </div>
        </section>

        <section class="te-panel">
          <div class="te-panel-head" style="flex-wrap:wrap">
            <h2>Tools in ${i(l.name)}</h2>
            <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
              <input type="text" data-tb-q value="${i(o.toolQuery)}" placeholder="Search tools" style="${k};min-width:240px">
              <div class="te-seg-tabs">
                ${[["all","All"],["wired","Ready to use"],["catalog","Not connected yet"],["enabled","In this set"]].map(([a,d])=>`<button type="button" class="${o.toolFilter===a?"on":""}" data-tb-f="${a}">${d}</button>`).join("")}
              </div>
            </div>
          </div>
          ${l.own?"":'<p class="te-inst-sub" style="margin:0 0 10px">Built-in sets do not change. Make a new set from this one to choose tools.</p>'}
          <div style="display:flex;flex-direction:column;gap:10px">
            ${s.tools.categories.map(a=>{const d=s.tools.tools.filter(r=>r.category===a),v=d.filter(r=>(!c||r.id.toLowerCase().includes(c)||String(r.description||"").toLowerCase().includes(c))&&(o.toolFilter==="wired"?r.availableNow:o.toolFilter==="catalog"?!r.availableNow:o.toolFilter==="enabled"?l.tools.has(r.id):!0));if(!v.length)return"";const $=d.filter(r=>l.tools.has(r.id)).length,w=c||o.open.has(a);return`
                <div class="te-tool-cat">
                  <button type="button" class="te-tool-cat-head" data-cat-tog="${i(a)}">
                    <span>${w?"▾":"▸"} ${i(a)}</span>
                    <span class="te-pill ${$===d.length?"good":""}">${$} of ${d.length}</span>
                  </button>
                  ${w?v.map(r=>`
                    <div class="te-tool-row">
                      <label>
                        <input type="checkbox" data-tool-cb="${i(r.id)}" ${l.tools.has(r.id)?"checked":""} ${l.own?"":"disabled"}>
                        <code>${i(r.id)}</code>
                        <small>${i(r.description)}</small>
                      </label>
                      ${r.availableNow?"":'<span class="te-pill">not connected yet</span>'}
                    </div>`).join(""):""}
                </div>`}).join("")||'<p class="te-inst-sub">No tool matches.</p>'}
          </div>
        </section>`}function O(){const s=B();s.some(a=>a.id===o.leadId)||(o.leadId=s.find(a=>a.id===H()?.activeLeadId)?.id||s[0]?.id||"");const l=Q(o.leadId);return{html:`
      <div class="te-page-head">
        <div>
          <h1>Builder</h1>
          <p class="te-page-lede">Hooks, workflows and runtime control for every agent program, and the tool sets that TEHarness and TESolo share.</p>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
          ${o.tab==="runtime"?`<select data-b-lead aria-label="Lead" style="${k};max-width:220px">${s.map(a=>`<option value="${i(a.id)}" ${a.id===o.leadId?"selected":""}>${i(a.name)}</option>`).join("")}</select>`:""}
          <div class="te-seg-tabs" role="tablist">
            <button type="button" class="${o.tab==="runtime"?"on":""}" data-b-tab="runtime">Runtime</button>
            <button type="button" class="${o.tab==="tools"?"on":""}" data-b-tab="tools">Tools</button>
          </div>
        </div>
      </div>
      ${o.tab==="runtime"?M(l):P(l)}`,wire:()=>{const a=(e,n,u)=>b.querySelectorAll(e).forEach(y=>y.addEventListener(n,()=>u(y))),d=(e,n,u=" ",y=()=>{})=>{e.disabled=!0,G(n,u).then(x=>{x&&y(x),h.now()})},v=s.find(e=>e.id===o.leadId),$=o.leadId||null,w=(e,n)=>d(e,()=>T("settings",{...n,leadId:$})),r=(e,n,u)=>d(e,()=>V(v,"workflows",{command:n}).then(y=>(Y("/api/runtimebuilder"),y)),u),f=l.runtime;if(a("[data-b-tab]","click",e=>{o.tab=e.dataset.bTab,h.now()}),a("[data-b-lead]","change",e=>{o.leadId=e.value,e.blur(),h.now()}),a("[data-hook-new]","click",()=>{o.hook=o.hook?null:{name:"",event:"session_start",matcher:"*",action:"context",body:"",providers:null,everywhere:!0},h.now()}),a("[data-hook-edit]","click",e=>{const n=f.hooks.find(u=>String(u.id)===e.dataset.hookEdit);o.hook={...n,name:n.name||"",providers:n.providers||null,everywhere:n.scope==="*"},h.now()}),a("[data-hf]","input",e=>{e.tagName==="INPUT"&&(o.hook[e.dataset.hf]=e.value)}),a("select[data-hf]","change",e=>{const n=e.dataset.hf;n==="provider"?o.hook.providers=e.value?[e.value]:null:n==="everywhere"?o.hook.everywhere=!!e.value:o.hook[n]=e.value,n==="event"&&(o.hook.matcher="*",A[e.value].includes(o.hook.action)||(o.hook.action=A[e.value][0])),e.blur(),h.now()}),a("[data-hook-save]","click",e=>d(e,()=>T("hooks",{hook:o.hook,leadId:$}),"Hook saved",()=>{o.hook=null})),a("[data-hook-tog]","click",e=>{const n=f.hooks.find(u=>String(u.id)===e.dataset.hookTog);d(e,()=>T("hooks",{hook:{...n,everywhere:n.scope==="*",enabled:n.enabled===!1},leadId:$}))}),a("[data-flow-new]","click",()=>{o.flow=o.flow?null:{name:"",previousName:null,steps:[""]},h.now()}),a("[data-flow-edit]","click",e=>{const n=f.promptWorkflows.find(u=>u.name===e.dataset.flowEdit);o.flow={name:n.name,previousName:n.name,steps:[...n.steps]},h.now()}),a("[data-flow-name]","input",e=>{o.flow.name=e.value}),a("[data-flow-step]","input",e=>{o.flow.steps[Number(e.dataset.flowStep)]=e.value}),a("[data-flow-more]","click",()=>{o.flow.steps.push(""),h.now()}),a("[data-flow-save]","click",e=>d(e,()=>T("workflows",{...o.flow,leadId:$}),"Workflow saved",()=>{o.flow=null})),a("[data-flow-run]","click",e=>r(e,`/workflows run ${e.dataset.flowRun}`,`${e.dataset.flowRun} runs on ${v.name}`)),a("[data-set-tog]","click",e=>r(e,`/workflows ${e.dataset.on?"disable":"enable"} ${e.dataset.setTog}`," ")),a("[data-finish]","click",e=>w(e,{finishCheck:{enabled:!f.settings.finishCheck.enabled}})),a("[data-policy]","click",e=>w(e,{policy:{[e.dataset.policy]:!f.settings.policy[e.dataset.policy]}})),a("[data-minutes]","click",e=>w(e,{policy:{askMinutes:F(J,f.settings.policy.askMinutes,Number(e.dataset.minutes))}})),a("[data-limit]","click",e=>w(e,{limit:F(z,f.settings.limit,Number(e.dataset.limit))})),a("[data-part]","click",e=>w(e,{part:e.dataset.part,enabled:!f.layer.parts.find(n=>n.id===e.dataset.part).enabled})),o.tab!=="tools"||!l.sets)return;const t=S(l);a("[data-set-pick]","click",e=>{o.setName=e.dataset.setPick,h.now()}),a("[data-set-new]","click",()=>{o.newSet={name:""},h.now(),b.querySelector("[data-set-name]")?.focus()}),a("[data-set-cancel]","click",()=>{o.newSet=null,h.now()}),a("[data-set-name]","input",e=>{o.newSet.name=e.value}),a("[data-set-create]","click",e=>d(e,()=>N("toolsets",{name:o.newSet.name,base:t.own?t.own.base:t.name,enabledTools:t.own?.enabledTools||[],disabledTools:t.own?.disabledTools||[]}),"Tool set created",n=>{o.setName=n.toolset?.name||o.newSet.name,o.newSet=null})),a("[data-set-def]","click",e=>d(e,()=>N("default",{name:t.name}),`${t.name} is the default now`)),a("[data-set-del]","click",e=>{globalThis.confirm(`Delete the tool set ${t.name}? Leads that use it go back to the default.`)&&d(e,()=>N(`toolsets/${encodeURIComponent(t.name)}`,void 0,"DELETE"),"Tool set deleted")}),a("[data-tb-q]","input",e=>{o.toolQuery=e.value;const n=e.selectionStart;h.now();const u=b.querySelector("[data-tb-q]");u.focus(),u.setSelectionRange(n,n)}),a("[data-tb-f]","click",e=>{o.toolFilter=e.dataset.tbF,h.now()}),a("[data-cat-tog]","click",e=>{const n=e.dataset.catTog;o.open.delete(n)||o.open.add(n),h.now()}),a("[data-tool-cb]","change",e=>{const n=e.dataset.toolCb,u=new Set(l.tools.presets[t.own.base]||[]),y=q=>(q||[]).filter(D=>D!==n),x=y(t.own.enabledTools),C=y(t.own.disabledTools);e.checked&&!u.has(n)&&x.push(n),!e.checked&&u.has(n)&&C.push(n),e.blur(),d(e,()=>N("toolsets",{name:t.own.name,description:t.own.description,base:t.own.base,enabledTools:x,disabledTools:C}))})}}}const h=U(b,O,{every:2e3});return{el:p,destroy:h.end}}export{ee as builderView};
