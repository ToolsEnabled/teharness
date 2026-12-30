// TEHarness enforces this on workspace-bound vaults and on its shared launcher.
export function browserCredentialsBlocked(env = process.env) {
  return Boolean(env.TESI_PRODUCT_TREE || env.TESI_LEAD_NAME || env.TESI_WORKSPACE_ID)
    || env.TEVAULT_BROWSER_CREDENTIALS === 'disabled';
}

export const VAULT_INSPECTION_TOOLS = new Set(['vault_list', 'vault_login_status', 'vault_card_inventory']);
const STORAGE_TOOLS = new Set([
  'vault_save_login', 'vault_save_card', 'vault_remove_card',
  'vault_grant', 'vault_revoke', 'vault_remove', 'vault_signup_profile',
  'vault_spend_policy', 'vault_spend_authorize', 'vault_oauth_connect',
  'vault_mcp_call', 'vault_approval_resolve',
  'vault_x402_wallet', 'vault_x402_pay', 'vault_pay_checkout',
]);

export function vaultStorageOnly(name) {
  return VAULT_INSPECTION_TOOLS.has(name) || STORAGE_TOOLS.has(name);
}

export const BROWSER_CREDENTIALS_DISABLED = Object.freeze({
  ok: false,
  code: 'TESI_BROWSER_CREDENTIALS_DISABLED',
  detail: 'Browser credentials are disabled in TEHarness. Open the site in the existing regular Firefox and hand off sign-in to its owner.',
});
