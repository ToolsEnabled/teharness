import{e as ft,dY as bt,er as E,e5 as $,es as S,ax as ht,et as R,eu as gt,e1 as tt,C as B,e0 as d,ev as q,ea as M,ew as V,ex as vt,ca as $t,ey as yt,ez as xt,aA as kt,e2 as et,e8 as Tt,e6 as D,eA as wt,eB as St,eC as It}from"./index-D6UMV_xT.js";import"./vendor-markdown-IkDCUhEj.js";const Gt=[{id:"local",label:"Your GPU"},{id:"colab",label:"Google Colab"},{id:"rent",label:"Rent a GPU"},{id:"hpc",label:"Cluster"},{id:"vm",label:"Sandboxes"},{id:"tesolo",label:"TESolo"}],C="/api/instances/rentals/offers",N="/api/tesolo/sessions",qt={f16:"FP16",f8_e4m3:"FP8",q8_0:"Q8","q8_0/q4_0":"Q8/Q4",q4_0:"Q4"},Q=x=>Number(x)?x>=1048576?`${Number((x/1048576).toFixed(1))}M`:`${Math.round(x/1024)}K`:"–",U=x=>`$${Number(x).toFixed(2)}`,T=(x,_,A=6e4)=>V(`/api/instances/${x}`,{method:"POST",body:_,timeoutMs:A}).then(O=>($("/api/instances/"),O));function At({navigate:x=()=>{}}={}){const _=ft('<div class="view-pad"><div class="te-page-shell" data-im-shell></div></div>'),A=_.querySelector("[data-im-shell]"),O=vt(),t={tab:"local",cards:{},allOffers:!1,vendor:"all",models:{},presetId:null,cfg:null,seed:"",connect:O||"new",race:null,estimate:null,quote:null,word:"",note:"",busy:""};function at(s,e){if(s==="local"||s==="colab"){const n=e.pricing?.targets||{};return(e.targets||[]).filter(a=>a.id==="desktop"==(s==="local")).map(a=>{const m=n[a.id]||{},c=s==="local"?e.yourGpus?.local?.[0]:null;return{id:a.id,cardId:a.id,name:c?.label||a.title,vram:c?.vramGb||Math.round(a.vramGib),price:s==="local"?"Yours":m.rateCuHr?`${m.rateCuHr} units/h`:m.eligible===!1?"Not with this account":"Free",note:a.subtitle,off:m.eligible===!1}})}return s==="rent"?(q(C,{maxAge:6e4})?.offers||[]).filter(n=>n.rentable!==!1&&(t.vendor==="all"||n.vendor===t.vendor)).sort((n,a)=>n.totalUsdHr-a.totalUsdHr).map(n=>({id:n.offerKey,cardId:n.cardId,offer:n,name:`${n.label} · ${n.vramGb} GB`,vram:n.vramGb,price:`${U(n.totalUsdHr)}/h`,note:[n.vendorLabel,String(n.region||"").replace(/^Vast · /,""),n.tier==="preemptible"?"can be stopped by the provider":"",n.available>1?`${n.available} free`:""].filter(Boolean).join(" · ")})):s==="hpc"?(e.rentals?.hpccSlots||[]).map(n=>({id:n.key,slot:n,name:`${n.label} · ${n.gpu||"GPU"}`,vram:n.vramGb,price:n.launchable===!1?"In use":"Free",note:n.active||n.queued?n.jobStatus||n.status:"Ready to start",off:n.launchable===!1})):[]}const W=s=>`/api/instances/rentals/models?${new URLSearchParams({vram:s.vramGb,ram:s.ramGb,vendor:s.vendor,provider:s.vendor,cardId:s.cardId||""})}`;function st(s,e,n){return e?s==="rent"?(q(W(e.offer),{maxAge:6e5})?.models||[]).map(a=>({id:a.tag,name:String(a.label||a.tag).split(" · ")[0],note:a.issue||String(a.label||"").split(" · ").slice(1).join(" · "),presets:a.presets||[],off:a.fits===!1,family:a.modelFamily||a.family||a.tag})):s==="hpc"?(e.slot.models||[]).map(a=>({id:a.key,name:a.modelId||a.key,note:`${a.slots} agents at once · ${Q(a.ctx)} each`,presets:[],cfg:{slots:a.slots,ctx:a.ctx}})):(n.catalog?.models||[]).filter(a=>!a.compatibleTargets||a.compatibleTargets.includes(e.cardId)).map(a=>({id:a.id,name:a.short||a.title,note:a.badge||"",presets:n.catalog.presetsByCardModel?.[e.cardId]?.[a.id]||[],family:a.id})):[]}const nt=(s,e,n)=>{const a=s?.config||{};return{engine:a.engine||s?.engines?.[0]||"llama.cpp",instanceSlots:Number(a.instanceSlots??s?.instanceSlots??1),quant:a.quant||"",engram:a.engram||"cpu",pleQuant:a.pleQuant||"",extraOt:a.extraOt||"",ctx:Number(a.ctx??n?.cfg?.ctx??65536),kvType:a.kvType||"f8_e4m3",slots:Number(a.slots??n?.cfg?.slots??1),outputLimit:Number(a.outputLimit??8192),subagents:Number(a.subagents??0),spawnDepth:Number(a.spawnDepth??(a.subagents>0?1:0)),depth:a.depth||"auto",parentComp:Number(a.parentComp??104857),childComp:Number(a.childComp??0),idleTimeout:Number(a.idleTimeout??(e?.cardId==="desktop"?0:15))}};function ot(s){const e=t.tab,n=at(e,s),a=n.find(p=>p.id===t.cards[e])||n.find(p=>!p.off)||n[0]||null,m=st(e,a,s),c=m.find(p=>p.id===t.models[e])||m.find(p=>!p.off)||m[0]||null,v=[e,a?.id,c?.id].join("|");return c&&t.seed!==v&&(t.seed=v,z(c.presets.find(p=>p.isDefault||p.recommended)||c.presets[0]||null,a,c)),{cards:n,card:a,models:m,model:c,preset:c?.presets.find(p=>p.id===t.presetId)||null}}function z(s,e,n){t.presetId=s?.id||null,t.cfg=nt(s,e,n),t.estimate=null,t.quote=null,t.word="",J(e,n)}const H=(s,e)=>({target:s.cardId,cardId:s.cardId,modelFamily:e.family,...t.cfg,...t.presetId?{presetId:t.presetId}:{},...s.offer?{vendor:s.offer.vendor,provider:s.offer.vendor,vramGb:s.offer.vramGb,ramGb:s.offer.ramGb,gpuLabel:s.offer.label,model:e.id}:s.cardId==="desktop"?{}:{slot:"auto"}}),K=(s,e,n={})=>({vendor:s.offer.vendor,provider:s.offer.vendor,...s.offer.vendor==="vast"?{offer:s.offer.offer}:{},platform:s.offer.platform,hostPreset:s.offer.preset,region:s.offer.region,tier:s.offer.tier,model:e.id,minutes:Math.max(5,t.cfg.idleTimeout||15),...t.presetId?{presetId:t.presetId}:{},settings:{...t.cfg,idleTimeout:Math.max(5,t.cfg.idleTimeout||15)},...n});let Y=0,L=0;function J(s,e){if(clearTimeout(L),!s?.cardId||!e)return;const n=++Y;L=setTimeout(()=>V("/api/instances/estimate",{method:"POST",body:H(s,e)}).then(a=>{n===Y&&(t.estimate=a.estimate||null,h.soon())},()=>{}),150)}const X=()=>t.connect==="none"?{leadAction:"warm"}:t.connect==="new"?{leadAction:"spawn"}:{leadAction:"bind",leadId:t.connect},P=s=>{const e=s?.lead?.id||s?.leadId;e&&et(e)};function it(s){return s.map(e=>{const n=e.slotsTotal?Math.min(100,Math.round((e.slotsUsed||0)/e.slotsTotal*100)):0;return`
              <article class="te-inst-card" data-kind="${d(e.kind)}">
                <div class="te-inst-top">
                  <div class="te-inst-icon">${B[e.kind]||B.gpu}</div>
                  <div>
                    <div class="te-inst-title">${d(e.name)}</div>
                    <div class="te-inst-sub">${d([e.provider,e.gpu!==e.name?e.gpu:""].filter(Boolean).join(" · "))}</div>
                  </div>
                </div>
                ${e.slotsTotal&&!e.external?`<div>
                  <div style="display:flex;justify-content:space-between;font-size:11.5px;color:var(--ink-3);margin-bottom:4px">
                    <span>${e.slotsUsed??0} of ${e.slotsTotal} slots busy</span>
                    ${e.vramTotalGb?`<span>${e.vramTotalGb} GB</span>`:""}
                  </div>
                  <div class="te-meter"><i style="--pct:${n}%;--meter-color:var(--c-coordinator)"></i></div>
                </div>`:""}
                <div class="te-meta-grid">
                  <div><span>${e.external?"Job":"Model"}</span><b title="${d(e.model)}">${d(e.model)}</b></div>
                  <div><span>Speed</span><b>${e.tokPerSec?`${Math.round(e.tokPerSec)} tok/s`:"–"}</b></div>
                  <div><span>Cost</span><b>${e.rateHr?`${U(e.rateHr)}/h${e.spentUsd?` · ${U(e.spentUsd)} so far`:""}`:"None"}</b></div>
                  <div><span>State</span><b title="${d(e.status)}">${d(e.status)}</b></div>
                </div>
                ${e.leads.length?`<div class="te-inst-sub" title="${d(e.leads.join(", "))}">${d(e.leads.slice(0,3).join(", "))}${e.leads.length>3?` and ${e.leads.length-3} more`:""}</div>`:""}
                <div class="te-actions-row">
                  <button type="button" class="ctl-btn" data-open-comp="${d(e.id)}">Show</button>
                  ${e.external||e.kind==="hpc"&&!e.managedId?"":`<button type="button" class="ctl-btn" data-join="${d(e.id)}">New lead here</button>`}
                  ${e.stoppable?`<button type="button" class="ctl-btn danger" data-stop-inst="${d(e.id)}">Stop</button>`:""}
                </div>
              </article>`}).join("")||'<p class="te-inst-sub">Nothing is running.</p>'}function lt({card:s,model:e},n){const a=t.estimate,m=t.cfg,c=t.tab==="rent",v=t.tab==="hpc",p=Math.min(100,Math.round(a?.vramPct||0)),I=!a?.hardOom,r=t.tab==="local"?(n.yourGpus?.local||[]).find(o=>o.active):t.tab==="colab"?(n.yourGpus?.colab?.slots||[]).find(o=>o.active&&o.target===s?.cardId):null,b=t.quote,k=b?.confirmWord||"RENT",g=t.race?`Race ${t.race.length} GPUs`:c?b?`Rent for ${U(b.rateUsdHr??s.offer.totalUsdHr)} an hour`:"Get the price now":r?"Connect with these settings":"Start";return`
            <aside class="te-panel" style="background:var(--surface-sunken,var(--bg-2))">
              <div class="te-panel-head" style="margin-bottom:8px">
                <h2>Plan</h2>
                ${v?"":`<span class="te-pill ${a?I?"good":"bad":""}">${a?I?"Fits":"Does not fit":"Checking…"}</span>`}
              </div>
              ${a?`
                <div style="margin:8px 0 12px">
                  <div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:4px">
                    <span>GPU memory</span>
                    <strong style="font-family:var(--font-mono)">${a.maxVramGib} of ${a.vramCapGib} GB</strong>
                  </div>
                  <div class="te-meter"><i style="--pct:${p}%;--meter-color:${I?"var(--s-good)":"var(--s-serious)"}"></i></div>
                </div>`:""}
              <dl class="te-dl">
                <dt>GPU</dt><dd>${d(s.name)}</dd>
                <dt>Model</dt><dd>${d(e?.name||"–")}</dd>
                <dt>Leads</dt><dd>${m.instanceSlots} with ${Q(v?m.ctx:m.ctx/Math.max(1,m.instanceSlots))} each</dd>
                ${a?`<dt>Speed</dt><dd>about ${Math.round(a.soloTps)} tok/s alone, ${Math.round(a.aggTps)} together</dd>`:""}
                <dt>Cost</dt><dd>${d(c&&b?`${U(b.rateUsdHr)}/h${b.totalUsd?` · ${U(b.totalUsd)}`:""}`:s.price)}</dd>
                <dt>Stops itself</dt><dd>${m.idleTimeout?`after ${m.idleTimeout} min without work`:"never"}</dd>
              </dl>
              ${(a?.criticalWarnings?.length?a.criticalWarnings:a?.possibleWarnings||[]).slice(0,2).map(o=>`<p class="te-inst-sub">${d(o)}</p>`).join("")}
              ${c&&b?`
                <div class="te-field" style="margin:12px 0">
                  <label>${d(b.text||b.summary||"This costs money until it stops.")} Type <code>${d(k)}</code> to start it.</label>
                  <input type="text" data-im-confirm value="${d(t.word)}" placeholder="${d(k)}">
                </div>`:""}
              ${c?"":`
                <div class="te-field" style="margin:12px 0">
                  <label>Connect</label>
                  <select data-im-connect>
                    <option value="new" ${t.connect==="new"?"selected":""}>A new lead</option>
                    <option value="none" ${t.connect==="none"?"selected":""}>Nobody yet, only start it</option>
                    ${M().map(o=>`<option value="${d(o.id)}" ${t.connect===o.id?"selected":""}>${d(o.name)}</option>`).join("")}
                  </select>
                </div>`}
              <button type="button" class="te-primary-btn" style="width:100%" data-im-launch ${t.busy||s.off&&!t.race||!e||!a&&!v||c&&b&&t.word.trim()!==k?"disabled":""}>${d(t.busy||g)}</button>
              ${r&&!t.race?`<button type="button" class="ctl-btn" style="width:100%;margin-top:8px" data-im-swap ${t.busy?"disabled":""}>Restart the running GPU with these settings</button>`:""}
              ${t.busy&&t.tab!=="rent"?'<button type="button" class="ctl-btn danger" style="width:100%;margin-top:8px" data-im-cancel>Cancel</button>':""}
              <p class="te-inst-sub" style="margin-top:8px">${d(t.busy?n.launchProgress?.message||"":t.note)}</p>
            </aside>`}function dt(s,e){const{cards:n,card:a,models:m,model:c}=s,v=t.cfg,p=t.tab,I={rent:R(C)?.message||(q(C)?"No GPU can be rented right now.":"Reading the prices…"),hpc:"No cluster is set up on this computer.",local:"No GPU was found on this computer.",colab:"Google Colab is not set up on this computer."}[p];if(!a)return`<p class="te-inst-sub">${d(I)}</p>`;const r=p==="rent"&&!t.allOffers?[...new Set([...n.slice(0,12),a])]:n,b=(o,y,G,i)=>`<div class="te-field"><label>${o}</label><select data-cfg="${y}">${(G.some(([l])=>String(l)===String(i))?G:[[i,y==="ctx"?Q(i):String(i)],...G]).map(([l,u])=>`<option value="${d(l)}" ${String(l)===String(i)?"selected":""}>${d(u)}</option>`).join("")}</select></div>`,k=e.quantsByFamily?.[c?.family]||[],g=e.validInstanceSlots?.[`${a.cardId}:${c?.family}`]||[1,2,4,8,16];return`
          <div class="te-grid-2">
            <div>
              ${p==="colab"?rt(e):""}
              <div class="te-panel-head" style="margin-bottom:10px">
                <h2>1. GPU</h2>
                ${p==="rent"?`<div class="te-seg-tabs">${[["all","All"],["nebius","Nebius"],["vast","Vast.ai"]].map(([o,y])=>`<button type="button" class="${t.vendor===o?"on":""}" data-vendor="${o}">${y}</button>`).join("")}</div>`:p==="colab"?`<button type="button" class="ctl-btn ${t.race?"armed":""}" data-race title="Asks for several GPUs and keeps the first one that is free">Race: first free GPU wins</button>`:""}
              </div>
              <div class="te-opt-grid" style="margin-bottom:16px">
                ${r.map(o=>`
                  <button type="button" class="te-opt-btn ${t.race?t.race.includes(o.id)?"on":"":o.id===a.id?"on":""}" data-im-gpu="${d(o.id)}" ${o.off&&!t.race?'style="opacity:.55"':""}>
                    <strong><span>${d(o.name)}</span><em>${d(o.price)}</em></strong>
                    <small>${d(o.note)}</small>
                  </button>`).join("")}
              </div>
              ${r.length<n.length?`<button type="button" class="ctl-btn" data-all-offers style="margin-bottom:16px">Show all ${n.length}</button>`:""}
              <div class="te-panel-head" style="margin-bottom:10px"><h2>2. Model and settings</h2></div>
              <div class="te-opt-grid" style="margin-bottom:14px">
                ${m.map(o=>`
                  <button type="button" class="te-opt-btn ${o.id===c?.id?"on":""}" data-im-model="${d(o.id)}" ${o.off?'style="opacity:.55"':""}>
                    <strong><span>${d(o.name)}</span></strong>
                    <small>${d(o.note)}</small>
                  </button>`).join("")||`<p class="te-inst-sub">${d(p==="rent"?R(W(a.offer))?.message||"Reading the models…":"No model fits this GPU.")}</p>`}
              </div>
              ${c?.presets.length?`
              <div class="te-seg-tabs" style="margin-bottom:14px;flex-wrap:wrap">
                ${c.presets.map(o=>`<button type="button" class="${o.id===t.presetId?"on":""}" data-im-preset="${d(o.id)}" title="${d([o.shortGoal,o.headline].filter(Boolean).join(" · "))}">${d(o.shortLabel||o.name)}</button>`).join("")}
              </div>`:""}
              ${c?`
              <div class="te-form-grid">
                ${p==="hpc"?"":b("Leads at once","instanceSlots",g.map(o=>[o,String(o)]),v.instanceSlots)}
                ${b(p==="hpc"?"Context for each agent":"Context for all together","ctx",(e.choices?.ctxOptions||[]).map(o=>[o.value,o.label]),v.ctx)}
                ${b("Agents at once","slots",(e.choices?.slots||[]).filter(Number).map(o=>[o,String(o)]),v.slots)}
                ${p==="hpc"?"":b("Memory format","kvType",(e.choices?.kvTypes||[]).map(o=>[o,qt[o]||o]),v.kvType)}
                ${k.length?b("Quality","quant",k.map(o=>[o.id,`${o.id.replace(/^UD-/,"")} · ${o.qualityPct}%`]),v.quant):""}
                ${b("Stops itself after","idleTimeout",(e.choices?.idle||[]).filter(o=>p!=="rent"||o>=5).map(o=>[o,o?`${o} min without work`:"Never"]),v.idleTimeout)}
              </div>`:""}
            </div>
            ${lt(s,e)}
          </div>`}const rt=s=>{const e=s.yourGpus?.colab?.accounts?.accounts||[];return e.length?`
              <div class="te-panel-head" style="margin-bottom:10px"><h2>Google account</h2></div>
              <div class="te-opt-grid" style="margin-bottom:16px">
                ${e.map(n=>`
                  <button type="button" class="te-opt-btn ${n.active?"on":""}" data-colab-pick="${d(n.key)}">
                    <strong><span>${d(n.account)}</span><em>${n.balance_cu?`${Math.round(n.balance_cu)} units`:"Free GPUs"}</em></strong>
                    <small>${n.authenticated===!1?"Needs a sign-in":n.active_assignments?`${n.active_assignments} running`:"Nothing running"}</small>
                  </button>`).join("")}
              </div>`:""};function ct(){const s=wt();return`
          <div class="te-row-list">
            ${M().filter(St).map(n=>`
              <div class="te-row-item"><div><h3>${d(n.name)} <span class="te-pill good">Computer card</span></h3><p>${d(It(n.computerId))}</p></div><button type="button" class="ctl-btn" data-card="${d(n.id)}">Open</button></div>`).join("")}
            ${s.map(n=>`
              <div class="te-row-item"><div><h3>${d(n.name)} <span class="te-pill ${n.isolation!=="standard"?"good":""}">${d(n.isolationTier)}</span></h3><p>${d([n.computer,n.path].filter(Boolean).join(" · "))}</p></div><button type="button" class="ctl-btn" data-ws>Change</button></div>`).join("")}
          </div>
          <div style="margin-top:12px"><button type="button" class="te-primary-btn" data-ws>New sandbox</button></div>
          <p class="te-inst-sub" style="margin-top:8px">A sandbox is a workspace whose leads run in a fenced folder or in an encrypted VM of their own.</p>`}function pt(){const s=q(N,{maxAge:15e3})?.sessions;return s?`
          <div class="te-row-list">
            ${s.map(e=>`
              <div class="te-row-item" style="flex-wrap:wrap">
                <div>
                  <h3>${d(e.title||e.label||e.sid.slice(0,8))} ${e.active?'<span class="te-pill good">Open</span>':""}${e.linkedLeadId?'<span class="te-pill">In TEHarness</span>':""}</h3>
                  <p>${d([e.model,e.messageCount?`${e.messageCount} messages`:"",tt(e.updatedAt),e.cwd].filter(Boolean).join(" · "))}</p>
                </div>
                ${e.linkedLeadId&&M().some(n=>n.id===e.linkedLeadId)?`<button type="button" class="ctl-btn" data-solo-open="${d(e.linkedLeadId)}">Open the lead</button>`:`<button type="button" class="ctl-btn" data-solo-dock="${d(e.sid)}">Move into TEHarness</button>`}
              </div>`).join("")||'<p class="te-inst-sub">No TESolo chats outside TEHarness. To move a lead out, choose “Open in TESolo” in its chat.</p>'}
          </div>`:`<p class="te-inst-sub">${d(R(N)?.message||"Reading from the hub…")}</p>`}function ut(){const s=E({maxAge:8e3}),e=R(S),n=s?gt():[],a=!["vm","tesolo"].includes(t.tab),m=s&&a?ot(s):null,c=!!(s?.refreshing||t.refreshRequested),v=s?.refreshedAt?tt(new Date(s.refreshedAt).toISOString()):"";return{html:`
      <div class="te-page-head">
        <div>
          <h1>Agent Launcher</h1>
          <p class="te-page-lede">GPUs, sandboxes and TESolo chats that run now, and a way to start more.</p>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
          ${c?'<span class="te-pill">Updating…</span>':v?`<span class="te-inst-sub">Updated ${d(v)}</span>`:""}
          <button type="button" class="ctl-btn" data-im-refresh>${c?"Refreshing…":"Refresh"}</button>
          <a class="te-launch-btn" href="#/computers">${B.local}<span>Computers</span></a>
        </div>
      </div>

      <section class="te-panel">
        <div class="te-panel-head">
          <h2>Running now (${n.length})</h2>
        </div>
        <div class="te-cards-row">${s?it(n):`<p class="te-inst-sub">${d(e?.message||"Reading from the hub…")}</p>`}</div>
      </section>

      <section class="te-panel">
        <div class="te-panel-head" style="flex-wrap:wrap">
          <h2>Start more</h2>
          <div class="te-seg-tabs" role="tablist">
            ${Gt.map(r=>`<button type="button" class="${t.tab===r.id?"on":""}" data-im-tab="${r.id}">${d(r.label)}</button>`).join("")}
          </div>
        </div>
        ${t.tab==="vm"?ct():t.tab==="tesolo"?pt():m?dt(m,s):""}
      </section>`,wire:()=>{const r=(i,l,u)=>A.querySelectorAll(i).forEach(f=>f.addEventListener(l,()=>u(f))),b=(i,l,u=" ",f=()=>{})=>{i.disabled=!0,D(l,u).then(w=>{w&&f(w),h.now()})},k=i=>n.find(l=>l.id===i);if(r("[data-im-refresh]","click",()=>{t.refreshRequested=!0,$(S,{query:"refresh=1"}),t.tab==="rent"&&$(C,{query:"refresh=1"}),t.tab==="tesolo"&&$(N),h.now()}),r("[data-open-comp]","click",i=>{const l=k(i.dataset.openComp),u=l.kind==="local"?null:$t().find(f=>f.kind==="gpu"||f.kind==="hpc"?f.label.includes(l.name)||f.label.includes(l.gpu):!1);x(u?`#/computers/${encodeURIComponent(u.id)}`:"#/computers")}),r("[data-join]","click",i=>{const l=k(i.dataset.join),u=l.kind==="colab"?s.yourGpus.colab.slots.find(f=>f.slot===l.slot):null;b(i,()=>l.kind==="local"||l.kind==="colab"?T("attach",{slot:l.slot,allocationId:u?.allocationId,target:l.kind==="local"?"desktop":l.target,leadAction:"spawn"},12e4):T("rentals/join",{id:l.managedId||l.id,model:l.model,instanceSlots:1,ctx:l.ctxTokens||65536,outputLimit:8192,leadAction:"spawn"},12e4),"The new lead is ready",P)}),r("[data-stop-inst]","click",i=>{const l=k(i.dataset.stopInst);l.kind==="colab"&&!globalThis.confirm(`Stop ${l.name}?${l.leads.length?`

${l.leads.join(", ")} ${l.leads.length===1?"uses":"use"} it.`:""}`)||b(i,()=>yt(l),`${l.name} is stopping`,()=>$("/api/instances/"))}),r("[data-im-tab]","click",i=>{t.tab=i.dataset.imTab,t.race=null,t.note="",t.tab==="rent"&&q(C,{maxAge:3e4}),t.tab==="tesolo"&&q(N,{maxAge:1e4}),h.now()}),r("[data-card]","click",i=>void xt(M().find(l=>l.id===i.dataset.card))),r("[data-ws]","click",()=>kt("workspaces")),r("[data-solo-dock]","click",i=>b(i,()=>V("/api/tesolo/dock",{method:"POST",body:{sid:i.dataset.soloDock},timeoutMs:6e4}),"The chat is a lead now",l=>{$(N),P(l)})),r("[data-solo-open]","click",i=>et(i.dataset.soloOpen)),!m?.card){r("[data-vendor]","click",i=>{t.vendor=i.dataset.vendor,h.now()});return}const{card:g,model:o}=m;r("[data-vendor]","click",i=>{t.vendor=i.dataset.vendor,h.now()}),r("[data-all-offers]","click",()=>{t.allOffers=!0,h.now()}),r("[data-colab-pick]","click",i=>b(i,()=>T("accounts/use",{profile:i.dataset.colabPick})," ")),r("[data-race]","click",()=>{t.race=t.race?null:m.cards.filter(i=>!i.off).slice(0,3).map(i=>i.id),h.now()}),r("[data-im-gpu]","click",i=>{const l=i.dataset.imGpu;t.race?t.race=t.race.includes(l)?t.race.filter(u=>u!==l):[...t.race,l]:t.cards[t.tab]=l,h.now()}),r("[data-im-model]","click",i=>{t.models[t.tab]=i.dataset.imModel,h.now()}),r("[data-im-preset]","click",i=>{z(o.presets.find(l=>l.id===i.dataset.imPreset),g,o),h.now()}),r("[data-cfg]","change",i=>{const l=i.dataset.cfg;t.cfg[l]=["kvType","quant"].includes(l)?i.value:Number(i.value),t.presetId=null,t.quote=null,t.word="",i.blur(),J(g,o),h.now()}),r("[data-im-connect]","change",i=>{t.connect=i.value,i.blur()}),r("[data-im-confirm]","input",i=>{t.word=i.value,A.querySelector("[data-im-launch]").disabled=i.value.trim()!==(t.quote.confirmWord||"RENT")});const y=(i,l,u,f=()=>{})=>{t.busy=i,t.note="",h.now();const w=setInterval(()=>$(S),5e3);D(l,u).then(Z=>{clearInterval(w),t.busy="",Z&&f(Z),$("/api/instances/"),h.now()})},G=()=>t.estimate?.hardOom?globalThis.confirm("This does not fit in the memory of the GPU and will probably fail. Start it anyway?")?{forceMemory:!0}:null:{};r("[data-im-launch]","click",()=>{if(t.tab==="rent"){if(!t.quote){y("Asking for the price…",()=>T("rentals/quote",K(g,o),9e4)," ",w=>{t.quote=w.quote,w.quote?.estimate&&(t.estimate=w.quote.estimate)});return}const u=t.quote,f=t.word.trim();y("Renting…",()=>T("rentals/rent",K(g,o,{confirm:f,maxUsdHr:u.rateUsdHr}),3e5),`${g.name} is starting`,()=>{t.quote=null,t.word="",t.note="It appears under “Running now” when it is ready."});return}if(t.tab==="hpc"){y("Starting…",()=>T("hpcc/launch",{slot:g.slot.slot,model:o.id,slots:t.cfg.slots,ctx:t.cfg.ctx,idleTimeout:t.cfg.idleTimeout,...X()},33e4),u=>u.summary||`${g.name} is starting`,P);return}const i=G();if(!i)return;const l={...H(g,o),...X(),...i};if(t.race){if(!t.race.length){Tt("Choose at least one GPU");return}y("Asking for the first free GPU…",()=>T("race",{...l,targets:t.race},12e5),u=>u.summary||"A GPU is ready",P);return}y(`Starting ${g.name}…`,()=>T("launch",l,12e5),u=>u.summary||`${g.name} is ready`,P)}),r("[data-im-swap]","click",()=>{const i=t.tab==="local"?s.yourGpus.local.find(f=>f.active):s.yourGpus.colab.slots.find(f=>f.active&&f.target===g.cardId),l=(i.boundLeads||[]).map(f=>f.name);if(!globalThis.confirm(`Restart the model on ${g.name}?

${l.length?`${l.join(", ")} ${l.length===1?"uses":"use"} it and will be cut off in the middle of a turn.`:"Nobody uses it now."}`))return;const u=G();u&&y("Restarting…",()=>T("hot-swap",{...H(g,o),slot:i.slot,allocationId:i.allocationId,...u},12e5),f=>f.summary||"The new settings are on")}),r("[data-im-cancel]","click",()=>void D(()=>T("cancel",{}),"Cancelled"))}}}const h=bt(A,ut,{every:1500}),j=E({maxAge:8e3});(!j||j.refreshing||!j.refreshedAt||Date.now()-j.refreshedAt>5e3)&&$(S,{query:"refresh=1"});let F=0;const mt=ht(s=>{if(s==="instances")t.refreshRequested=!1,$(S),t.tab==="rent"&&$(C),h.soon("instances");else if(s===`data ${S}`){t.refreshRequested=!1;const e=E({maxAge:6e4});clearTimeout(F),e?.refreshing&&!document.hidden&&(F=setTimeout(()=>{document.hidden||$(S)},2500)),h.soon(s)}});return{el:_,destroy(){clearTimeout(L),clearTimeout(F),mt(),h.end()}}}export{At as instancesView};
