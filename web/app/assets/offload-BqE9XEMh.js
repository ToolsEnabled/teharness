import{e as F,dY as P,e9 as I,ca as W,ea as k,e0 as s,eb as m,e6 as f,ec as A,e2 as C,ed as G,e5 as T,e4 as E,ee as U,ef as j}from"./index-D6UMV_xT.js";import"./vendor-markdown-IkDCUhEj.js";const $=[{id:"off",label:"Off",desc:"Every turn stays on your subscriptions"},{id:"saver",label:"Quota Saver",desc:"Moves as much work as it can off your subscriptions"},{id:"auto",label:"Auto",desc:"Moves work when it is safe to check"},{id:"frontier",label:"Max Frontier",desc:"Keeps work on frontier models and moves only bulk reading"}],g=i=>`$${Number(i||0).toFixed(2)}`,u=(i,c=2)=>Number.isFinite(i)?i.toFixed(c):"–";function K(){const i=F('<div class="view-pad"><div class="te-page-shell" data-offload-shell></div></div>'),c=i.querySelector("[data-offload-shell]"),o={tab:"tx",leadFilter:"all",leadId:null,targetComputerId:"auto",workerPrompt:""};function y(){const a=I(),w=W().filter(t=>t.role==="work"&&t.kind!=="gpu"),h=k(),p=a.saved||{},x=a.workers.filter(t=>t.status==="running").length,S=a.txUnits.filter(t=>t.state==="AWAKE").length,b=["all",...Array.from(new Set(a.workers.map(t=>t.leadName)))];b.includes(o.leadFilter)||(o.leadFilter="all");const O=a.workers.filter(t=>o.leadFilter==="all"||t.leadName===o.leadFilter).slice(0,120);return{html:`
      <div class="te-page-head">
        <div>
          <h1>Offload &amp; Workers</h1>
          <p class="te-page-lede">The workers of every lead, and when their work may move from your subscriptions to a GPU.</p>
        </div>
        <div class="te-seg-tabs" role="tablist">
          <button type="button" class="${o.tab==="tx"?"on":""}" data-of-tab="tx">t(x) and offload</button>
          <button type="button" class="${o.tab==="workers"?"on":""}" data-of-tab="workers">Workers (${a.workers.length})</button>
        </div>
      </div>

      <div class="te-kpi-row">
        <div class="te-kpi-card"><div class="te-kpi-label">Saved today</div><div class="te-kpi-val">${a.saved?g(p.dollarsSavedToday):"–"}</div><div class="te-kpi-sub">${a.saved?`${g(p.dollarsSavedTotal)} in total`:"Reading from the hub…"}</div></div>
        <div class="te-kpi-card"><div class="te-kpi-label">Moved to a GPU today</div><div class="te-kpi-val">${a.saved?`${p.todayOffloadedContracts||0} of ${p.todayTotalContracts||0}`:"–"}</div><div class="te-kpi-sub">Worker jobs</div></div>
        <div class="te-kpi-card"><div class="te-kpi-label">Quota reach</div><div class="te-kpi-val">${a.saved?`${u(p.quotaMultiplierX)}×`:"–"}</div><div class="te-kpi-sub">1.00× means nothing was moved</div></div>
        <div class="te-kpi-card"><div class="te-kpi-label">Workers running</div><div class="te-kpi-val">${x}</div><div class="te-kpi-sub">${a.workers.length} in the list</div></div>
      </div>

      ${o.tab==="tx"?`
        <div class="te-grid-2">
          <section class="te-panel">
            <div class="te-panel-head">
              <h2>t(x) units</h2>
              <span class="te-pill">${S} of ${a.txUnits.length} awake</span>
            </div>
            <div class="te-row-list">
              ${a.txUnits.map(t=>{const l=t.state==="AWAKE";return`
                  <div class="te-row-item" style="flex-direction:column;align-items:stretch;gap:6px">
                    <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap">
                      <div>
                        <strong style="font-family:var(--font-mono);font-size:13px">${s(t.name)}</strong>
                        <span class="te-pill ${l?"good":""}" style="margin-left:6px">${s(t.state)}</span>
                      </div>
                      <div style="display:flex;align-items:center;gap:8px">
                        <span class="te-inst-sub" style="font-family:var(--font-mono)">now ${u(t.a_u)} · sleeps below ${u(t.t_sleep)}, wakes above ${u(t.t_wake)}${t.savedK?` · ${Math.round(t.savedK)}K tokens saved`:""}</span>
                      </div>
                    </div>
                    <div class="te-hyst-track" title="${s(t.note)}">
                      <div class="te-hyst-band" style="--sleep:${t.t_sleep*100}%;--wake:${t.t_wake*100}%"></div>
                      <div class="te-hyst-wake" style="--wake:${t.t_wake*100}%"></div>
                      <div class="te-hyst-dot" style="--val:${t.a_u*100}%;--dot-color:${l?"var(--s-good)":"var(--ink-3)"}"></div>
                    </div>
                  </div>`}).join("")||'<p class="te-inst-sub">The hub has no t(x) units.</p>'}
            </div>
          </section>

          <aside class="te-panel" style="display:flex;flex-direction:column;gap:14px">
            <div class="te-panel-head" style="margin-bottom:0"><h2>When work may move</h2></div>
            <div class="te-opt-grid" style="grid-template-columns:repeat(2,minmax(0,1fr))">
              ${$.map(t=>`
                <button type="button" class="te-opt-btn ${a.txPreset===t.id?"on":""}" data-tx-preset="${t.id}">
                  <strong><span>${s(t.label)}</span></strong>
                  <small>${s(t.desc)}</small>
                </button>`).join("")}
            </div>

            <div class="te-field">
              <label>Risk</label>
              <select data-tx-risk>
                ${[["standard","Standard"],["high-stakes","High stakes: keep the work on frontier models"]].map(([t,l])=>`<option value="${t}" ${a.txRisk===t?"selected":""}>${l}</option>`).join("")}
              </select>
            </div>

            <div class="te-row-item" style="padding:10px 0;border-top:1px solid var(--line)">
              <div>
                <h3>Local GPU offload</h3>
                <p>${a.slots?.totalSlots?`Workers may use your GPU. ${a.slots.openSlots} of ${a.slots.totalSlots} slots are open.`:"Workers may use your GPU when one is running."}</p>
              </div>
              <button type="button" class="ctl-btn ${a.localGpuOffload?"armed":""}" data-tx-gpu>${a.localGpuOffload?"ON":"OFF"}</button>
            </div>
            <div class="te-row-item" style="padding:10px 0;border-top:1px solid var(--line)">
              <div>
                <h3>TECI API</h3>
                <p>Free hosted model for jobs that can be checked.</p>
              </div>
              <button type="button" class="ctl-btn ${a.teciOn?"armed":""}" data-tx-teci>${a.teciOn?"ON":"OFF"}</button>
            </div>
            <div><a class="ctl-btn" href="#/instances">Manage GPUs</a></div>
          </aside>
        </div>`:`
        <section class="te-panel">
          <div class="te-panel-head" style="flex-wrap:wrap">
            <h2>Start a worker</h2>
          </div>
          <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center">
            <select data-wk-lead aria-label="Lead" style="height:34px;padding:0 10px;border:1px solid var(--border-field,var(--line-2));border-radius:4px;background:var(--surface-raised,var(--sheet));color:var(--ink);font:500 12.5px var(--font-ui)">
              ${h.map(t=>`<option value="${s(t.id)}" ${t.id===o.leadId?"selected":""}>For ${s(t.name)}</option>`).join("")}
            </select>
            <select data-wk-comp aria-label="Computer" style="height:34px;padding:0 10px;border:1px solid var(--border-field,var(--line-2));border-radius:4px;background:var(--surface-raised,var(--sheet));color:var(--ink);font:500 12.5px var(--font-ui)">
              <option value="auto">Any free computer</option>
              ${w.map(t=>`<option value="${s(t.id)}" ${t.id===o.targetComputerId?"selected":""}>${s(t.label)}</option>`).join("")}
            </select>
            <input type="text" data-wk-task placeholder="What should the worker do?" value="${s(o.workerPrompt)}" style="flex:1;min-width:240px;height:34px;padding:0 10px;border:1px solid var(--border-field,var(--line-2));border-radius:4px;background:var(--surface-raised,var(--sheet));color:var(--ink);font:500 12.5px var(--font-ui)">
            <button type="button" class="te-primary-btn" data-wk-dispatch>Start worker</button>
          </div>
        </section>

        <section class="te-panel">
          <div class="te-panel-head" style="flex-wrap:wrap">
            <h2>Workers</h2>
            <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
              <span class="te-inst-sub">Lead:</span>
              <div class="te-seg-tabs">
                ${b.map(t=>`<button type="button" class="${o.leadFilter===t?"on":""}" data-wk-filter="${s(t)}">${s(t==="all"?"All leads":t)}</button>`).join("")}
              </div>
            </div>
          </div>
          <div class="te-table-wrap">
            <table class="te-table">
              <thead>
                <tr><th>Worker</th><th>Lead</th><th>Computer</th><th>Model</th><th>Checks</th><th>Status</th><th>Job</th><th></th></tr>
              </thead>
              <tbody>
                ${O.map(t=>{const l=t.checks.filter(e=>e.pass).length;return`
                  <tr>
                    <td><strong style="font-size:12.5px">${s(t.name)}</strong>${t.role?`<br><small style="color:var(--ink-3)">${s(t.role)}</small>`:""}</td>
                    <td><button type="button" class="ctl-btn" data-wk-open="${s(t.leadId)}">${s(t.leadName)}</button></td>
                    <td>${s(t.computerName)}</td>
                    <td>${s(t.model)}</td>
                    <td>${t.checks.length?`<span class="te-pill ${l===t.checks.length?"good":""}">${l} of ${t.checks.length}</span>`:""}</td>
                    <td><span class="te-pill ${t.status==="running"?"good":t.status==="failed"?"bad":""}">${s(t.word)}${t.elapsedSec?` · ${E(t.elapsedSec)}`:""}</span></td>
                    <td style="color:var(--ink-2)">${s(t.summary)}</td>
                    <td>${t.status==="running"?`<button type="button" class="ctl-btn danger" data-wk-stop="${s(t.id)}" data-wk-of="${s(t.leadId)}">Stop</button>`:""}</td>
                  </tr>`}).join("")||'<tr><td colspan="8" class="te-inst-sub">No workers right now.</td></tr>'}
              </tbody>
            </table>
          </div>
        </section>`}`,wire:()=>{const t=(e,d,v)=>c.querySelectorAll(e).forEach(n=>n.addEventListener(d,()=>v(n))),l=(e,d)=>void f(e,d).then(()=>{T("/api/offload/status"),r.now()});o.leadId||=h[0]?.id||null,t("[data-of-tab]","click",e=>{o.tab=e.dataset.ofTab,r.now()}),t("[data-tx-preset]","click",e=>l(()=>m({preset:e.dataset.txPreset,manualOverrideEnabled:!1}),`t(x) is on ${$.find(d=>d.id===e.dataset.txPreset).label}`)),t("[data-tx-risk]","change",e=>{e.blur(),l(()=>m({riskContext:e.value})," ")}),t("[data-tx-gpu]","click",()=>l(()=>U(!a.localGpuOffload),a.localGpuOffload?"Workers stay on your subscriptions":"Workers may use your GPU")),t("[data-tx-teci]","click",()=>l(()=>j({offloadMode:a.teciOn?a.localGpuOffload?"local-gpu":"frontier-only":"auto",teciApiEnabled:!a.teciOn}),a.teciOn?"TECI API is off":"TECI API is on")),t("[data-wk-lead]","change",e=>{o.leadId=e.value}),t("[data-wk-comp]","change",e=>{o.targetComputerId=e.value}),t("[data-wk-task]","input",e=>{o.workerPrompt=e.value}),t("[data-wk-dispatch]","click",e=>{const d=o.workerPrompt.trim(),v=k().find(n=>n.id===o.leadId);if(!d||!v){c.querySelector("[data-wk-task]").focus();return}e.disabled=!0,f(()=>A(v,{task:d,computerId:o.targetComputerId}),`Started a worker for ${v.name}`).then(n=>{n&&(o.workerPrompt=""),r.now()})}),t("[data-wk-filter]","click",e=>{o.leadFilter=e.dataset.wkFilter,r.now()}),t("[data-wk-open]","click",e=>C(e.dataset.wkOpen)),t("[data-wk-stop]","click",e=>{e.disabled=!0,f(()=>G(k().find(d=>d.id===e.dataset.wkOf),{id:e.dataset.wkStop}),"Stopping the worker").then(()=>r.now())})}}}const r=P(c,y,{every:1500});return{el:i,destroy:r.end}}export{K as offloadView};
