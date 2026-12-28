import{e as V,dY as F,d$ as Q,ea as _,eW as z,eA as G,aL as X,eD as Y,ev as Z,eX as J,eZ as O,e0 as a,eh as K,e_ as U,e4 as ee,aA as L,e2 as te,e6 as $,fn as ae,e$ as se,ed as le,eE as ie}from"./index-Cywef8kb.js";import"./vendor-markdown-IkDCUhEj.js";const de=[["all","All"],["needs","Needs you"],["tasks","Tasks & queues"],["rules","Rules & policy"]];function ce(){const x=V('<div class="view-pad"><div class="te-page-shell" data-ledger-shell></div></div>'),b=x.querySelector("[data-ledger-shell]"),i={tab:"all",query:""};function C(){const u=Q(),p=_(),f=z(),T=G(),q=X()?.activeLeadId||p[0]?.id||"",v=Y(q),r=Z("/api/settings",{maxAge:25e3})?.settings||null,S=p.map(e=>({lead:e,auto:J(e)})).filter(e=>e.auto?.active),c=p.filter(e=>(e.queue?.count||0)>0),j=c.reduce((e,t)=>e+(t.queue?.count||0),0),A=f.filter(e=>e.status==="running"),g=v.runtime?.hooks||[],k=g.filter(e=>e.enabled!==!1),m=v.runtime?.builtIn||[],d=v.runtime?.settings||null,h=i.query.trim().toLowerCase(),o=(...e)=>!h||e.some(t=>String(t||"").toLowerCase().includes(h)),y=u.filter(e=>o(e.lead,e.summary,e.kindWord,e.computer)),w=S.filter(e=>o(e.lead.name,e.auto.kind,e.auto.note,O(e.lead))),R=f.filter(e=>o(e.name,e.leadName,e.summary,e.model,e.computerName)).slice(0,30),N=g.filter(e=>o(e.name,e.event,e.matcher,e.action,e.body)),M=i.tab==="all"||i.tab==="needs",H=i.tab==="all"||i.tab==="tasks",I=i.tab==="all"||i.tab==="rules",B=M?`
      <section class="te-panel">
        <div class="te-panel-head" style="flex-wrap:wrap">
          <h2>Needs you — Approvals, Asks &amp; Parked (${y.length})</h2>
          <button type="button" class="ctl-btn" data-led-modal="away">While you were away</button>
        </div>
        <div class="te-row-list">
          ${y.map((e,t)=>`
            <div class="te-row-item" style="align-items:flex-start;flex-wrap:wrap">
              <div style="flex:1;min-width:220px">
                <h3>
                  ${a(e.lead)}
                  <span class="te-pill ${e.kind==="approval"?"warn":""}">${a(e.kindWord||e.kind)}</span>
                  ${e.computer?`<span class="te-pill">${a(e.computer)}</span>`:""}
                  ${e.at?`<span class="te-pill">${a(e.at)}</span>`:""}
                </h3>
                <p>${a(e.summary)}</p>
              </div>
              <div style="display:flex;gap:6px;flex-wrap:wrap">
                ${e.options.map(s=>`<button type="button" class="ctl-btn ${s==="Approve"?"armed":s==="Deny"?"danger":""}" data-led-ans="${t}" data-led-opt="${a(s)}">${a(s)}</button>`).join("")}
                <button type="button" class="ctl-btn" data-led-chat="${a(e.leadId)}">Open chat</button>
              </div>
            </div>`).join("")||`<p class="te-inst-sub">${h?"No matching items waiting for you.":"Nothing is waiting for your approval or answer right now."}</p>`}
        </div>
      </section>`:"",E=H?`
      <div class="te-grid-2">
        <section class="te-panel">
          <div class="te-panel-head" style="flex-wrap:wrap">
            <h2>Active automations &amp; queues (${w.length+c.length})</h2>
            <button type="button" class="ctl-btn" data-led-modal="automate:scheduler">+ Automate</button>
          </div>
          <div class="te-row-list">
            ${w.map(({lead:e,auto:t})=>`
              <div class="te-row-item" style="flex-wrap:wrap">
                <div style="flex:1;min-width:200px">
                  <h3>${a(e.name)} <span class="te-pill good">/${a(t.kind)}</span> ${t.paused?'<span class="te-pill warn">Paused</span>':""}</h3>
                  <p>${a(t.note||"Running autonomously")}</p>
                  <p style="margin-top:3px">${a([`Turn ${t.turn}${t.maxTurns?`/${t.maxTurns}`:""}`,t.next?`next ${K(t.next)}`:""].filter(Boolean).join(" · "))}</p>
                </div>
                <div style="display:flex;gap:6px;flex-wrap:wrap">
                  <button type="button" class="ctl-btn" data-led-auto="${a(e.id)}" data-cmd="${a(t.command)}" data-verb="${t.paused?"resume":"pause"}">${t.paused?"Resume":"Pause"}</button>
                  <button type="button" class="ctl-btn danger" data-led-auto="${a(e.id)}" data-cmd="${a(t.command)}" data-verb="${t.kind==="goal"?"clear":"stop"}">Stop</button>
                  <button type="button" class="ctl-btn" data-led-chat="${a(e.id)}">Chat</button>
                </div>
              </div>`).join("")}
            ${c.filter(e=>o(e.name,"queue")).map(e=>`
              <div class="te-row-item" style="flex-wrap:wrap">
                <div style="flex:1;min-width:200px">
                  <h3>${a(e.name)} <span class="te-pill">${e.queue.count} queued</span></h3>
                  <p>${a(`${U(e).word} · ${O(e)}`)}</p>
                </div>
                <div style="display:flex;gap:6px">
                  <button type="button" class="ctl-btn" data-led-queue="${a(e.id)}">Manage queue</button>
                  <button type="button" class="ctl-btn" data-led-chat="${a(e.id)}">Chat</button>
                </div>
              </div>`).join("")}
            ${w.length||c.length?"":`<p class="te-inst-sub">${h?"No matching automations or queues.":"No active automations or queued messages right now."}</p>`}
          </div>
        </section>

        <section class="te-panel">
          <div class="te-panel-head">
            <h2>Workers (${A.length} running · ${f.length} total)</h2>
            <a class="ctl-btn" href="#/offload">Offload &amp; Workers</a>
          </div>
          <div class="te-row-list">
            ${R.map(e=>`
              <div class="te-row-item" style="flex-wrap:wrap">
                <div style="flex:1;min-width:190px">
                  <h3>${a(e.name)} <span class="te-pill ${e.status==="running"?"good":e.status==="failed"?"bad":""}">${a(e.word)}</span></h3>
                  <p>${a([e.leadName,e.model,e.elapsedSec?ee(e.elapsedSec):""].filter(Boolean).join(" · "))}</p>
                  ${e.summary?`<p style="margin-top:2px">${a(e.summary.slice(0,140))}</p>`:""}
                </div>
                <div style="display:flex;gap:6px">
                  ${e.status==="running"?`<button type="button" class="ctl-btn danger" data-led-stop-w="${a(e.id)}" data-led-of="${a(e.leadId)}">Stop</button>`:""}
                  <button type="button" class="ctl-btn" data-led-chat="${a(e.leadId)}">Lead</button>
                </div>
              </div>`).join("")||'<p class="te-inst-sub">No workers recorded.</p>'}
          </div>
        </section>
      </div>`:"",D=I?`
      <div class="te-grid-2">
        <section class="te-panel">
          <div class="te-panel-head" style="flex-wrap:wrap">
            <h2>Runtime hooks &amp; rules (${k.length} active)</h2>
            <div style="display:flex;gap:6px;flex-wrap:wrap">
              <button type="button" class="ctl-btn" data-led-modal="agents-md">Edit AGENTS.md</button>
              <a class="ctl-btn" href="#/builder">Open Builder</a>
            </div>
          </div>
          <div class="te-row-list">
            ${d?`
              <div class="te-row-item">
                <div><h3>Finish check</h3><p>Routes unfinished work back to the agent before closing out.</p></div>
                <span class="te-pill ${d.finishCheck?.enabled?"good":""}">${d.finishCheck?.enabled?"On":"Off"}</span>
              </div>
              <div class="te-row-item">
                <div><h3>Runtime policy</h3><p>${d.policy?.enabled?`Auto-continues after stop/timeout · wakes on asks after ${d.policy.askMinutes} min`:"Disabled"}</p></div>
                <span class="te-pill ${d.policy?.enabled?"good":""}">${d.policy?.enabled?"On":"Off"}</span>
              </div>`:""}
            ${N.map(e=>`
              <div class="te-row-item" style="flex-wrap:wrap">
                <div style="flex:1;min-width:200px">
                  <h3>${a(e.name||e.body?.slice(0,60)||"Hook")} <span class="te-pill">${a(e.event)}</span></h3>
                  <p>${a(`${e.action}${e.matcher&&e.matcher!=="*"?` · ${e.matcher}`:""} · ${e.scope==="*"?"everywhere":"workspace"}`)}</p>
                </div>
                <button type="button" class="ctl-btn ${e.enabled!==!1?"armed":""}" data-led-hook="${a(e.id)}">${e.enabled!==!1?"On":"Off"}</button>
              </div>`).join("")}
            ${m.filter(e=>o(e.label,e.event)).map(e=>`
              <div class="te-row-item">
                <div><h3>${a(e.label)} <span class="te-pill">Built-in</span></h3><p>${a(e.event)}</p></div>
                <span class="te-pill good">Always on</span>
              </div>`).join("")}
            ${!d&&!N.length&&!m.length?`<p class="te-inst-sub">${a(v.problem||"Reading runtime rules from the hub…")}</p>`:""}
          </div>
        </section>

        <section class="te-panel">
          <div class="te-panel-head" style="flex-wrap:wrap">
            <h2>Hub permissions &amp; workspaces</h2>
            <div style="display:flex;gap:6px;flex-wrap:wrap">
              <button type="button" class="ctl-btn" data-led-modal="workspaces">Workspaces</button>
              <a class="ctl-btn" href="#/settings">Settings</a>
            </div>
          </div>
          <div class="te-row-list">
            ${r?`
              <div class="te-row-item"><div><h3>Work-mode permission</h3><p>What leads in Work mode may do before asking.</p></div><span class="te-pill">${a(r.actPermission||"full")}</span></div>
              <div class="te-row-item"><div><h3>Default Fleet mode</h3><p>Helper parallelism for new leads.</p></div><span class="te-pill">${a(r.fleetMode||"off")}</span></div>
              <div class="te-row-item"><div><h3>Concurrency limit</h3><p>Maximum simultaneous CLI agents on this hub.</p></div><span class="te-pill">${a(r.maxConcurrentClis??"–")}</span></div>
              <div class="te-row-item"><div><h3>MicroVM isolation</h3><p>Hardware-isolated containers for protected workspaces.</p></div><span class="te-pill ${r.microVmMode?"good":""}">${r.microVmMode?"On":"Off"}</span></div>
            `:'<p class="te-inst-sub">Reading hub settings…</p>'}
            ${T.filter(e=>o(e.name,e.path,e.isolationTier)).map(e=>`
              <div class="te-row-item">
                <div>
                  <h3>${a(e.name)} <span class="te-pill ${e.isolation!=="standard"?"good":""}">${a(e.isolationTier)}</span></h3>
                  <p><code style="font-family:var(--font-mono);font-size:11.5px">${a(e.path)}</code> · Vault: ${a(e.vaultScope)}</p>
                </div>
                <span class="te-pill">${e.leads} lead${e.leads===1?"":"s"}</span>
              </div>`).join("")}
          </div>
        </section>
      </div>`:"";return{html:`
      <div class="te-page-head">
        <div>
          <h1>Ledger</h1>
          <p class="te-page-lede">Live approvals, open asks, active autonomous tasks, queues, and standing runtime rules from your TEHarness hub.</p>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
          <input type="search" data-led-q value="${a(i.query)}" placeholder="Search approvals, tasks, rules…" style="height:32px;padding:0 10px;border:1px solid var(--border-field,var(--line-2));border-radius:4px;background:var(--surface-raised,var(--sheet));color:var(--ink);font:500 12.5px var(--font-ui);min-width:210px">
          <div class="te-seg-tabs" role="tablist">
            ${de.map(([e,t])=>`<button type="button" class="${i.tab===e?"on":""}" data-led-tab="${e}">${a(t)}${e==="needs"&&u.length?` (${u.length})`:""}</button>`).join("")}
          </div>
        </div>
      </div>

      <div class="te-kpi-row">
        <div class="te-kpi-card"><div class="te-kpi-label">Needs you</div><div class="te-kpi-val">${u.length}</div><div class="te-kpi-sub">Approvals · asks · parked turns</div></div>
        <div class="te-kpi-card"><div class="te-kpi-label">Autonomous tasks</div><div class="te-kpi-val">${S.length}</div><div class="te-kpi-sub">${A.length} workers running now</div></div>
        <div class="te-kpi-card"><div class="te-kpi-label">Queued prompts</div><div class="te-kpi-val">${j}</div><div class="te-kpi-sub">Across ${c.length} lead${c.length===1?"":"s"}</div></div>
        <div class="te-kpi-card"><div class="te-kpi-label">Runtime rules</div><div class="te-kpi-val">${k.length+m.length}</div><div class="te-kpi-sub">${k.length} hooks · ${m.length} built-in</div></div>
      </div>

      ${B}
      ${E}
      ${D}`,wire:()=>{const e=(t,s,l)=>b.querySelectorAll(t).forEach(W=>W.addEventListener(s,P=>l(W,P)));e("[data-led-tab]","click",t=>{i.tab=t.dataset.ledTab,n.now()}),e("[data-led-q]","input",t=>{i.query=t.value;const s=t.selectionStart;n.now();const l=b.querySelector("[data-led-q]");l&&(l.focus(),l.setSelectionRange(s,s))}),e("[data-led-modal]","click",t=>L(t.dataset.ledModal)),e("[data-led-chat]","click",t=>te(t.dataset.ledChat)),e("[data-led-queue]","click",t=>{const s=p.find(l=>l.id===t.dataset.ledQueue);s&&L("queue",{lead:s})}),e("[data-led-ans]","click",t=>{const s=y[Number(t.dataset.ledAns)];s&&(t.disabled=!0,$(()=>ae(s,t.dataset.ledOpt),`${s.lead}: ${t.dataset.ledOpt}`).then(()=>n.now()))}),e("[data-led-auto]","click",t=>{const s=p.find(l=>l.id===t.dataset.ledAuto);s&&(t.disabled=!0,$(()=>se(s,`${t.dataset.cmd} ${t.dataset.verb}`),`${s.name}: ${t.dataset.cmd} ${t.dataset.verb}`).then(()=>n.now()))}),e("[data-led-stop-w]","click",t=>{const s=p.find(l=>l.id===t.dataset.ledOf);s&&(t.disabled=!0,$(()=>le(s,{id:t.dataset.ledStopW}),"Stopping worker").then(()=>n.now()))}),e("[data-led-hook]","click",t=>{const s=g.find(l=>String(l.id)===t.dataset.ledHook);s&&(t.disabled=!0,$(()=>ie("hooks",{hook:{...s,everywhere:s.scope==="*",enabled:s.enabled===!1},leadId:q||null}),"Hook updated").then(()=>n.now()))})}}}const n=F(b,C,{every:2e3});return{el:x,destroy:n.end}}export{ce as ledgerView};
