import{e as lt,dY as dt,er as rt,es as U,et as z,eu as ct,C as M,e0 as r,ev as P,ea as N,ew as L,ex as pt,e5 as w,ca as ut,ey as mt,ez as bt,aA as ft,e2 as K,e8 as ht,e6 as O,eA as gt,eB as vt,eC as $t,e1 as yt}from"./index-iecRrE2_.js";import"./vendor-markdown-IkDCUhEj.js";const kt=[{id:"local",label:"Your GPU"},{id:"colab",label:"Google Colab"},{id:"rent",label:"Rent a GPU"},{id:"hpc",label:"Cluster"},{id:"vm",label:"Sandboxes"},{id:"tesolo",label:"TESolo"}],R="/api/instances/rentals/offers",q="/api/tesolo/sessions",xt={f16:"FP16",f8_e4m3:"FP8",q8_0:"Q8","q8_0/q4_0":"Q8/Q4",q4_0:"Q4"},H=v=>Number(v)?v>=1048576?`${Number((v/1048576).toFixed(1))}M`:`${Math.round(v/1024)}K`:"–",S=v=>`$${Number(v).toFixed(2)}`,x=(v,C,G=6e4)=>L(`/api/instances/${v}`,{method:"POST",body:C,timeoutMs:G}).then(j=>(w("/api/instances/"),j));function St({navigate:v=()=>{}}={}){const C=lt('<div class="view-pad"><div class="te-page-shell" data-im-shell></div></div>'),G=C.querySelector("[data-im-shell]"),j=pt(),t={tab:"local",cards:{},allOffers:!1,vendor:"all",models:{},presetId:null,cfg:null,seed:"",connect:j||"new",race:null,estimate:null,quote:null,word:"",note:"",busy:""};function Y(n,e){if(n==="local"||n==="colab"){const s=e.pricing?.targets||{};return(e.targets||[]).filter(a=>a.id==="desktop"==(n==="local")).map(a=>{const m=s[a.id]||{},b=n==="local"?e.yourGpus?.local?.[0]:null;return{id:a.id,cardId:a.id,name:b?.label||a.title,vram:b?.vramGb||Math.round(a.vramGib),price:n==="local"?"Yours":m.rateCuHr?`${m.rateCuHr} units/h`:m.eligible===!1?"Not with this account":"Free",note:a.subtitle,off:m.eligible===!1}})}return n==="rent"?(P(R,{maxAge:6e4})?.offers||[]).filter(s=>s.rentable!==!1&&(t.vendor==="all"||s.vendor===t.vendor)).sort((s,a)=>s.totalUsdHr-a.totalUsdHr).map(s=>({id:s.offerKey,cardId:s.cardId,offer:s,name:`${s.label} · ${s.vramGb} GB`,vram:s.vramGb,price:`${S(s.totalUsdHr)}/h`,note:[s.vendorLabel,String(s.region||"").replace(/^Vast · /,""),s.tier==="preemptible"?"can be stopped by the provider":"",s.available>1?`${s.available} free`:""].filter(Boolean).join(" · ")})):n==="hpc"?(e.rentals?.hpccSlots||[]).map(s=>({id:s.key,slot:s,name:`${s.label} · ${s.gpu||"GPU"}`,vram:s.vramGb,price:s.launchable===!1?"In use":"Free",note:s.active||s.queued?s.jobStatus||s.status:"Ready to start",off:s.launchable===!1})):[]}const F=n=>`/api/instances/rentals/models?${new URLSearchParams({vram:n.vramGb,ram:n.ramGb,vendor:n.vendor,provider:n.vendor,cardId:n.cardId||""})}`;function J(n,e,s){return e?n==="rent"?(P(F(e.offer),{maxAge:6e5})?.models||[]).map(a=>({id:a.tag,name:String(a.label||a.tag).split(" · ")[0],note:a.issue||String(a.label||"").split(" · ").slice(1).join(" · "),presets:a.presets||[],off:a.fits===!1,family:a.modelFamily||a.family||a.tag})):n==="hpc"?(e.slot.models||[]).map(a=>({id:a.key,name:a.modelId||a.key,note:`${a.slots} agents at once · ${H(a.ctx)} each`,presets:[],cfg:{slots:a.slots,ctx:a.ctx}})):(s.catalog?.models||[]).filter(a=>!a.compatibleTargets||a.compatibleTargets.includes(e.cardId)).map(a=>({id:a.id,name:a.short||a.title,note:a.badge||"",presets:s.catalog.presetsByCardModel?.[e.cardId]?.[a.id]||[],family:a.id})):[]}const X=(n,e,s)=>{const a=n?.config||{};return{engine:a.engine||n?.engines?.[0]||"llama.cpp",instanceSlots:Number(a.instanceSlots??n?.instanceSlots??1),quant:a.quant||"",engram:a.engram||"cpu",pleQuant:a.pleQuant||"",extraOt:a.extraOt||"",ctx:Number(a.ctx??s?.cfg?.ctx??65536),kvType:a.kvType||"f8_e4m3",slots:Number(a.slots??s?.cfg?.slots??1),outputLimit:Number(a.outputLimit??8192),subagents:Number(a.subagents??0),spawnDepth:Number(a.spawnDepth??(a.subagents>0?1:0)),depth:a.depth||"auto",parentComp:Number(a.parentComp??104857),childComp:Number(a.childComp??0),idleTimeout:Number(a.idleTimeout??(e?.cardId==="desktop"?0:15))}};function Z(n){const e=t.tab,s=Y(e,n),a=s.find(d=>d.id===t.cards[e])||s.find(d=>!d.off)||s[0]||null,m=J(e,a,n),b=m.find(d=>d.id===t.models[e])||m.find(d=>!d.off)||m[0]||null,g=[e,a?.id,b?.id].join("|");return b&&t.seed!==g&&(t.seed=g,E(b.presets.find(d=>d.isDefault||d.recommended)||b.presets[0]||null,a,b)),{cards:s,card:a,models:m,model:b,preset:b?.presets.find(d=>d.id===t.presetId)||null}}function E(n,e,s){t.presetId=n?.id||null,t.cfg=X(n,e,s),t.estimate=null,t.quote=null,t.word="",Q(e,s)}const _=(n,e)=>({target:n.cardId,cardId:n.cardId,modelFamily:e.family,...t.cfg,...t.presetId?{presetId:t.presetId}:{},...n.offer?{vendor:n.offer.vendor,provider:n.offer.vendor,vramGb:n.offer.vramGb,ramGb:n.offer.ramGb,gpuLabel:n.offer.label,model:e.id}:n.cardId==="desktop"?{}:{slot:"auto"}}),B=(n,e,s={})=>({vendor:n.offer.vendor,provider:n.offer.vendor,...n.offer.vendor==="vast"?{offer:n.offer.offer}:{},platform:n.offer.platform,hostPreset:n.offer.preset,region:n.offer.region,tier:n.offer.tier,model:e.id,minutes:Math.max(5,t.cfg.idleTimeout||15),...t.presetId?{presetId:t.presetId}:{},settings:{...t.cfg,idleTimeout:Math.max(5,t.cfg.idleTimeout||15)},...s});let D=0,A=0;function Q(n,e){if(clearTimeout(A),!n?.cardId||!e)return;const s=++D;A=setTimeout(()=>L("/api/instances/estimate",{method:"POST",body:_(n,e)}).then(a=>{s===D&&(t.estimate=a.estimate||null,h.soon())},()=>{}),150)}const V=()=>t.connect==="none"?{leadAction:"warm"}:t.connect==="new"?{leadAction:"spawn"}:{leadAction:"bind",leadId:t.connect},I=n=>{const e=n?.lead?.id||n?.leadId;e&&K(e)};function tt(n){return n.map(e=>{const s=e.slotsTotal?Math.min(100,Math.round((e.slotsUsed||0)/e.slotsTotal*100)):0;return`
              <article class="te-inst-card" data-kind="${r(e.kind)}">
                <div class="te-inst-top">
                  <div class="te-inst-icon">${M[e.kind]||M.gpu}</div>
                  <div>
                    <div class="te-inst-title">${r(e.name)}</div>
                    <div class="te-inst-sub">${r([e.provider,e.gpu!==e.name?e.gpu:""].filter(Boolean).join(" · "))}</div>
                  </div>
                </div>
                ${e.slotsTotal&&!e.external?`<div>
                  <div style="display:flex;justify-content:space-between;font-size:11.5px;color:var(--ink-3);margin-bottom:4px">
                    <span>${e.slotsUsed??0} of ${e.slotsTotal} slots busy</span>
                    ${e.vramTotalGb?`<span>${e.vramTotalGb} GB</span>`:""}
                  </div>
                  <div class="te-meter"><i style="--pct:${s}%;--meter-color:var(--c-coordinator)"></i></div>
                </div>`:""}
                <div class="te-meta-grid">
                  <div><span>${e.external?"Job":"Model"}</span><b title="${r(e.model)}">${r(e.model)}</b></div>
                  <div><span>Speed</span><b>${e.tokPerSec?`${Math.round(e.tokPerSec)} tok/s`:"–"}</b></div>
                  <div><span>Cost</span><b>${e.rateHr?`${S(e.rateHr)}/h${e.spentUsd?` · ${S(e.spentUsd)} so far`:""}`:"None"}</b></div>
                  <div><span>State</span><b title="${r(e.status)}">${r(e.status)}</b></div>
                </div>
                ${e.leads.length?`<div class="te-inst-sub" title="${r(e.leads.join(", "))}">${r(e.leads.slice(0,3).join(", "))}${e.leads.length>3?` and ${e.leads.length-3} more`:""}</div>`:""}
                <div class="te-actions-row">
                  <button type="button" class="ctl-btn" data-open-comp="${r(e.id)}">Show</button>
                  ${e.external||e.kind==="hpc"&&!e.managedId?"":`<button type="button" class="ctl-btn" data-join="${r(e.id)}">New lead here</button>`}
                  ${e.stoppable?`<button type="button" class="ctl-btn danger" data-stop-inst="${r(e.id)}">Stop</button>`:""}
                </div>
              </article>`}).join("")||'<p class="te-inst-sub">Nothing is running.</p>'}function et({card:n,model:e},s){const a=t.estimate,m=t.cfg,b=t.tab==="rent",g=t.tab==="hpc",d=Math.min(100,Math.round(a?.vramPct||0)),$=!a?.hardOom,T=t.tab==="local"?(s.yourGpus?.local||[]).find(i=>i.active):t.tab==="colab"?(s.yourGpus?.colab?.slots||[]).find(i=>i.active&&i.target===n?.cardId):null,c=t.quote,f=c?.confirmWord||"RENT",y=t.race?`Race ${t.race.length} GPUs`:b?c?`Rent for ${S(c.rateUsdHr??n.offer.totalUsdHr)} an hour`:"Get the price now":T?"Connect with these settings":"Start";return`
            <aside class="te-panel" style="background:var(--surface-sunken,var(--bg-2))">
              <div class="te-panel-head" style="margin-bottom:8px">
                <h2>Plan</h2>
                ${g?"":`<span class="te-pill ${a?$?"good":"bad":""}">${a?$?"Fits":"Does not fit":"Checking…"}</span>`}
              </div>
              ${a?`
                <div style="margin:8px 0 12px">
                  <div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:4px">
                    <span>GPU memory</span>
                    <strong style="font-family:var(--font-mono)">${a.maxVramGib} of ${a.vramCapGib} GB</strong>
                  </div>
                  <div class="te-meter"><i style="--pct:${d}%;--meter-color:${$?"var(--s-good)":"var(--s-serious)"}"></i></div>
                </div>`:""}
              <dl class="te-dl">
                <dt>GPU</dt><dd>${r(n.name)}</dd>
                <dt>Model</dt><dd>${r(e?.name||"–")}</dd>
                <dt>Leads</dt><dd>${m.instanceSlots} with ${H(g?m.ctx:m.ctx/Math.max(1,m.instanceSlots))} each</dd>
                ${a?`<dt>Speed</dt><dd>about ${Math.round(a.soloTps)} tok/s alone, ${Math.round(a.aggTps)} together</dd>`:""}
                <dt>Cost</dt><dd>${r(b&&c?`${S(c.rateUsdHr)}/h${c.totalUsd?` · ${S(c.totalUsd)}`:""}`:n.price)}</dd>
                <dt>Stops itself</dt><dd>${m.idleTimeout?`after ${m.idleTimeout} min without work`:"never"}</dd>
              </dl>
              ${(a?.criticalWarnings?.length?a.criticalWarnings:a?.possibleWarnings||[]).slice(0,2).map(i=>`<p class="te-inst-sub">${r(i)}</p>`).join("")}
              ${b&&c?`
                <div class="te-field" style="margin:12px 0">
                  <label>${r(c.text||c.summary||"This costs money until it stops.")} Type <code>${r(f)}</code> to start it.</label>
                  <input type="text" data-im-confirm value="${r(t.word)}" placeholder="${r(f)}">
                </div>`:""}
              ${b?"":`
                <div class="te-field" style="margin:12px 0">
                  <label>Connect</label>
                  <select data-im-connect>
                    <option value="new" ${t.connect==="new"?"selected":""}>A new lead</option>
                    <option value="none" ${t.connect==="none"?"selected":""}>Nobody yet, only start it</option>
                    ${N().map(i=>`<option value="${r(i.id)}" ${t.connect===i.id?"selected":""}>${r(i.name)}</option>`).join("")}
                  </select>
                </div>`}
              <button type="button" class="te-primary-btn" style="width:100%" data-im-launch ${t.busy||n.off&&!t.race||!e||!a&&!g||b&&c&&t.word.trim()!==f?"disabled":""}>${r(t.busy||y)}</button>
              ${T&&!t.race?`<button type="button" class="ctl-btn" style="width:100%;margin-top:8px" data-im-swap ${t.busy?"disabled":""}>Restart the running GPU with these settings</button>`:""}
              ${t.busy&&t.tab!=="rent"?'<button type="button" class="ctl-btn danger" style="width:100%;margin-top:8px" data-im-cancel>Cancel</button>':""}
              <p class="te-inst-sub" style="margin-top:8px">${r(t.busy?s.launchProgress?.message||"":t.note)}</p>
            </aside>`}function at(n,e){const{cards:s,card:a,models:m,model:b}=n,g=t.cfg,d=t.tab,$={rent:U(R)?.message||(P(R)?"No GPU can be rented right now.":"Reading the prices…"),hpc:"No cluster is set up on this computer.",local:"No GPU was found on this computer.",colab:"Google Colab is not set up on this computer."}[d];if(!a)return`<p class="te-inst-sub">${r($)}</p>`;const T=d==="rent"&&!t.allOffers?[...new Set([...s.slice(0,12),a])]:s,c=(i,o,l,p)=>`<div class="te-field"><label>${i}</label><select data-cfg="${o}">${(l.some(([u])=>String(u)===String(p))?l:[[p,o==="ctx"?H(p):String(p)],...l]).map(([u,k])=>`<option value="${r(u)}" ${String(u)===String(p)?"selected":""}>${r(k)}</option>`).join("")}</select></div>`,f=e.quantsByFamily?.[b?.family]||[],y=e.validInstanceSlots?.[`${a.cardId}:${b?.family}`]||[1,2,4,8,16];return`
          <div class="te-grid-2">
            <div>
              ${d==="colab"?st(e):""}
              <div class="te-panel-head" style="margin-bottom:10px">
                <h2>1. GPU</h2>
                ${d==="rent"?`<div class="te-seg-tabs">${[["all","All"],["nebius","Nebius"],["vast","Vast.ai"]].map(([i,o])=>`<button type="button" class="${t.vendor===i?"on":""}" data-vendor="${i}">${o}</button>`).join("")}</div>`:d==="colab"?`<button type="button" class="ctl-btn ${t.race?"armed":""}" data-race title="Asks for several GPUs and keeps the first one that is free">Race: first free GPU wins</button>`:""}
              </div>
              <div class="te-opt-grid" style="margin-bottom:16px">
                ${T.map(i=>`
                  <button type="button" class="te-opt-btn ${t.race?t.race.includes(i.id)?"on":"":i.id===a.id?"on":""}" data-im-gpu="${r(i.id)}" ${i.off&&!t.race?'style="opacity:.55"':""}>
                    <strong><span>${r(i.name)}</span><em>${r(i.price)}</em></strong>
                    <small>${r(i.note)}</small>
                  </button>`).join("")}
              </div>
              ${T.length<s.length?`<button type="button" class="ctl-btn" data-all-offers style="margin-bottom:16px">Show all ${s.length}</button>`:""}
              <div class="te-panel-head" style="margin-bottom:10px"><h2>2. Model and settings</h2></div>
              <div class="te-opt-grid" style="margin-bottom:14px">
                ${m.map(i=>`
                  <button type="button" class="te-opt-btn ${i.id===b?.id?"on":""}" data-im-model="${r(i.id)}" ${i.off?'style="opacity:.55"':""}>
                    <strong><span>${r(i.name)}</span></strong>
                    <small>${r(i.note)}</small>
                  </button>`).join("")||`<p class="te-inst-sub">${r(d==="rent"?U(F(a.offer))?.message||"Reading the models…":"No model fits this GPU.")}</p>`}
              </div>
              ${b?.presets.length?`
              <div class="te-seg-tabs" style="margin-bottom:14px;flex-wrap:wrap">
                ${b.presets.map(i=>`<button type="button" class="${i.id===t.presetId?"on":""}" data-im-preset="${r(i.id)}" title="${r([i.shortGoal,i.headline].filter(Boolean).join(" · "))}">${r(i.shortLabel||i.name)}</button>`).join("")}
              </div>`:""}
              ${b?`
              <div class="te-form-grid">
                ${d==="hpc"?"":c("Leads at once","instanceSlots",y.map(i=>[i,String(i)]),g.instanceSlots)}
                ${c(d==="hpc"?"Context for each agent":"Context for all together","ctx",(e.choices?.ctxOptions||[]).map(i=>[i.value,i.label]),g.ctx)}
                ${c("Agents at once","slots",(e.choices?.slots||[]).filter(Number).map(i=>[i,String(i)]),g.slots)}
                ${d==="hpc"?"":c("Memory format","kvType",(e.choices?.kvTypes||[]).map(i=>[i,xt[i]||i]),g.kvType)}
                ${f.length?c("Quality","quant",f.map(i=>[i.id,`${i.id.replace(/^UD-/,"")} · ${i.qualityPct}%`]),g.quant):""}
                ${c("Stops itself after","idleTimeout",(e.choices?.idle||[]).filter(i=>d!=="rent"||i>=5).map(i=>[i,i?`${i} min without work`:"Never"]),g.idleTimeout)}
              </div>`:""}
            </div>
            ${et(n,e)}
          </div>`}const st=n=>{const e=n.yourGpus?.colab?.accounts?.accounts||[];return e.length?`
              <div class="te-panel-head" style="margin-bottom:10px"><h2>Google account</h2></div>
              <div class="te-opt-grid" style="margin-bottom:16px">
                ${e.map(s=>`
                  <button type="button" class="te-opt-btn ${s.active?"on":""}" data-colab-pick="${r(s.key)}">
                    <strong><span>${r(s.account)}</span><em>${s.balance_cu?`${Math.round(s.balance_cu)} units`:"Free GPUs"}</em></strong>
                    <small>${s.authenticated===!1?"Needs a sign-in":s.active_assignments?`${s.active_assignments} running`:"Nothing running"}</small>
                  </button>`).join("")}
              </div>`:""};function nt(){const n=gt();return`
          <div class="te-row-list">
            ${N().filter(vt).map(s=>`
              <div class="te-row-item"><div><h3>${r(s.name)} <span class="te-pill good">Computer card</span></h3><p>${r($t(s.computerId))}</p></div><button type="button" class="ctl-btn" data-card="${r(s.id)}">Open</button></div>`).join("")}
            ${n.map(s=>`
              <div class="te-row-item"><div><h3>${r(s.name)} <span class="te-pill ${s.isolation!=="standard"?"good":""}">${r(s.isolationTier)}</span></h3><p>${r([s.computer,s.path].filter(Boolean).join(" · "))}</p></div><button type="button" class="ctl-btn" data-ws>Change</button></div>`).join("")}
          </div>
          <div style="margin-top:12px"><button type="button" class="te-primary-btn" data-ws>New sandbox</button></div>
          <p class="te-inst-sub" style="margin-top:8px">A sandbox is a workspace whose leads run in a fenced folder or in an encrypted VM of their own.</p>`}function ot(){const n=P(q,{maxAge:15e3})?.sessions;return n?`
          <div class="te-row-list">
            ${n.map(e=>`
              <div class="te-row-item" style="flex-wrap:wrap">
                <div>
                  <h3>${r(e.title||e.label||e.sid.slice(0,8))} ${e.active?'<span class="te-pill good">Open</span>':""}${e.linkedLeadId?'<span class="te-pill">In TEHarness</span>':""}</h3>
                  <p>${r([e.model,e.messageCount?`${e.messageCount} messages`:"",yt(e.updatedAt),e.cwd].filter(Boolean).join(" · "))}</p>
                </div>
                ${e.linkedLeadId&&N().some(s=>s.id===e.linkedLeadId)?`<button type="button" class="ctl-btn" data-solo-open="${r(e.linkedLeadId)}">Open the lead</button>`:`<button type="button" class="ctl-btn" data-solo-dock="${r(e.sid)}">Move into TEHarness</button>`}
              </div>`).join("")||'<p class="te-inst-sub">No TESolo chats outside TEHarness. To move a lead out, choose “Open in TESolo” in its chat.</p>'}
          </div>`:`<p class="te-inst-sub">${r(U(q)?.message||"Reading from the hub…")}</p>`}function it(){const n=rt(),e=U(z),s=n?ct():[],a=!["vm","tesolo"].includes(t.tab),m=n&&a?Z(n):null;return{html:`
      <div class="te-page-head">
        <div>
          <h1>Agent Launcher</h1>
          <p class="te-page-lede">GPUs, sandboxes and TESolo chats that run now, and a way to start more.</p>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button type="button" class="ctl-btn" data-im-refresh>Refresh</button>
          <a class="te-launch-btn" href="#/computers">${M.local}<span>Computers</span></a>
        </div>
      </div>

      <section class="te-panel">
        <div class="te-panel-head">
          <h2>Running now (${s.length})</h2>
        </div>
        <div class="te-cards-row">${n?tt(s):`<p class="te-inst-sub">${r(e?.message||"Reading from the hub…")}</p>`}</div>
      </section>

      <section class="te-panel">
        <div class="te-panel-head" style="flex-wrap:wrap">
          <h2>Start more</h2>
          <div class="te-seg-tabs" role="tablist">
            ${kt.map(d=>`<button type="button" class="${t.tab===d.id?"on":""}" data-im-tab="${d.id}">${r(d.label)}</button>`).join("")}
          </div>
        </div>
        ${t.tab==="vm"?nt():t.tab==="tesolo"?ot():m?at(m,n):""}
      </section>`,wire:()=>{const d=(o,l,p)=>G.querySelectorAll(o).forEach(u=>u.addEventListener(l,()=>p(u))),$=(o,l,p=" ",u=()=>{})=>{o.disabled=!0,O(l,p).then(k=>{k&&u(k),h.now()})},T=o=>s.find(l=>l.id===o);if(d("[data-im-refresh]","click",()=>{w("/api/instances/"),w(q)}),d("[data-open-comp]","click",o=>{const l=T(o.dataset.openComp),p=l.kind==="local"?null:ut().find(u=>u.kind==="gpu"||u.kind==="hpc"?u.label.includes(l.name)||u.label.includes(l.gpu):!1);v(p?`#/computers/${encodeURIComponent(p.id)}`:"#/computers")}),d("[data-join]","click",o=>{const l=T(o.dataset.join),p=l.kind==="colab"?n.yourGpus.colab.slots.find(u=>u.slot===l.slot):null;$(o,()=>l.kind==="local"||l.kind==="colab"?x("attach",{slot:l.slot,allocationId:p?.allocationId,target:l.kind==="local"?"desktop":l.target,leadAction:"spawn"},12e4):x("rentals/join",{id:l.managedId||l.id,model:l.model,instanceSlots:1,ctx:l.ctxTokens||65536,outputLimit:8192,leadAction:"spawn"},12e4),"The new lead is ready",I)}),d("[data-stop-inst]","click",o=>{const l=T(o.dataset.stopInst);l.kind==="colab"&&!globalThis.confirm(`Stop ${l.name}?${l.leads.length?`

${l.leads.join(", ")} ${l.leads.length===1?"uses":"use"} it.`:""}`)||$(o,()=>mt(l),`${l.name} is stopping`,()=>w("/api/instances/"))}),d("[data-im-tab]","click",o=>{t.tab=o.dataset.imTab,t.race=null,t.note="",h.now()}),d("[data-card]","click",o=>void bt(N().find(l=>l.id===o.dataset.card))),d("[data-ws]","click",()=>ft("workspaces")),d("[data-solo-dock]","click",o=>$(o,()=>L("/api/tesolo/dock",{method:"POST",body:{sid:o.dataset.soloDock},timeoutMs:6e4}),"The chat is a lead now",l=>{w(q),I(l)})),d("[data-solo-open]","click",o=>K(o.dataset.soloOpen)),!m?.card){d("[data-vendor]","click",o=>{t.vendor=o.dataset.vendor,h.now()});return}const{card:c,model:f}=m;d("[data-vendor]","click",o=>{t.vendor=o.dataset.vendor,h.now()}),d("[data-all-offers]","click",()=>{t.allOffers=!0,h.now()}),d("[data-colab-pick]","click",o=>$(o,()=>x("accounts/use",{profile:o.dataset.colabPick})," ")),d("[data-race]","click",()=>{t.race=t.race?null:m.cards.filter(o=>!o.off).slice(0,3).map(o=>o.id),h.now()}),d("[data-im-gpu]","click",o=>{const l=o.dataset.imGpu;t.race?t.race=t.race.includes(l)?t.race.filter(p=>p!==l):[...t.race,l]:t.cards[t.tab]=l,h.now()}),d("[data-im-model]","click",o=>{t.models[t.tab]=o.dataset.imModel,h.now()}),d("[data-im-preset]","click",o=>{E(f.presets.find(l=>l.id===o.dataset.imPreset),c,f),h.now()}),d("[data-cfg]","change",o=>{const l=o.dataset.cfg;t.cfg[l]=["kvType","quant"].includes(l)?o.value:Number(o.value),t.presetId=null,t.quote=null,t.word="",o.blur(),Q(c,f),h.now()}),d("[data-im-connect]","change",o=>{t.connect=o.value,o.blur()}),d("[data-im-confirm]","input",o=>{t.word=o.value,G.querySelector("[data-im-launch]").disabled=o.value.trim()!==(t.quote.confirmWord||"RENT")});const y=(o,l,p,u=()=>{})=>{t.busy=o,t.note="",h.now();const k=setInterval(()=>w(z),5e3);O(l,p).then(W=>{clearInterval(k),t.busy="",W&&u(W),w("/api/instances/"),h.now()})},i=()=>t.estimate?.hardOom?globalThis.confirm("This does not fit in the memory of the GPU and will probably fail. Start it anyway?")?{forceMemory:!0}:null:{};d("[data-im-launch]","click",()=>{if(t.tab==="rent"){if(!t.quote){y("Asking for the price…",()=>x("rentals/quote",B(c,f),9e4)," ",k=>{t.quote=k.quote,k.quote?.estimate&&(t.estimate=k.quote.estimate)});return}const p=t.quote,u=t.word.trim();y("Renting…",()=>x("rentals/rent",B(c,f,{confirm:u,maxUsdHr:p.rateUsdHr}),3e5),`${c.name} is starting`,()=>{t.quote=null,t.word="",t.note="It appears under “Running now” when it is ready."});return}if(t.tab==="hpc"){y("Starting…",()=>x("hpcc/launch",{slot:c.slot.slot,model:f.id,slots:t.cfg.slots,ctx:t.cfg.ctx,idleTimeout:t.cfg.idleTimeout,...V()},33e4),p=>p.summary||`${c.name} is starting`,I);return}const o=i();if(!o)return;const l={..._(c,f),...V(),...o};if(t.race){if(!t.race.length){ht("Choose at least one GPU");return}y("Asking for the first free GPU…",()=>x("race",{...l,targets:t.race},12e5),p=>p.summary||"A GPU is ready",I);return}y(`Starting ${c.name}…`,()=>x("launch",l,12e5),p=>p.summary||`${c.name} is ready`,I)}),d("[data-im-swap]","click",()=>{const o=t.tab==="local"?n.yourGpus.local.find(u=>u.active):n.yourGpus.colab.slots.find(u=>u.active&&u.target===c.cardId),l=(o.boundLeads||[]).map(u=>u.name);if(!globalThis.confirm(`Restart the model on ${c.name}?

${l.length?`${l.join(", ")} ${l.length===1?"uses":"use"} it and will be cut off in the middle of a turn.`:"Nobody uses it now."}`))return;const p=i();p&&y("Restarting…",()=>x("hot-swap",{..._(c,f),slot:o.slot,allocationId:o.allocationId,...p},12e5),u=>u.summary||"The new settings are on")}),d("[data-im-cancel]","click",()=>void O(()=>x("cancel",{}),"Cancelled"))}}}const h=dt(G,it,{every:2e3});return{el:C,destroy(){clearTimeout(A),h.end()}}}export{St as instancesView};
