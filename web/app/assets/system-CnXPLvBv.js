import{e as N,dY as M,ca as T,eg as j,ea as I,C as S,e0 as s,eh as W,aA as U,ei as O,ej as V,e6 as G,ek as q,e5 as z,el as B,em as F,en as Y,eo as J,aL as C,ep as _,eq as A}from"./index-Cywef8kb.js";import"./vendor-markdown-IkDCUhEj.js";const x=(i,h="")=>i==null?"–":`${i}${h}`,P=i=>i==="healthy"||i==="ok"?"good":i==="degraded"||i==="alerting"?"warn":"";function tt(){const i=N('<div class="view-pad"><div class="te-page-shell" data-system-shell></div></div>'),h=i.querySelector("[data-system-shell]");let p=null,k=null;function R(){const w=T().filter(t=>t.kind!=="gpu"&&t.kind!=="hpc"),l=j(),{doctor:d,passkeys:L,voice:u,connect:m}=l,D=l.needsYou.items.length,v=I(),y=v.filter(t=>t.screenControlEnabled),c=l.pairing||k,E=t=>L?.devices?.find(o=>t.ids.includes(o.id));return v.some(t=>t.id===p)||(p=v[0]?.id||null),{html:`
      <div class="te-page-head">
        <div>
          <h1>System</h1>
          <p class="te-page-lede">Your computers and their limits, the Doctor, compute servers, voice and screen control.</p>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button type="button" class="ctl-btn" data-sys-open="away">While you were away</button>
          <button type="button" class="ctl-btn" data-sys-open="needs">Needs you (${D})</button>
          <button type="button" class="ctl-btn" data-sys-open="board">Shared board</button>
          <button type="button" class="ctl-btn" data-sys-open="accounts">Accounts</button>
        </div>
      </div>

      <section class="te-panel">
        <div class="te-panel-head">
          <h2>Computers and limits</h2>
          <span class="te-pill good">${w.filter(t=>t.status==="online").length} of ${w.length} online</span>
        </div>
        <div class="te-table-wrap">
          <table class="te-table">
            <thead>
              <tr><th>Computer</th><th>CPU</th><th>Load per core</th><th>Agents at once</th><th>Memory</th><th>Work and passkey</th></tr>
            </thead>
            <tbody>
              ${w.map(t=>{const o=E(t);return`
                <tr>
                  <td>
                    <div style="display:flex;align-items:center;gap:8px">
                      <span class="te-tab-icon" data-kind="${s(t.kind)}">${S[t.kind]||S.local}</span>
                      <div><strong>${s(t.label)}</strong><br><small style="color:var(--ink-3)">${s(t.subtitle)}</small></div>
                    </div>
                  </td>
                  <td style="min-width:150px">${t.cpuPercent===null?"–":`
                    <div style="display:flex;justify-content:space-between;font-size:11.5px;font-family:var(--font-mono);margin-bottom:3px"><span>${t.cpuPercent}%</span>${t.cpuLimit===null?"":`<span style="color:var(--ink-3)">limit ${t.cpuLimit}%</span>`}</div>
                    <div class="te-meter"><i style="--pct:${Math.min(100,t.cpuPercent)}%;--meter-color:${t.cpuLimit!==null&&t.cpuPercent>t.cpuLimit?"var(--s-serious)":"var(--c-coordinator)"}"></i></div>`}
                  </td>
                  <td style="font-family:var(--font-mono)">${x(t.loadPerCpu)}</td>
                  <td>${t.clisLimit===null?"–":`
                    <div style="display:flex;align-items:center;gap:6px">
                      <span style="font-family:var(--font-mono);min-width:44px">${x(t.clisUsed)} / ${t.clisLimit}</span>
                      <button type="button" class="ctl-btn" style="min-height:24px;padding:0 7px" data-cli="${s(t.id)}" data-step="-1" aria-label="Lower the limit">−</button>
                      <button type="button" class="ctl-btn" style="min-height:24px;padding:0 7px" data-cli="${s(t.id)}" data-step="1" aria-label="Raise the limit">+</button>
                    </div>`}
                  </td>
                  <td style="font-family:var(--font-mono)">${t.ramTotalGb===null?"–":`${x(t.ramUsedGb)} / ${t.ramTotalGb} GB`}</td>
                  <td>
                    <div style="display:flex;gap:6px;flex-wrap:wrap">
                      <button type="button" class="ctl-btn ${t.role==="viewer"?"":"armed"}" style="min-height:26px" data-role-tog="${s(t.id)}" ${t.canChangeRole?"":"disabled"}>${t.role==="viewer"?"Viewer only":"Runs work"}</button>
                      ${o?.canBeTarget?`<button type="button" class="ctl-btn ${o.effectiveTargetEnabled?"armed":""}" style="min-height:26px" data-pk-tog="${s(o.id)}" data-on="${o.effectiveTargetEnabled?1:""}">Passkey ${o.effectiveTargetEnabled?"on":"off"}</button>`:o?.isSource?'<span class="te-pill good">Holds the passkey</span>':""}
                    </div>
                  </td>
                </tr>`}).join("")}
            </tbody>
          </table>
        </div>
      </section>

      <div class="te-grid-2">
        <section class="te-panel">
          <div class="te-panel-head">
            <h2>Doctor</h2>
            <span class="te-pill ${l.doctorPaused?"warn":d?P(d.state)||"good":""}">${l.doctorPaused?"Paused":d?d.busy?"Working":d.state==="alerting"?"Found something":"Watching":"Reading…"}</span>
          </div>
          ${d?`
          <div class="te-field" style="margin-bottom:12px">
            <label>Model of the Doctor</label>
            <select data-doc-model ${(d.availableTargets||[]).length?"":"disabled"}>
              ${(()=>{const t=d.availableTargets||[];if(!t.length)return`<option value="" selected>${s(l.doctorModel||"Automatic (hub default)")}</option>`;const o=d.targetId||d.activeRoute?.targetId||t[0]?.id||"",f=t.some(n=>n.ready!==!1);return t.map(n=>{const g=n.id===o,e=n.ready===!1&&!g&&n.id!=="auto"&&f,a=n.label||n.model||n.id||"Automatic (hub default)";return`<option value="${s(n.id)}" ${g?"selected":""} ${e?"disabled":""}>${s(a)}</option>`}).join("")})()}
            </select>
          </div>
          <div class="te-row-list">
            ${(d.doctors||[]).map(t=>`
              <div class="te-row-item">
                <div><h3>${s(t.name||t.shortName)}</h3><p>${s(t.lastSummary||t.description)}</p></div>
                <span class="te-pill ${P(t.status)}">${s(t.enabled===!1?"off":t.status)}</span>
              </div>`).join("")}
          </div>`:'<p class="te-inst-sub">Reading from the hub…</p>'}
          <div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:12px">
            <button type="button" class="te-primary-btn" data-doc-act="diagnose">Check now</button>
            <button type="button" class="ctl-btn" data-doc-act="wake">Wake the Doctor</button>
            <button type="button" class="ctl-btn" data-doc-act="escalate">Wake with a stronger model</button>
            <button type="button" class="ctl-btn" data-doc-act="cooldown">Clear cooldowns</button>
            <button type="button" class="ctl-btn ${l.doctorAutoHeal?"armed":""}" data-doc-act="autoheal">Fix problems by itself: ${l.doctorAutoHeal?"on":"off"}</button>
            <button type="button" class="ctl-btn" data-doc-act="pause">${l.doctorPaused?"Resume":"Pause"}</button>
          </div>
          <div style="margin-top:14px;padding-top:12px;border-top:1px solid var(--line)">
            <div class="te-eyebrow">Journal</div>
            <div style="display:flex;flex-direction:column;gap:6px;margin-top:6px">
              ${l.doctorJournal.map(t=>`<div style="font-size:12.5px;color:var(--ink-2)"><span class="te-pill" style="margin-right:6px">${s(t.at)}</span><strong>${s(t.role)}:</strong> ${s(t.msg)}</div>`).join("")||'<p class="te-inst-sub">Nothing yet.</p>'}
            </div>
          </div>
        </section>

        <div style="display:flex;flex-direction:column;gap:18px">
          <section class="te-panel">
            <div class="te-panel-head">
              <h2>TEConnect and compute servers</h2>
              <button type="button" class="ctl-btn ${m?.enabled?"armed":""}" data-relay-tog ${m?"":"disabled"}>Relay ${m?.enabled?"on":"off"}</button>
            </div>
            <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 12px;border-radius:4px;background:var(--surface-sunken,var(--bg-2));border:1px solid var(--border-hairline,var(--line));margin-bottom:12px;flex-wrap:wrap">
              <div>
                <div class="te-eyebrow" style="margin-bottom:2px">Connect another computer</div>
                ${c?.code&&c.state!=="expired"?`<strong style="font-family:var(--font-mono);font-size:15px">${s(c.code)}</strong>${c.state==="waiting"?` <span class="te-inst-sub">ends ${s(W(new Date(c.expiresAtMs).toISOString()))}</span>`:c.message?` <span class="te-inst-sub">${s(c.message)}</span>`:""}`:'<span class="te-inst-sub">Make a code, then enter it on the other computer.</span>'}
                ${c?.approveUrl&&c.state==="waiting"?`<div class="te-inst-sub">${s(c.approveUrl)}</div>`:""}
              </div>
              <button type="button" class="ctl-btn" data-pair-new>New code</button>
            </div>
            <div class="te-row-list">
              ${l.computeServers.map(t=>`
                <div class="te-row-item">
                  <div>
                    <h3>${s(t.name)} <span class="te-pill ${t.status==="on"?"good":t.status==="error"?"bad":""}">${s(t.status)}</span></h3>
                    <p>${s([t.hardware,t.billingHint,t.lastError].filter(Boolean).join(" · "))}</p>
                  </div>
                  ${t.alwaysOn?'<span class="te-pill">Always on</span>':`<button type="button" class="ctl-btn ${t.status==="on"?"armed":""}" data-srv-tog="${s(t.id)}">${t.status==="on"||t.status==="starting"?"Turn off":"Turn on"}</button>`}
                </div>`).join("")||'<p class="te-inst-sub">No compute servers.</p>'}
            </div>
          </section>

          <section class="te-panel">
            <div class="te-panel-head">
              <h2>Voice and screen control</h2>
            </div>
            <div class="te-row-list">
              <div class="te-row-item">
                <div>
                  <h3>Voice</h3>
                  <p>${u?s(u.ready?`Ready on this computer${u.sttModel?` · ${u.sttModel}`:""}${u.voice?` · ${u.voice}`:""}. Talk to a lead with /voice in the terminal.`:"Not set up yet. It runs on the CPU of the hub computer."):"Reading from the hub…"}</p>
                </div>
                ${u&&!u.ready?'<button type="button" class="ctl-btn" data-voice-setup>Set up</button>':""}
              </div>
              <div class="te-row-item" style="align-items:flex-start;flex-wrap:wrap">
                <div style="flex:1;min-width:210px">
                  <h3>Screen control</h3>
                  <p>${y.length?`Allowed for ${s(y.map(t=>t.name).join(", "))}.`:"No lead may use the mouse and keyboard."}</p>
                </div>
                <div style="display:flex;gap:6px;flex-wrap:wrap">
                  <select data-sc-lead aria-label="Lead" style="height:30px;max-width:180px">${v.map(t=>`<option value="${s(t.id)}" ${t.id===p?"selected":""}>${s(t.name)}</option>`).join("")}</select>
                  <button type="button" class="ctl-btn ${y.some(t=>t.id===p)?"armed":""}" data-sc-tog>${y.some(t=>t.id===p)?"Take away":"Allow"}</button>
                  <button type="button" class="ctl-btn danger" data-sc-estop>Stop all</button>
                </div>
              </div>
            </div>
          </section>
        </div>
      </div>`,wire:()=>{const t=(e,a,r)=>h.querySelectorAll(e).forEach(b=>b.addEventListener(a,()=>r(b))),o=(e,a,r=" ")=>{e.disabled=!0,G(a,r).then(()=>$.now())},f=e=>T().find(a=>a.id===e),n=(e,a,r,b)=>o(e,()=>q(a,r).then(H=>(z("/api/doctor"),H)),b);t("[data-sys-open]","click",e=>U(e.dataset.sysOpen)),t("[data-cli]","click",e=>{const a=f(e.dataset.cli);o(e,()=>B(a,Math.max(1,a.clisLimit+Number(e.dataset.step))))}),t("[data-role-tog]","click",e=>{const a=f(e.dataset.roleTog);o(e,()=>O(a,a.role==="viewer"),`${a.label} ${a.role==="viewer"?"runs work now":"is viewer only now"}`)}),t("[data-pk-tog]","click",e=>o(e,()=>F(e.dataset.pkTog,!e.dataset.on))),t("[data-doc-model]","change",e=>{e.blur(),e.value&&n(e,"policy",{targetId:e.value}," ")}),t("[data-doc-act]","click",e=>({diagnose:()=>n(e,"diagnose",{reason:"Asked from the TEHarness window"},a=>a.summary||"The Doctor is checking"),wake:()=>n(e,"wake",{reason:"Asked from the TEHarness window"},"The Doctor is awake"),escalate:()=>n(e,"wake",{reason:"Asked from the TEHarness window",escalate:!0,role:"lead-doctor"},"The Doctor is awake with a stronger model"),cooldown:()=>n(e,"clear-cooldowns",{},"Cooldowns cleared"),autoheal:()=>n(e,"policy",{autoHeal:!l.doctorAutoHeal}," "),pause:()=>n(e,"policy",{enabled:l.doctorPaused},l.doctorPaused?"The Doctor is back":"The Doctor is paused")})[e.dataset.docAct]()),t("[data-relay-tog]","click",e=>o(e,()=>V(!m.enabled),m.enabled?"Relay is off":"Relay is on")),t("[data-pair-new]","click",e=>o(e,async()=>{const a=await Y();return k=a.pairing,a})),t("[data-srv-tog]","click",e=>{const a=l.computeServers.find(b=>b.id===e.dataset.srvTog),r=a.status==="on"||a.status==="starting";!r&&!globalThis.confirm(`Turn ${a.name} on?${a.billingRate||a.billingHint?`

${a.billingRate||a.billingHint}`:""}`)||o(e,()=>J(a,!r,C()?.activeWorkspaceId||C()?.defaultWorkspaceId),b=>b.note||`${a.name} is ${r?"off":"starting"}`)}),t("[data-voice-setup]","click",e=>o(e,_,"Setting up voice")),t("[data-sc-lead]","change",e=>{p=e.value,e.blur(),$.now()});const g=()=>v.find(e=>e.id===p);t("[data-sc-tog]","click",e=>o(e,()=>A(g(),y.some(a=>a.id===p)?"revoke session":"grant session"))),t("[data-sc-estop]","click",e=>o(e,()=>A(g(),"stop"),"No lead may use the mouse and keyboard now"))}}}const $=M(h,R,{every:2e3});return{el:i,destroy:$.end}}export{tt as systemView};
