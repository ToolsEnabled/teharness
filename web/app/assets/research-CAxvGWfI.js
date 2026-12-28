import{e as H,dY as U,ea as C,eW as G,er as z,eu as Y,eX as k,eY as T,eC as N,eZ as A,e_ as M,e0 as a,eh as _,e1 as V,aA as X,e2 as Z,e6 as j,e$ as R,e5 as J,e8 as W,f0 as q,f1 as Q,aL as E,eA as ee,ca as te,e3 as ae,e4 as B}from"./index-D6UMV_xT.js";import"./vendor-markdown-IkDCUhEj.js";const g=[{id:"hillclimb",cmd:"/hillclimb",label:"Hillclimb",desc:"Iterates continuously on an objective until stopped, tracking gains each turn."},{id:"goal",cmd:"/goal",label:"Goal Loop",desc:"Keeps working turn after turn until the goal criteria pass."},{id:"monitor",cmd:"/monitor",label:"Monitor",desc:"Watches a target system or metric and acts when something changes."},{id:"scheduler",cmd:"/scheduler",label:"Scheduler",desc:"Demand-scheduled autonomous turns with optional time and turn limits."}];function ie(){const I=H('<div class="view-pad"><div class="te-page-shell" data-research-shell></div></div>'),y=I.querySelector("[data-research-shell]"),t={tab:"runs",query:"",artifactLeadId:"",launch:{mode:"hillclimb",target:"new",name:"",workspaceId:"",computerId:"auto",modelKey:"",effort:"",minutes:"",turns:"",objective:"",busy:!1}};function K(o,p,d){const i=t.query.trim().toLowerCase(),h=o.map(e=>({lead:e,auto:k(e),cond:M(e),working:T(e),model:A(e),computer:N(e.computerId),workerCount:p.filter(l=>l.leadId===e.id&&l.status==="running").length})),s=e=>!i||e.lead.name.toLowerCase().includes(i)||e.model.toLowerCase().includes(i)||e.computer.toLowerCase().includes(i)||String(e.auto?.note||"").toLowerCase().includes(i)||String(e.auto?.kind||"").toLowerCase().includes(i),c=h.filter(e=>e.auto?.active&&s(e)),v=h.filter(e=>!e.auto?.active&&s(e));return`
      <section class="te-panel">
        <div class="te-panel-head" style="flex-wrap:wrap">
          <h2>Autonomous research runs (${c.length})</h2>
          <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
            <input type="search" data-res-q value="${a(t.query)}" placeholder="Filter by lead, mode, model, or objective…" style="height:32px;padding:0 10px;border:1px solid var(--border-field,var(--line-2));border-radius:4px;background:var(--surface-raised,var(--sheet));color:var(--ink);font:500 12.5px var(--font-ui);min-width:220px">
            <button type="button" class="te-primary-btn" data-res-tab="launch">+ New run</button>
          </div>
        </div>
        <div class="te-row-list">
          ${c.map(({lead:e,auto:l,cond:n,model:r,computer:m,workerCount:b})=>`
            <div class="te-row-item" style="align-items:flex-start;flex-wrap:wrap">
              <div style="flex:1;min-width:240px">
                <h3>
                  ${a(e.name)}
                  <span class="te-pill good">/${a(l.kind)}</span>
                  <span class="te-pill ${l.paused?"warn":n.status==="running"?"good":""}">${a(l.paused?"Paused":n.word)}</span>
                  <span class="te-pill">${a(m)}</span>
                  ${b?`<span class="te-pill">${b} worker${b===1?"":"s"}</span>`:""}
                </h3>
                <p>${a(l.note||e.changelogSummary?.latestTitle||"Active autonomous loop")}</p>
                <p style="margin-top:4px">${a([r,`Turn ${l.turn}${l.maxTurns?` / ${l.maxTurns}`:""}`,l.next?`next wake ${_(l.next)}`:"",e.changelogSummary?.latestAt?`updated ${V(e.changelogSummary.latestAt)}`:""].filter(Boolean).join(" · "))}</p>
              </div>
              <div style="display:flex;gap:6px;flex-wrap:wrap">
                ${["scheduler","hillclimb","monitor","task-owner","event-owner"].includes(l.kind)?`<button type="button" class="ctl-btn" data-run-cmd="wake" data-lead="${a(e.id)}" data-cmd="${a(l.command)}">Wake</button>`:""}
                <button type="button" class="ctl-btn" data-run-cmd="${l.paused?"resume":"pause"}" data-lead="${a(e.id)}" data-cmd="${a(l.command)}">${l.paused?"Resume":"Pause"}</button>
                <button type="button" class="ctl-btn danger" data-run-cmd="${l.kind==="goal"?"clear":"stop"}" data-lead="${a(e.id)}" data-cmd="${a(l.command)}">Stop</button>
                <button type="button" class="ctl-btn" data-res-inspect="${a(e.id)}">Artifacts</button>
                <button type="button" class="ctl-btn" data-res-chat="${a(e.id)}">Chat</button>
              </div>
            </div>`).join("")||`
            <div style="padding:12px 0">
              <p class="te-inst-sub" style="margin:0 0 10px">${i?"No autonomous runs match your filter.":"No active hillclimb, goal, monitor, or scheduled research loops right now."}</p>
              ${i?"":'<button type="button" class="ctl-btn" data-res-tab="launch">Start an experiment run</button>'}
            </div>`}
        </div>
      </section>

      <div class="te-grid-2">
        <section class="te-panel">
          <div class="te-panel-head">
            <h2>Leads available for experiments (${v.length})</h2>
            <button type="button" class="ctl-btn" data-res-spawn>+ Spawn lead</button>
          </div>
          <div class="te-row-list">
            ${v.map(({lead:e,cond:l,model:n,computer:r})=>`
              <div class="te-row-item" style="flex-wrap:wrap">
                <div style="flex:1;min-width:200px">
                  <h3>${a(e.name)} <span class="te-pill ${l.status==="running"?"good":""}">${a(l.word)}</span> <span class="te-pill">${a(r)}</span></h3>
                  <p>${a([n,e.changelogSummary?.latestTitle||"Idle"].filter(Boolean).join(" · "))}</p>
                </div>
                <div style="display:flex;gap:6px;flex-wrap:wrap">
                  <button type="button" class="ctl-btn" data-res-start-on="${a(e.id)}">Start run</button>
                  <button type="button" class="ctl-btn" data-res-inspect="${a(e.id)}">Artifacts</button>
                  <button type="button" class="ctl-btn" data-res-chat="${a(e.id)}">Chat</button>
                </div>
              </div>`).join("")||'<p class="te-inst-sub">No additional leads.</p>'}
          </div>
        </section>

        <section class="te-panel">
          <div class="te-panel-head">
            <h2>Compute pool (${d.length})</h2>
            <a class="ctl-btn" href="#/instances">Agent Launcher</a>
          </div>
          <div class="te-row-list">
            ${d.map(e=>`
              <div class="te-row-item">
                <div>
                  <h3>${a(e.name)} <span class="te-pill ${e.status==="Running"?"good":""}">${a(e.status)}</span></h3>
                  <p>${a([e.provider,e.model,e.slotsTotal?`${e.slotsUsed??0}/${e.slotsTotal} slots`:"",e.tokPerSec?`${Math.round(e.tokPerSec)} tok/s`:""].filter(Boolean).join(" · "))}</p>
                </div>
                <a class="ctl-btn" href="#/instances">Manage</a>
              </div>`).join("")||'<p class="te-inst-sub">No local, Colab, rental, or cluster GPUs running right now. Launch compute from Agent Launcher.</p>'}
          </div>
        </section>
      </div>`}function O(o){const p=ee(),d=te().filter(e=>e.kind==="local"||e.kind==="remote"),i=q().filter(e=>!e.route&&!e.off);t.launch.workspaceId||(t.launch.workspaceId=p.find(e=>e.isDefault)?.id||p[0]?.id||""),t.launch.modelKey||(t.launch.modelKey=i[0]?.key||"");const h=i.find(e=>e.key===t.launch.modelKey)||i[0]||null,s=h?.efforts||[];s.length&&!s.includes(t.launch.effort)&&(t.launch.effort=h?.defaultEffort||(s.includes("high")?"high":s[0]));const c=g.find(e=>e.id===t.launch.mode)||g[0],v=t.launch.target==="new";return`
      <section class="te-panel">
        <div class="te-panel-head">
          <h2>Launch autonomous research run</h2>
          <span class="te-pill">${a(c.cmd)}</span>
        </div>
        <div class="te-opt-grid" style="margin-bottom:14px">
          ${g.map(e=>`
            <button type="button" class="te-opt-btn ${t.launch.mode===e.id?"on":""}" data-rl-mode="${e.id}">
              <strong><span>${a(e.label)}</span><em>${a(e.cmd)}</em></strong>
              <small>${a(e.desc)}</small>
            </button>`).join("")}
        </div>

        <div class="te-form-grid" style="margin-bottom:14px">
          <div class="te-field">
            <label>Run on</label>
            <select data-rl-field="target">
              <option value="new" ${v?"selected":""}>New research lead</option>
              ${o.map(e=>`<option value="${a(e.id)}" ${t.launch.target===e.id?"selected":""}>Existing: ${a(e.name)}</option>`).join("")}
            </select>
          </div>
          ${v?`
            <div class="te-field"><label>Lead name</label><input type="text" data-rl-field="name" value="${a(t.launch.name)}" placeholder="e.g. kernel-bench-hillclimb" maxlength="80"></div>
            <div class="te-field"><label>Workspace</label>
              <select data-rl-field="workspaceId">${p.map(e=>`<option value="${a(e.id)}" ${e.id===t.launch.workspaceId?"selected":""}>${a(e.name)}</option>`).join("")}</select>
            </div>
            <div class="te-field"><label>Computer</label>
              <select data-rl-field="computerId">
                <option value="auto" ${t.launch.computerId==="auto"?"selected":""}>Best free computer</option>
                ${d.map(e=>`<option value="${a(e.id)}" ${t.launch.computerId===e.id?"selected":""} ${e.status!=="online"||e.role==="viewer"?"disabled":""}>${a(e.label)}${e.role==="viewer"?" · viewer only":e.status!=="online"?" · offline":""}</option>`).join("")}
              </select>
            </div>
            <div class="te-field"><label>Model</label>
              <select data-rl-field="modelKey">${i.map(e=>`<option value="${a(e.key)}" ${e.key===t.launch.modelKey?"selected":""}>${a(e.label)}</option>`).join("")}</select>
            </div>
            ${s.length?`<div class="te-field"><label>Effort</label>
              <select data-rl-field="effort">${s.map(e=>`<option value="${a(e)}" ${e===t.launch.effort?"selected":""}>${a(e)}</option>`).join("")}</select>
            </div>`:""}
          `:""}
          ${t.launch.mode!=="monitor"&&t.launch.mode!=="goal"?`<div class="te-field"><label>${t.launch.mode==="hillclimb"?"Minimum time (min)":"Time limit (min)"}</label><input type="number" min="1" data-rl-field="minutes" value="${a(t.launch.minutes)}" placeholder="Optional"></div>`:""}
          ${t.launch.mode!=="monitor"?`<div class="te-field"><label>${t.launch.mode==="hillclimb"?"Minimum turns":"Turn limit"}</label><input type="number" min="1" data-rl-field="turns" value="${a(t.launch.turns)}" placeholder="Optional"></div>`:""}
        </div>

        <div class="te-field" style="margin-bottom:14px">
          <label>Research objective and metric</label>
          <textarea data-rl-field="objective" rows="4" style="width:100%;box-sizing:border-box;padding:10px;border:1px solid var(--border-field,var(--line-2));border-radius:4px;background:var(--surface-raised,var(--sheet));color:var(--ink);font:400 13px/1.5 var(--font-ui);resize:vertical" placeholder="Describe the hypothesis, benchmark command, primary metric, and acceptance checks…">${a(t.launch.objective)}</textarea>
        </div>

        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;justify-content:space-between">
          <span class="te-inst-sub">Starts live on your TEHarness hub with real turn tracking and changelogs.</span>
          <button type="button" class="te-primary-btn" data-rl-submit ${t.launch.busy?"disabled":""}>${t.launch.busy?"Starting…":`Start ${c.label}`}</button>
        </div>
      </section>`}function P(o,p){o.some(s=>s.id===t.artifactLeadId)||(t.artifactLeadId=o.find(s=>k(s)?.active)?.id||o[0]?.id||"");const d=o.find(s=>s.id===t.artifactLeadId)||null,i=d?ae(d):{ready:!0,changelogs:[]},h=d?p.filter(s=>s.leadId===d.id).slice(0,20):[];return`
      <div class="te-split-2">
        <section class="te-panel">
          <div class="te-panel-head"><h2>Leads (${o.length})</h2></div>
          <div style="display:flex;flex-direction:column;gap:6px">
            ${o.map(s=>{const c=k(s);return`
                <button type="button" class="te-list-btn ${s.id===t.artifactLeadId?"on":""}" data-art-lead="${a(s.id)}">
                  <strong><span>${a(s.name)}</span>${c?.active?`<span class="te-pill good">/${a(c.kind)}</span>`:`<span class="te-pill">${a(M(s).word)}</span>`}</strong>
                  <small>${a([A(s),N(s.computerId)].filter(Boolean).join(" · "))}</small>
                </button>`}).join("")||'<p class="te-inst-sub">No leads on this hub yet.</p>'}
          </div>
        </section>

        <div style="display:flex;flex-direction:column;gap:16px">
          <section class="te-panel">
            <div class="te-panel-head" style="flex-wrap:wrap">
              <h2>${d?a(d.name):"Run history"}</h2>
              ${d?`<div style="display:flex;gap:6px;flex-wrap:wrap">
                <button type="button" class="ctl-btn" data-art-refresh="${a(d.id)}">Refresh</button>
                <a class="ctl-btn" href="#/changes">Full diffs</a>
                <button type="button" class="ctl-btn" data-res-chat="${a(d.id)}">Open chat</button>
              </div>`:""}
            </div>
            ${d?`
              <p class="te-inst-sub" style="margin:0 0 12px"><code style="font-family:var(--font-mono)">${a(d.workspace||"")}</code>${d.branch?` · ${a(d.branch)}`:""}</p>
              <div class="te-row-list">
                ${i.changelogs.slice(0,15).map(s=>`
                  <div class="te-row-item" style="flex-direction:column;align-items:stretch;gap:4px">
                    <div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap">
                      <strong>${a(s.title)}</strong>
                      <span class="te-pill">${a([s.at,Number.isFinite(s.elapsedSec)?B(s.elapsedSec):""].filter(Boolean).join(" · "))}</span>
                    </div>
                    <p>${a([s.model,s.toolSummary,s.files.length?`${s.files.length} file${s.files.length===1?"":"s"} touched`:""].filter(Boolean).join(" · "))}</p>
                    ${s.highlights.length?`<ul style="margin:4px 0 0;padding-left:18px;font-size:12.5px;color:var(--ink-2)">${s.highlights.slice(0,4).map(c=>`<li>${a(typeof c=="string"?c:c.text||"")}</li>`).join("")}</ul>`:""}
                  </div>`).join("")||`<p class="te-inst-sub">${a(i.problem||(i.ready?"No recorded turns for this lead yet.":"Reading turn history from the hub…"))}</p>`}
              </div>`:'<p class="te-inst-sub">Select a lead to inspect its turns and artifacts.</p>'}
          </section>

          ${h.length?`
            <section class="te-panel">
              <div class="te-panel-head"><h2>Workers dispatched (${h.length})</h2></div>
              <div class="te-row-list">
                ${h.map(s=>`
                  <div class="te-row-item">
                    <div>
                      <h3>${a(s.name)} <span class="te-pill ${s.status==="running"?"good":s.status==="failed"?"bad":""}">${a(s.word)}</span></h3>
                      <p>${a([s.model,s.computerName,s.summary].filter(Boolean).join(" · "))}</p>
                    </div>
                    ${s.elapsedSec?`<span class="te-pill">${a(B(s.elapsedSec))}</span>`:""}
                  </div>`).join("")}
              </div>
            </section>`:""}
        </div>
      </div>`}function F(){const o=C(),p=G(),i=z()?Y():[],h=o.filter(l=>k(l)?.active).length,s=o.filter(T).length,c=p.filter(l=>l.status==="running").length;return{html:`
      <div class="te-page-head">
        <div>
          <h1>Research</h1>
          <p class="te-page-lede">Autonomous hillclimbs, goal loops, monitors, experiment artifacts, and GPU runs on your TEHarness hub.</p>
        </div>
        <div class="te-seg-tabs" role="tablist">
          <button type="button" class="${t.tab==="runs"?"on":""}" data-res-tab="runs">Active runs (${h})</button>
          <button type="button" class="${t.tab==="launch"?"on":""}" data-res-tab="launch">Launch experiment</button>
          <button type="button" class="${t.tab==="artifacts"?"on":""}" data-res-tab="artifacts">Artifacts &amp; history</button>
        </div>
      </div>

      <div class="te-kpi-row">
        <div class="te-kpi-card"><div class="te-kpi-label">Autonomous runs</div><div class="te-kpi-val">${h}</div><div class="te-kpi-sub">Hillclimb · goal · monitor · schedule</div></div>
        <div class="te-kpi-card"><div class="te-kpi-label">Leads working</div><div class="te-kpi-val">${s} / ${o.length}</div><div class="te-kpi-sub">Live hub leads</div></div>
        <div class="te-kpi-card"><div class="te-kpi-label">Workers running</div><div class="te-kpi-val">${c}</div><div class="te-kpi-sub">${p.length} recent workers</div></div>
        <div class="te-kpi-card"><div class="te-kpi-label">Live GPUs</div><div class="te-kpi-val">${i.length}</div><div class="te-kpi-sub">Local · Colab · Rental · Cluster</div></div>
      </div>

      ${t.tab==="launch"?O(o):t.tab==="artifacts"?P(o,p):K(o,p,i)}`,wire:()=>{const l=(n,r,m)=>y.querySelectorAll(n).forEach(b=>b.addEventListener(r,x=>m(b,x)));l("[data-res-tab]","click",n=>{t.tab=n.dataset.resTab,u.now()}),l("[data-res-q]","input",n=>{t.query=n.value;const r=n.selectionStart;u.now();const m=y.querySelector("[data-res-q]");m&&(m.focus(),m.setSelectionRange(r,r))}),l("[data-res-spawn]","click",()=>X("spawn")),l("[data-res-chat]","click",n=>Z(n.dataset.resChat)),l("[data-res-inspect]","click",n=>{t.artifactLeadId=n.dataset.resInspect,t.tab="artifacts",u.now()}),l("[data-res-start-on]","click",n=>{t.launch.target=n.dataset.resStartOn,t.tab="launch",u.now()}),l("[data-run-cmd]","click",n=>{const r=o.find(b=>b.id===n.dataset.lead);if(!r)return;n.disabled=!0;const m=`${n.dataset.cmd} ${n.dataset.runCmd}`;j(()=>R(r,m),`${r.name}: ${m}`).then(()=>u.now())}),l("[data-art-lead]","click",n=>{t.artifactLeadId=n.dataset.artLead,u.now()}),l("[data-art-refresh]","click",n=>{J(`/api/leads/${n.dataset.artRefresh}/`),u.now()}),l("[data-rl-mode]","click",n=>{t.launch.mode=n.dataset.rlMode,u.now()}),l("[data-rl-field]","input",n=>{n.tagName!=="SELECT"&&(t.launch[n.dataset.rlField]=n.value)}),l("select[data-rl-field]","change",n=>{t.launch[n.dataset.rlField]=n.value,n.blur(),u.now()}),l("[data-rl-submit]","click",async()=>{const n=t.launch.objective.trim();if(!n){W("Enter a research objective first"),y.querySelector('[data-rl-field="objective"]')?.focus();return}const r=g.find(f=>f.id===t.launch.mode)||g[0],m=Number(t.launch.minutes)>0?`${Math.round(Number(t.launch.minutes))}m`:"",b=Number(t.launch.turns)>0?`${Math.round(Number(t.launch.turns))}t`:"",x=[r.cmd,m,b,n].filter(Boolean).join(" ");t.launch.busy=!0,u.now();try{let f=t.launch.target==="new"?null:o.find(w=>w.id===t.launch.target);if(!f){const w=q().filter($=>!$.route&&!$.off),D=w.find($=>$.key===t.launch.modelKey)||w[0],S=t.launch.computerId||"auto",L=await j(()=>Q({name:t.launch.name.trim()||`${r.label}: ${n.slice(0,42)}`,workspaceId:t.launch.workspaceId||E()?.defaultWorkspaceId,computerId:S,...S!=="auto"?{pinComputer:!0}:{},...D?.patch||{},...t.launch.effort?{effort:t.launch.effort}:{},mode:"ACT",fleetMode:E()?.fleetMode||"normal"})," ");if(!L)return;f=L.lead||C().find($=>$.id===L.leadId)||null}if(!f){W("Could not locate target lead");return}await j(()=>R(f,x),`${f.name}: started ${r.label}`)&&(t.launch.objective="",t.launch.name="",t.tab="runs")}finally{t.launch.busy=!1,u.now()}})}}}const u=U(y,F,{every:2e3});return{el:I,destroy:u.end}}export{ie as researchView};
