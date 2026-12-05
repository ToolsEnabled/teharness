#!/usr/bin/env node
// TEVault uses the original encrypted store; renaming never relocates keys.
for (const [k,v] of Object.entries(process.env)) {
  if(k.startsWith('TEVAULT_')) process.env['TEAA_VAULT_'+k.slice(8)] = v;
}
const cmd = process.argv[2];
if(process.argv.includes('--help')) {
 console.log('TEVault — opaque credentials for agents\nUsage: tevault [mcp|list|token count SITE|token save/replace/status SITE ACCOUNT NAME KIND|ensure-auth <site> [account] [--url=<url>] [--sso-site=<site>] [--sso-account=<acct>] [--passkey-wait-ms=300000] [--person-wait-ms=300000] [--export-profile] [--no-capture-inline]|refresh [site] [account]|wait-passkey <site> [account] [--timeout-ms=300000]|migrate|downgrade-schema1|key-store status|key-store migrate --to os|file]\nDefault: MCP over stdio. list: safe site and account inventory.\nrefresh [site] [account]: probe and persist refreshed/parent-domain cookies for stored sessions (values-free JSON output).\nmigrate: convert a schema-1 store (TEVault 0.1.x, one account per site) to schema 2 (several accounts per site) after a verified backup; prints counts only.\ndowngrade-schema1: rollback helper for TEVault 0.1.1; backs up the schema-2 store, then writes schema 1 (one login and one session per site).\nkey-store: where the vault key lives. New vaults use the OS credential store on macOS (Keychain) and Windows (DPAPI) when it answers without a prompt, else vault.key (0600); Linux uses vault.key unless TEVAULT_KEY_STORE=os (Secret Service). TEVAULT_KEY_STORE=auto|os|file. "migrate --to os|file" moves an existing key after proving the vault opens with the new copy.\nUse vault_sign_in, vault_fill, vault_capture through MCP; passwords and cookies never return.\nTEVAULT_* and original TEAA_VAULT_* variables are supported.\nThe existing encrypted store remains ~/.local/share/teaa-vault.');
} else if (cmd === 'token') {
 const {serviceToken}=await import('../src/service-token.js');
 try {
   console.log(JSON.stringify({ok:true, ...await serviceToken(process.argv.slice(3))}));
 } catch (error) {
   const known = ['ARGUMENT_INVALID','PROTECTED_STDIN_REQUIRED','INPUT_INVALID','SCOPE_DENIED','EXISTING_VAULT_REQUIRED','STORE_UNREADABLE','ALREADY_STORED','MISSING','BINDING_MISMATCH','READBACK_FAILED'];
   console.error(JSON.stringify({ok:false, code:known.includes(error.message) ? error.message : 'REFUSED'}));
   process.exitCode = 2;
 }
} else if (cmd === 'list') {
 const {createVault}=await import('../src/vault.js'); const {createInlineCdpBridge}=await import('../src/browser-chrome.js'); const v=createVault({...createInlineCdpBridge({env:process.env})});
 try { console.log(JSON.stringify(await v.call('vault_list',{}))); } finally {await v.closeAll();}
} else if (cmd === 'refresh') {
 const {createVault}=await import('../src/vault.js'); const {createInlineCdpBridge}=await import('../src/browser-chrome.js'); const v=createVault({...createInlineCdpBridge({env:process.env})});
 const siteArg = process.argv[3] || null;
 const accArg = process.argv[4] || null;
 try {
  if (siteArg && accArg) {
   const r = await v.call('vault_login_status', { site: siteArg, account: accArg });
   console.log(JSON.stringify(r));
   if (!r.ok || r.probe !== 'valid') process.exitCode = 1;
  } else if (siteArg) {
   const inv = await v.call('vault_list', {});
   if (!inv.ok) { console.log(JSON.stringify(inv)); process.exitCode = 2; }
   else {
    const entry = inv.sites.find(s => s.site === siteArg.toLowerCase());
    const targets = (entry?.accounts || []).filter(a => a.has.includes('session'));
    const results = [];
    for (const a of targets) results.push(await v.call('vault_login_status', { site: entry.site, account: a.label }));
    console.log(JSON.stringify({ ok: true, site: siteArg.toLowerCase(), results }));
   }
  } else {
   console.error('Usage: tevault refresh <site> [account]'); process.exitCode = 2;
  }
 } finally { await v.closeAll(); }
} else if (cmd === 'ensure-auth') {
 const {createVault}=await import('../src/vault.js'); const {createInlineCdpBridge}=await import('../src/browser-chrome.js'); const v=createVault({...createInlineCdpBridge({env:process.env})});
 const rest = process.argv.slice(3);
 const pos = rest.filter(a => !a.startsWith('--'));
 const flagVal = prefix => { const hit = rest.find(a => a.startsWith(prefix)); return hit ? hit.slice(prefix.length) : null; };
 const siteArg = pos[0] || null;
 const accArg = pos[1] || null;
 const urlArg = flagVal('--url=');
 const ssoSiteArg = flagVal('--sso-site=');
 const ssoAccArg = flagVal('--sso-account=');
 const pwRaw = flagVal('--passkey-wait-ms=');
 const passkeyWaitMs = pwRaw !== null ? Math.max(0, Math.min(Number(pwRaw) || 0, 300000)) : undefined;
 const personRaw = flagVal('--person-wait-ms=');
 const personWaitMs = personRaw !== null ? Math.max(0, Math.min(Math.floor(Number(personRaw)) || 0, 900000)) : undefined;
 const exportProfile = rest.includes('--export-profile');
 const captureInline = !rest.includes('--no-capture-inline');
 try {
  if (!siteArg) { console.error('Usage: tevault ensure-auth <site> [account] [--url=<url>] [--sso-site=<site>] [--sso-account=<acct>] [--passkey-wait-ms=300000] [--person-wait-ms=300000] [--export-profile] [--no-capture-inline]'); process.exitCode = 2; }
  else {
   const callArgs = { site: siteArg, ...(accArg ? { account: accArg } : {}), ...(urlArg ? { url: urlArg } : {}), ...(ssoSiteArg ? { sso_site: ssoSiteArg } : {}), ...(ssoAccArg ? { sso_account: ssoAccArg } : {}), ...(passkeyWaitMs !== undefined ? { passkey_wait_ms: passkeyWaitMs } : {}), ...(personWaitMs !== undefined ? { person_wait_ms: personWaitMs } : {}), ...(exportProfile ? { export_profile: true } : {}), ...(!captureInline ? { capture_inline: false } : {}) };
   const r = await v.call('vault_ensure_auth', callArgs);
   console.log(JSON.stringify(r));
   if (!r?.ok) process.exitCode = r?.state === 'passkey_pending' ? 3 : (r?.state === 'needs_person' ? 4 : 1);
  }
 } finally { await v.closeAll(); }
} else if (cmd === 'wait-passkey') {
 const {createVault}=await import('../src/vault.js'); const {createInlineCdpBridge}=await import('../src/browser-chrome.js'); const v=createVault({...createInlineCdpBridge({env:process.env})});
 const pos = process.argv.slice(3).filter(a => !a.startsWith('--'));
 const siteArg = pos[0] || null;
 const accArg = pos[1] || null;
 const tmArg = process.argv.slice(3).find(a => a.startsWith('--timeout-ms='));
 const timeoutMs = tmArg ? Math.max(0, Math.min(Number(tmArg.slice('--timeout-ms='.length)) || 300000, 300000)) : 300000;
 try {
  if (!siteArg) { console.error('Usage: tevault wait-passkey <site> [account] [--timeout-ms=300000]'); process.exitCode = 2; }
  else {
   const r = await v.call('vault_sign_in', { site: siteArg, ...(accArg ? { account: accArg } : {}), passkey_wait_ms: timeoutMs });
   console.log(JSON.stringify(r));
   if (!r.ok) process.exitCode = r.state === 'passkey_pending' ? 3 : 1;
  }
 } finally { await v.closeAll(); }
} else if (cmd === 'key-store') {
 // tevault key-store status | migrate --to os|file   (key-store.js; prints names and counts only, never the key)
 const {Store, defaultHome}=await import('../src/store.js');
 const sub = process.argv[3] || 'status';
 const toIdx = process.argv.indexOf('--to');
 try {
  const s=new Store(defaultHome(process.env), process.env);
  if (sub === 'status') console.log(JSON.stringify(s.keyStoreStatus()));
  else if (sub === 'migrate') console.log(JSON.stringify(s.migrateKeyStore(toIdx > 0 ? process.argv[toIdx + 1] : '')));
  else { console.error('Usage: tevault key-store status | tevault key-store migrate --to os|file'); process.exitCode = 2; }
 } catch (e) { console.log(JSON.stringify({ ok:false, code: typeof e?.code === 'string' ? e.code : 'VAULT_ERROR', message: typeof e?.message === 'string' ? e.message : undefined })); process.exitCode=2; }
} else if (cmd === 'migrate' || cmd === 'downgrade-schema1') {
 const {Store, defaultHome}=await import('../src/store.js');
 try {
  const s=new Store(defaultHome(process.env), process.env);
  console.log(JSON.stringify(cmd === 'migrate' ? s.migrate() : s.downgrade()));
 } catch (e) { console.log(JSON.stringify({ ok:false, code: typeof e?.code === 'string' ? e.code : 'VAULT_ERROR' })); process.exitCode=2; }
} else if (cmd === 'signup-profile') {
 const {createVault}=await import('../src/vault.js'); const {createInlineCdpBridge}=await import('../src/browser-chrome.js'); const v=createVault({...createInlineCdpBridge({env:process.env})});
 const rest = process.argv.slice(3);
 const flagVal = prefix => { const hit = rest.find(a => a.startsWith(prefix)); return hit ? hit.slice(prefix.length) : undefined; };
 const email = flagVal('--email=');
 const name = flagVal('--name=');
 const phone = flagVal('--phone=');
 const mode = flagVal('--mode=');
 const callArgs = {};
 if (email !== undefined) callArgs.default_email = email;
 if (name !== undefined) callArgs.full_name = name;
 if (phone !== undefined) callArgs.phone = phone;
 if (mode !== undefined) callArgs.credential_mode = mode;
 if (rest.includes('--clear-standard-password')) callArgs.action = 'clear_standard_password';
 try {
  const r = await v.call('vault_signup_profile', callArgs);
  console.log(JSON.stringify(r));
  if (!r?.ok) process.exitCode = 1;
 } finally { await v.closeAll(); }
} else if (cmd === 'discover-account') {
 const {createVault}=await import('../src/vault.js'); const {createInlineCdpBridge}=await import('../src/browser-chrome.js'); const v=createVault({...createInlineCdpBridge({env:process.env})});
 const rest = process.argv.slice(3);
 const pos = rest.filter(a => !a.startsWith('--'));
 const flagVal = prefix => { const hit = rest.find(a => a.startsWith(prefix)); return hit ? hit.slice(prefix.length) : undefined; };
 const siteArg = pos[0] || null;
 const targetUrlArg = pos[1] || flagVal('--target-url=');
 try {
  if (!siteArg || !targetUrlArg) { console.error('Usage: tevault discover-account <site> <target_url> [--sso-site=<site>] [--expect-text=<txt>] [--expect-selector=<sel>] [--export-profile]'); process.exitCode = 2; }
  else {
   const r = await v.call('vault_discover_account', {
    site: siteArg,
    target_url: targetUrlArg,
    ...(flagVal('--sso-site=') ? { sso_site: flagVal('--sso-site=') } : {}),
    ...(flagVal('--expect-text=') ? { expect_text: flagVal('--expect-text=') } : {}),
    ...(flagVal('--expect-selector=') ? { expect_selector: flagVal('--expect-selector=') } : {}),
    ...(flagVal('--reject-text=') ? { reject_text: flagVal('--reject-text=') } : {}),
    ...(rest.includes('--export-profile') ? { export_profile: true } : {}),
   });
   console.log(JSON.stringify(r));
   if (!r?.ok) process.exitCode = 1;
  }
 } finally { await v.closeAll(); }
} else if (cmd === 'spend-policy') {
 const {createVault}=await import('../src/vault.js'); const {createInlineCdpBridge}=await import('../src/browser-chrome.js'); const v=createVault({...createInlineCdpBridge({env:process.env})});
 const sub = process.argv[3] || 'get';
 try {
  if (sub === 'get') {
   console.log(JSON.stringify(await v.call('vault_spend_policy', { action: 'get' })));
  } else if (sub === 'set') {
   const chunks = []; for await (const c of process.stdin) chunks.push(c);
   const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
   const r = await v.call('vault_spend_policy', { action: 'set', ...body });
   console.log(JSON.stringify(r));
   if (!r?.ok) process.exitCode = 1;
  } else {
   console.error('Usage: tevault spend-policy [get|set]'); process.exitCode = 2;
  }
 } finally { await v.closeAll(); }
} else if (cmd === 'approval') {
 const {createVault}=await import('../src/vault.js'); const {createInlineCdpBridge}=await import('../src/browser-chrome.js'); const v=createVault({...createInlineCdpBridge({env:process.env})});
 const sub = process.argv[3] || 'list';
 try {
  if (sub === 'list') {
   console.log(JSON.stringify(await v.call('vault_spend_policy', { action: 'get' })));
  } else if (sub === 'resolve') {
   const approvalId = process.argv[4];
   const decision = process.argv[5];
   const r = await v.call('vault_approval_resolve', { approval_id: approvalId, decision });
   console.log(JSON.stringify(r));
   if (!r?.ok) process.exitCode = 1;
  } else {
   console.error('Usage: tevault approval [list|resolve <apr_id> <approve_once|approve_and_allowlist|deny>]'); process.exitCode = 2;
  }
 } finally { await v.closeAll(); }
} else if(process.argv.length<3 || cmd==='mcp') {
 await import('./teaa-vault.js');
} else {console.error('Unknown command. Use tevault --help.');process.exitCode=2;}
