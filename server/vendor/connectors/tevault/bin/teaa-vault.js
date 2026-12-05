#!/usr/bin/env node
// TEVault: standalone MCP server over stdio. No network listener, no
// network client. Configuration is environment only:
//   TEAA_VAULT_HOME, TEAA_VAULT_GROUPS (use,admin),
//   TEAA_VAULT_KEY_FILE or TEAA_VAULT_PASSPHRASE_FILE,
//   TEAA_VAULT_LEAD_POLICY, TEAA_VAULT_PRINCIPAL,
//   TEAA_VAULT_FIREFOX_PRIMARY_PASSWORD_FILE.
import fs from 'node:fs';
import { serve } from '../src/mcp.js';

const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
await serve({
  version: pkg.version,
  getVault: async () => {
    const { createVault } = await import('../src/vault.js');
    const { createInlineCdpBridge } = await import('../src/browser-chrome.js');
    return createVault({ ...createInlineCdpBridge({ env: process.env }) });
  },
});
