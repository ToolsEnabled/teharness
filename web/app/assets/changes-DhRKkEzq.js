import{e as E,dY as A,dZ as N,d_ as W,d$ as D,e0 as t,C as F,e1 as z,aA as C,e2 as L,e3 as B,e4 as H,e5 as M,e6 as O,e7 as P,e8 as S}from"./index-Cywef8kb.js";import"./vendor-markdown-IkDCUhEj.js";function R($){return String($||"").split(`
`).map(r=>`<div class="te-diff-line ${r.startsWith("+")&&!r.startsWith("+++")?"add":r.startsWith("-")&&!r.startsWith("---")?"del":""}">${t(r)}</div>`).join("")}function G({navigate:$=()=>{}}={}){const r=E('<div class="view-pad"><div class="te-page-shell" data-changes-shell></div></div>'),o=r.querySelector("[data-changes-shell]"),x=p=>Number.isFinite(p.elapsedSec)?H(p.elapsedSec):"",s={selectedLeadId:null,subTab:"changelogs",selectedEntryIdx:0,selectedDiffIdx:0,query:""};function q(){const p=N(),m=W().totals,I=p.filter(e=>e.tone==="running").length,w=D().length,n=s.selectedLeadId&&p.find(e=>e.id===s.selectedLeadId)||null;if(!n){const e=s.query.trim().toLowerCase(),l=p.filter(a=>!e||a.name.toLowerCase().includes(e)||a.workspace.toLowerCase().includes(e)||a.computer.toLowerCase().includes(e)||a.model.toLowerCase().includes(e)),u=new Map;for(const a of l)u.has(a.workspace)||u.set(a.workspace,[]),u.get(a.workspace).push(a);return{html:`
        <div class="te-page-head">
          <div>
            <h1>Changes</h1>
            <p class="te-page-lede">What every lead did, turn by turn, and the changed files in its folder.</p>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <button type="button" class="ctl-btn" data-ch-spawn>+ New lead</button>
            <button type="button" class="ctl-btn" data-ch-ws>Workspaces</button>
            <a class="ctl-btn" href="#/computers">Open Canvas</a>
          </div>
        </div>

        <div class="te-kpi-row">
          <div class="te-kpi-card"><div class="te-kpi-label">Leads working</div><div class="te-kpi-val">${I} / ${p.length}</div><div class="te-kpi-sub">${new Set(p.map(a=>a.workspace)).size} workspaces</div></div>
          <div class="te-kpi-card"><div class="te-kpi-label">Turns finished</div><div class="te-kpi-val">${m.turnsFinished??"–"}</div><div class="te-kpi-sub">Since you last looked</div></div>
          <div class="te-kpi-card"><div class="te-kpi-label">Turns failed</div><div class="te-kpi-val">${m.turnsFailed??"–"}</div><div class="te-kpi-sub">Since you last looked</div></div>
          <div class="te-kpi-card"><div class="te-kpi-label">Workers finished</div><div class="te-kpi-val">${m.workersFinished??"–"}</div><div class="te-kpi-sub">${w?`${w} item${w===1?" waits":"s wait"} for you`:"Since you last looked"}</div></div>
        </div>

        <section class="te-panel">
          <div class="te-panel-head" style="flex-wrap:wrap">
            <h2>All Leads by Workspace</h2>
            <input type="text" data-ch-q value="${t(s.query)}" placeholder="Filter by lead, workspace, computer, or model..." style="height:32px;padding:0 10px;border:1px solid var(--border-field,var(--line-2));border-radius:4px;background:var(--surface-raised,var(--sheet));color:var(--ink);font:500 12.5px var(--font-ui);min-width:260px">
          </div>
          ${Array.from(u.entries()).map(([a,g])=>{const b=g.filter(d=>d.tone==="running").length;return`
              <div style="margin-bottom:16px">
                <div style="display:flex;align-items:center;gap:8px;padding:6px 0;border-bottom:1px solid var(--border-default,var(--line-2));margin-bottom:6px">
                  <span class="te-tab-icon">${F.folder}</span>
                  <strong style="font-size:13.5px">${t(a||"No workspace")}</strong>
                  <span class="te-pill ${b?"good":""}">${b} working</span>
                </div>
                <div class="te-row-list">
                  ${g.map(d=>`
                    <div class="te-row-item" style="flex-wrap:wrap">
                      <div style="flex:1;min-width:260px">
                        <h3>${t(d.name)} <span class="te-pill ${d.tone==="running"?"good":d.tone==="turn-failed"||d.tone==="failed"?"bad":""}">${t(d.status)}</span> <span class="te-pill">${t(d.computer)}</span></h3>
                        <p>${t([d.model,d.summary.latestTitle].filter(Boolean).join(" · "))}</p>
                        <p>${d.worktree?`<code style="font-family:var(--font-mono);font-size:11.5px">${t(d.worktree)}</code> · `:""}${t([d.summary.latestActions,d.summary.latestAt?z(d.summary.latestAt):""].filter(Boolean).join(" · "))}</p>
                      </div>
                      <div style="display:flex;gap:6px;flex-wrap:wrap">
                        <button type="button" class="ctl-btn" data-open-lead="${t(d.id)}" data-open-tab="changelogs">Changelogs</button>
                        <button type="button" class="ctl-btn" data-open-lead="${t(d.id)}" data-open-tab="diffs">Diffs${d.diffCount?` (${d.diffCount})`:""}</button>
                        <button type="button" class="ctl-btn" data-jump-chat="${t(d.id)}">Chat</button>
                      </div>
                    </div>`).join("")}
                </div>
              </div>`}).join("")||'<p class="te-inst-sub">No matching leads.</p>'}
        </section>`,wire:()=>{o.querySelector("[data-ch-q]")?.addEventListener("input",a=>{s.query=a.target.value;const g=a.target.selectionStart;c.now();const b=o.querySelector("[data-ch-q]");b.focus(),b.setSelectionRange(g,g)}),o.querySelector("[data-ch-spawn]")?.addEventListener("click",()=>C("spawn")),o.querySelector("[data-ch-ws]")?.addEventListener("click",()=>C("workspaces")),o.querySelectorAll("[data-open-lead]").forEach(a=>a.addEventListener("click",()=>{s.selectedLeadId=a.dataset.openLead,s.subTab=a.dataset.openTab||"changelogs",s.selectedEntryIdx=0,s.selectedDiffIdx=0,c.now()})),o.querySelectorAll("[data-jump-chat]").forEach(a=>a.addEventListener("click",()=>L(a.dataset.jumpChat)))}}}const{ready:T,problem:j,changelogs:h,changes:v}=B(n.lead),y=e=>`<p class="te-inst-sub">${t(j||(T?e:"Reading from the hub…"))}</p>`,i=h[s.selectedEntryIdx]||h[0]||null,f=v[s.selectedDiffIdx]||v[0]||null;return{html:`
      <div class="te-page-head">
        <div>
          <p class="te-eyebrow">${t([n.workspace,n.computer].filter(Boolean).join(" · "))}</p>
          <h1>${t(n.name)}</h1>
          <p class="te-page-lede">${t(n.model)} · <code style="font-family:var(--font-mono)">${t(n.folder)}</code>${n.worktree?` · ${t(n.worktree)}`:""}</p>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
          <button type="button" class="ctl-btn" data-ch-back>← All leads</button>
          <div class="te-seg-tabs">
            <button type="button" class="${s.subTab==="changelogs"?"on":""}" data-ch-sub="changelogs">Changelogs (${h.length})</button>
            <button type="button" class="${s.subTab==="diffs"?"on":""}" data-ch-sub="diffs">Diffs (${v.length})</button>
          </div>
          <button type="button" class="ctl-btn" data-ch-refresh>Refresh</button>
          <button type="button" class="ctl-btn" data-ch-chat>Chat</button>
        </div>
      </div>

      ${s.subTab==="changelogs"?`
        <div class="te-split-2">
          <section class="te-panel">
            <div class="te-panel-head"><h2>Turns</h2><span class="te-pill">${h.length} turns</span></div>
            <div style="display:flex;flex-direction:column;gap:8px">
              ${h.map((e,l)=>`
                <button type="button" class="te-list-btn ${l===s.selectedEntryIdx?"on":""}" data-en-idx="${l}">
                  <strong><span>${t(e.title)}</span><span class="te-pill">${t(e.at)}</span></strong>
                  <small>${t([e.model,x(e),e.files.length?`${e.files.length} file${e.files.length===1?"":"s"}`:"",e.age].filter(Boolean).join(" · "))}</small>
                </button>`).join("")||y("No turns recorded yet.")}
            </div>
          </section>

          <section class="te-panel">
            ${i?`
              <div class="te-panel-head">
                <h2>This turn</h2>
                <span class="te-pill">${t([i.status,x(i)].filter(Boolean).join(" · "))}</span>
              </div>
              <dl class="te-dl" style="margin-top:0">
                <dt>Time</dt><dd>${t(i.at)} (${t(i.age)})</dd>
                <dt>Model</dt><dd>${t(i.model)}</dd>
                <dt>Started by</dt><dd style="font-family:var(--font-ui);font-weight:500">${t(i.trigger)}</dd>
                <dt>Actions</dt><dd>${t(i.toolSummary)}</dd>
              </dl>
              <div style="margin-top:12px">
                <div class="te-eyebrow">Files</div>
                <div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:4px">
                  ${i.files.map(e=>`<span class="te-pill">${t(typeof e=="string"?e:e.path||e.file||"")}</span>`).join("")||'<span class="te-inst-sub">None</span>'}
                </div>
              </div>
              <div style="margin-top:14px">
                <div class="te-eyebrow">Commands</div>
                <pre class="te-diff-code" style="margin-top:4px">${t(i.commands.map(e=>typeof e=="string"?e:e.command||e.cmd||"").join(`
`)||"None")}</pre>
              </div>
              <div style="margin-top:14px"${i.highlights.length?"":" hidden"}>
                <div class="te-eyebrow">Highlights</div>
                <ul style="margin:6px 0 0;padding-left:18px;color:var(--ink-2);font-size:13px;line-height:1.6">
                  ${i.highlights.map(e=>`<li>${t(typeof e=="string"?e:e.text||"")}</li>`).join("")}
                </ul>
              </div>`:y("Choose a turn on the left.")}
          </section>
        </div>`:`
        <div class="te-split-2">
          <section class="te-panel">
            <div class="te-panel-head"><h2>Changed files</h2><span class="te-pill">${v.length} files</span></div>
            <div style="display:flex;flex-direction:column;gap:8px">
              ${v.map((e,l)=>`
                <button type="button" class="te-list-btn ${l===s.selectedDiffIdx?"on":""}" data-df-idx="${l}">
                  <strong><span style="font-family:var(--font-mono);font-size:12px">${t(e.file)}</span><span class="te-diff-stat"><span class="add">+${e.add}</span> <span class="del">−${e.del}</span></span></strong>
                </button>`).join("")||y("No changed files in this folder.")}
            </div>
            <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:14px;padding-top:12px;border-top:1px solid var(--line)">
              <button type="button" class="ctl-btn" data-df-act="worktree">New worktree</button>
              <button type="button" class="te-primary-btn" data-df-act="pr">Prepare pull request</button>
            </div>
          </section>

          <section class="te-panel">
            ${f?`
              <div class="te-panel-head">
                <h2 style="font-family:var(--font-mono);font-size:14px">${t(f.file)}</h2>
                <div style="display:flex;align-items:center;gap:8px">
                  <span class="te-diff-stat"><span class="add">+${f.add}</span> <span class="del">−${f.del}</span></span>
                  <button type="button" class="ctl-btn" data-df-copy>Copy diff</button>
                </div>
              </div>
              <pre class="te-diff-code">${R(f.hunk)}</pre>`:y("No changes to show for this lead.")}
          </section>
        </div>`}`,wire:()=>{const e=(l,u,k)=>o.querySelectorAll(l).forEach(a=>a.addEventListener(u,()=>k(a)));e("[data-ch-back]","click",()=>{s.selectedLeadId=null,c.now()}),e("[data-ch-chat]","click",()=>L(n.id)),e("[data-ch-sub]","click",l=>{s.subTab=l.dataset.chSub,c.now()}),e("[data-ch-refresh]","click",()=>{M(`/api/leads/${n.id}/`),c.now()}),e("[data-en-idx]","click",l=>{s.selectedEntryIdx=Number(l.dataset.enIdx),c.now()}),e("[data-df-idx]","click",l=>{s.selectedDiffIdx=Number(l.dataset.dfIdx),c.now()}),e("[data-df-act]","click",l=>{l.disabled=!0,O(()=>P(n.lead,l.dataset.dfAct,{}),u=>u?.summary||(l.dataset.dfAct==="pr"?"Pull request prepared":"Worktree ready")).then(()=>c.now())}),e("[data-df-copy]","click",()=>void navigator.clipboard?.writeText(f?.hunk||"").then(()=>S(`Copied the diff of ${f.file}`),()=>S("Could not copy")))}}}const c=A(o,q,{every:1500});return{el:r,destroy:c.end}}export{G as changesView};
