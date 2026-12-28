import{e as L,dY as C,aL as M,fo as P,es as T,e0 as o,e5 as f,e6 as h,ew as U,fp as $}from"./index-iecRrE2_.js";import"./vendor-markdown-IkDCUhEj.js";const D="#/vault",N=[["logins","Logins"],["cards","Cards"],["tokens","API keys"],["records","Records"]],g={ask:"Ask me",allowlisted:"Pay only on sites I allowed",deny:"Never pay"},j=c=>[c.hasLogin&&"Password",c.hasSession&&"Signed in",c.hasPasskey&&"Passkey",c.hasTotp&&"Code"].filter(Boolean),i=(c,m,l="")=>`<div class="te-field"><label>${m}</label><input name="${c}" autocomplete="off" ${l}></div>`;function B(){const c=L('<div class="view-pad vault-page"><div class="vault-shell" data-vault-shell></div></div>'),m=c.querySelector("[data-vault-shell]"),l={tab:"logins",query:"",adding:null};function w(){return`
            <form data-vault-form style="padding:14px 16px;border-bottom:1px solid var(--line)">
              <div class="te-form-grid">${{logins:`${i("site","Site",`value="${o(l.adding.site||"")}" placeholder="example.com" required`)}${i("username","User name or email",`value="${o(l.adding.username||"")}" required`)}${i("password","Password",'type="password" required')}${i("label","Name in the list (optional)")}`,cards:`${i("label","Name in the list","required")}${i("cardholderName","Name on the card","required")}${i("number","Card number",'type="password" inputmode="numeric" required')}${i("expMonth","Month",'inputmode="numeric" placeholder="MM" required')}${i("expYear","Year",'inputmode="numeric" placeholder="YYYY" required')}${i("cvc","Security code",'type="password" inputmode="numeric" required')}${i("billingZip","Billing ZIP (optional)")}`,tokens:`${i("site","Site",'placeholder="api.example.com" required')}${i("label","Name in the list","required")}${i("token","Key",'type="password" required')}${i("scopes","What it may do (optional)")}`}[l.tab]}</div>
              <div style="display:flex;gap:8px;margin-top:12px"><button type="submit" class="te-primary-btn">${l.adding.replace?"Replace":"Save"}</button><button type="button" class="ctl-btn" data-vault-cancel>Cancel</button></div>
            </form>`}function S(u){const p=l.query.trim().toLowerCase(),s=(...e)=>!p||e.some(a=>String(a||"").toLowerCase().includes(p)),y=(e,a,t,d)=>`
              <div class="te-row-item" style="padding:12px 16px">
                <div style="min-width:0"><h3>${o(e)} ${t.map(n=>`<span class="te-pill">${o(n)}</span>`).join(" ")}</h3>${a?`<p>${o(a)}</p>`:""}</div>
                <div style="display:flex;gap:6px">${d}</div>
              </div>`,v=(e,a,t)=>`<button type="button" class="ctl-btn danger" data-vault-del="${o(e)}" data-body="${o(JSON.stringify(a))}" data-name="${o(t)}">Remove</button>`;return{logins:()=>(u.sites||[]).flatMap(e=>(e.accounts||[]).filter(a=>s(e.site,a.label)).map(a=>y(e.site,a.label,j(a),`<button type="button" class="ctl-btn" data-vault-edit data-site="${o(e.site)}" data-user="${o(/reset-pending/i.test(a.label)?"":a.label)}">Change</button>${v("",{action:"delete_login",site:e.site,label:a.label},`${a.label} on ${e.site}`)}`))),cards:()=>(u.cards||[]).filter(e=>s(e.label,e.brand)).map(e=>y(e.label,`${e.brand} ending in ${e.last4} · ${e.expMonth}/${e.expYear}`,[],v("cards",{action:"delete_card",ref:e.ref,label:e.label},e.label))),tokens:()=>(u.tokens||[]).filter(e=>s(e.site,e.label,e.kind)).map(e=>y(e.site,[e.label,(e.scopes||[]).join(", ")].filter(Boolean).join(" · "),[],e.label?v("tokens",{action:"delete_token",site:e.site,label:e.label},`${e.label} for ${e.site}`):"")),records:()=>(u.records||[]).filter(e=>s(e.title,e.site)).map(e=>y(e.title,[e.site,(e.fields||[]).map(a=>a.label).join(", ")].filter(Boolean).join(" · "),[],v("records",{action:"delete_record",ref:e.ref},e.title)))}[l.tab]().join("")||`<p class="vault-notice">${p?"Nothing matches.":"Nothing saved here yet."}</p>`}function x(){const u=M()?.execMode,p=!!(u&&u!=="live-cli"),s=p?null:P(),y=p?null:T("/api/vault")?.message,v=(a,t)=>`<div class="vault-fact"><dt>${a}</dt><dd>${s?t:"–"}</dd></div>`;return{html:`
      <header class="vault-header">
        <div class="vault-title">
          <h1 class="vault-h1">Vault</h1>
          <p class="vault-lede">Logins, cards and keys that your agents may use without seeing them. Values stay encrypted on the hub computer and are never shown here.</p>
        </div>
        <div class="vault-header-actions">
          ${p?'<button type="button" class="te-primary-btn" data-vault-live>Switch to Live CLI</button>':`<button type="button" class="ctl-btn" data-vault-refresh>Refresh</button>
          ${l.tab==="records"?"":`<button type="button" class="ctl-btn vault-primary" data-vault-add ${s?"":"disabled"}>${{logins:"Add a login",cards:"Add a card",tokens:"Add a key"}[l.tab]}</button>`}`}
        </div>
      </header>
      <div class="vault-layout">
        <div class="vault-main">
          <dl class="vault-facts">
            ${v("Sites",s?.sites?.length||0)}${v("Logins",s?.logins?.length||0)}${v("Cards and keys",(s?.cards?.length||0)+(s?.tokens?.length||0))}
          </dl>
          <section class="vault-panel">
            <div class="vault-panel-head">
              <div class="te-seg-tabs" role="tablist">${N.map(([a,t])=>`<button type="button" class="${l.tab===a?"on":""}" data-vault-tab="${a}">${t}</button>`).join("")}</div>
            </div>
            <div class="vault-toolbar">
              <label class="vault-search"><span class="vault-field-label">Search</span><input type="search" data-vault-search value="${o(l.query)}" placeholder="Site or name"></label>
            </div>
            ${l.adding?w():""}
            ${s?`<div class="te-row-list">${S(s)}</div>`:p?'<div class="vault-notice" role="status"><p style="margin:0 0 10px">Vault access is paused while TEHarness is in Preview mode. Switch to Live CLI mode to view or manage encrypted logins, cards, and keys.</p><button type="button" class="te-primary-btn" data-vault-live>Switch to Live CLI</button></div>':`<p class="vault-notice" role="status">${o(y||"Reading the vault…")}</p>`}
          </section>
        </div>
        <aside class="vault-aside">
          <h2 class="vault-aside-title">Payments by agents</h2>
          <form data-vault-policy>
            <div class="te-field" style="margin-bottom:10px"><label>When an agent wants to pay</label>
              <select name="approvalMode">${[...new Set([...Object.keys(g),s?.policy?.approvalMode||"ask"])].map(a=>`<option value="${o(a)}" ${a===s?.policy?.approvalMode?"selected":""}>${o(g[a]||a)}</option>`).join("")}</select></div>
            ${i("maxPerTransactionUsd","Most for one payment (USD)",`type="number" min="0" step="1" value="${o(s?.policy?.maxPerTransactionUsd??0)}"`)}
            <div style="height:10px"></div>
            ${i("dailyCapUsd","Most in one day (USD)",`type="number" min="0" step="1" value="${o(s?.policy?.dailyCapUsd??0)}"`)}
            <button type="submit" class="ctl-btn" style="margin-top:12px" ${s?"":"disabled"}>Save</button>
          </form>
        </aside>
      </div>`,wire:()=>{const a=(t,d,n)=>m.querySelectorAll(t).forEach(b=>b.addEventListener(d,q=>n(b,q)));a("[data-vault-refresh]","click",()=>f("/api/vault")),a("[data-vault-live]","click",t=>{t.disabled=!0,h(()=>U("/api/settings",{method:"POST",body:{execMode:"live-cli"}}),"Switched to Live CLI mode").then(d=>{d&&f("/api/vault"),r.now()})}),a("[data-vault-tab]","click",t=>{l.tab=t.dataset.vaultTab,l.adding=null,r.now()}),a("[data-vault-search]","input",t=>{l.query=t.value;const d=t.selectionStart;r.now();const n=m.querySelector("[data-vault-search]");n.focus(),n.setSelectionRange(d,d)}),a("[data-vault-add]","click",()=>{l.adding={},r.now(),m.querySelector("[data-vault-form] input").focus()}),a("[data-vault-cancel]","click",()=>{l.adding=null,r.now()}),a("[data-vault-edit]","click",t=>{l.adding={site:t.dataset.site,username:t.dataset.user,replace:!0},r.now(),m.querySelector("[data-vault-form] [name=password]").focus()}),a("[data-vault-del]","click",t=>{globalThis.confirm(`Remove ${t.dataset.name} from the vault? This cannot be undone.`)&&(t.disabled=!0,h(()=>$(t.dataset.vaultDel,JSON.parse(t.dataset.body)),"Removed").then(()=>r.now()))}),a("[data-vault-form]","submit",(t,d)=>{d.preventDefault();const n=Object.fromEntries(new FormData(t));for(const b of t.querySelectorAll("[type=password]"))b.value="";l.tab==="logins"&&(n.replace=!!l.adding.replace),l.tab==="tokens"&&(n.scopes=n.scopes.split(",").map(b=>b.trim()).filter(Boolean)),h(()=>$(l.tab,n),"Saved").then(b=>{b&&(l.adding=null,r.now())})}),a("[data-vault-policy]","submit",(t,d)=>{d.preventDefault();const n=Object.fromEntries(new FormData(t));h(()=>$("policy",{approvalMode:n.approvalMode,maxPerTransactionUsd:Number(n.maxPerTransactionUsd),dailyCapUsd:Number(n.dailyCapUsd)}),"Saved").then(()=>r.now())})}}}const r=C(m,x,{every:3e3});return{el:c,destroy:r.end}}export{D as VAULT_ROUTE,B as vaultView};
