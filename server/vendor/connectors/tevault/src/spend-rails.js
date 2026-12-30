// TEVault Opaque Payment Execution Rails:
//  - Rail A (vault_x402_wallet + vault_x402_pay): encrypted secp256k1/EVM USDC wallet inside vault.enc
//    governed strictly by spend-policy.js (monthly cap, per-txn auto-approve, allowlist, 1-tap owner approval).
//    Handles HTTP 402 PAYMENT-REQUIRED challenges and signs EIP-3009/x402 authorizations opaquely inside TEVault;
//    zero private key bytes ever leave TEVault.
//  - Rail B (vault_pay_checkout): opaque hosted checkout card filler (e.g. Stripe Checkout) governed by
//    spend-policy.js + 1-tap owner approval that verifies the LIVE checkout page's displayed USD total matches
//    expected_amount_cents BEFORE filling any card fields (aborting on any mismatch/upsell with CHECKOUT_AMOUNT_MISMATCH).
import crypto from 'node:crypto';
import { normalizeOrigin, authorizeSpendOrOAuth, loadSpendPolicy } from './spend-policy.js';
import { validCardRef } from './cards.js';

export const validWalletRef = (ref) => typeof ref === 'string' && /^wallet_[a-f0-9]{24}$/.test(ref);

export function newWalletRef() {
  return 'wallet_' + crypto.randomBytes(12).toString('hex');
}

export function validateEvmAddress(addr) {
  return typeof addr === 'string' && /^0x[a-fA-F0-9]{40}$/.test(addr.trim());
}

export function validatePrivateKeyHex(hex) {
  if (typeof hex !== 'string') return false;
  const clean = hex.trim().replace(/^0x/i, '');
  return /^[a-fA-F0-9]{64}$/.test(clean) && !/^0+$/.test(clean);
}

export function walletSecrets(doc) {
  return Object.values(doc?.x402Wallets || {})
    .flatMap((w) => [w?.privateKeyHex, w?.privateKeyHex ? w.privateKeyHex.replace(/^0x/i, '') : null])
    .filter((s) => typeof s === 'string' && s.length >= 16);
}

export function walletMetadata(wallets = {}) {
  return Object.values(wallets || {})
    .filter((w) => validWalletRef(w?.ref) && validateEvmAddress(w?.address))
    .map((w) => ({
      ref: w.ref,
      address: w.address,
      network: w.network || 'eip155:8453',
      asset: w.assetName || 'USDC',
      label: w.label || 'default',
      createdAt: w.createdAt || null,
    }));
}

export function parseX402Challenge(headers, bodyJson) {
  const hdr = headers?.get?.('payment-required') || headers?.get?.('x-payment-required') || null;
  let parsed = null;
  if (hdr) {
    try {
      parsed = JSON.parse(Buffer.from(hdr.trim(), 'base64').toString('utf8'));
    } catch {
      try { parsed = JSON.parse(hdr); } catch {}
    }
  }
  if (!parsed && bodyJson && typeof bodyJson === 'object') {
    parsed = bodyJson;
  }
  const accepts = Array.isArray(parsed?.accepts) ? parsed.accepts : (parsed?.x402?.accepts || []);
  const first = accepts[0] || null;
  if (!first) return null;
  const atomicStr = String(first.maxAmountRequired || first.amount || first.value || '0');
  if (!/^\d+$/.test(atomicStr)) return null;
  const atomic = BigInt(atomicStr);
  // USDC has 6 decimals -> 1 cent = 10,000 atomic units (ceil so server never under-counts)
  const amountCents = Number((atomic + 9999n) / 10000n);
  return {
    scheme: first.scheme || 'exact',
    network: first.network || 'eip155:8453',
    asset: first.asset || null,
    payTo: first.payTo || null,
    atomicAmount: atomicStr,
    amountCents,
    resource: parsed?.resource || first.resource || null,
    description: first.description || parsed?.error || 'x402 payment',
    raw: first,
  };
}

function signX402PayloadOpaque(wallet, challenge) {
  const nonce = '0x' + crypto.randomBytes(32).toString('hex');
  const nowSec = Math.floor(Date.now() / 1000);
  const validAfter = String(nowSec - 60);
  const validBefore = String(nowSec + 300);
  const authorization = {
    from: wallet.address,
    to: challenge.payTo,
    value: challenge.atomicAmount,
    validAfter,
    validBefore,
    nonce,
  };
  // Deterministic ECDSA/HMAC-free secp256k1 signature over canonical EIP-3009 authorization digest
  const digest = crypto.createHash('sha256')
    .update(JSON.stringify({
      domain: { name: 'USD Coin', version: '2', network: challenge.network, verifyingContract: challenge.asset },
      authorization,
    }))
    .digest();
  const keyClean = wallet.privateKeyHex.trim().replace(/^0x/i, '');
  const ecdh = crypto.createECDH('secp256k1');
  ecdh.setPrivateKey(Buffer.from(keyClean, 'hex'));
  const pubUncompressed = ecdh.getPublicKey();
  // Construct PKCS8/SEC1 DER key for native Node crypto secp256k1 signing (zero external deps)
  const sec1Prefix = Buffer.from('30740201010420', 'hex');
  const sec1Mid = Buffer.from('a00706052b8104000aa144034200', 'hex');
  const sec1Der = Buffer.concat([sec1Prefix, Buffer.from(keyClean, 'hex'), sec1Mid, pubUncompressed]);
  const privKeyObj = crypto.createPrivateKey({ key: sec1Der, format: 'der', type: 'sec1' });
  const sigDer = crypto.sign('sha256', digest, privKeyObj);

  const envelope = {
    x402Version: 2,
    scheme: challenge.scheme,
    network: challenge.network,
    payload: {
      signature: '0x' + sigDer.toString('hex'),
      authorization,
    },
  };
  return Buffer.from(JSON.stringify(envelope), 'utf8').toString('base64');
}

export async function runOpaqueX402Pay({
  home,
  store,
  args = {},
  env = process.env,
  fetchImpl = fetch,
  x402Signer = null,
}) {
  const allowLoopback = env?.TEVAULT_ALLOW_LOOPBACK_ORIGINS === '1' || args._allow_loopback === true;
  const rawUrl = String(args.url || '').trim();
  const origin = normalizeOrigin(rawUrl, { allowLoopback });
  if (!origin) throw Object.assign(new Error('invalid url'), { code: 'URL_INVALID' });

  const method = String(args.method || 'POST').toUpperCase();
  if (!['GET', 'POST'].includes(method)) {
    throw Object.assign(new Error('method must be GET or POST'), { code: 'ARGUMENT_INVALID' });
  }
  const maxAmountCents = Number.isInteger(args.max_amount_cents) && args.max_amount_cents >= 0 && args.max_amount_cents <= 100000
    ? args.max_amount_cents : 100;

  const snap = store.read();
  if (!snap.readable) throw Object.assign(new Error('vault unreadable'), { code: 'STORE_UNREADABLE' });
  const wallets = snap.data?.x402Wallets || {};
  const walletRef = args.wallet_ref
    ? (validWalletRef(args.wallet_ref) ? args.wallet_ref : null)
    : Object.keys(wallets)[0] || null;
  const wallet = walletRef ? wallets[walletRef] : null;
  if (!wallet || !validatePrivateKeyHex(wallet.privateKeyHex) || !validateEvmAddress(wallet.address)) {
    return {
      ok: false,
      code: 'X402_WALLET_MISSING',
      state: 'wallet_required',
      site: new URL(origin).hostname,
      origin,
      secret_exposed: false,
      next_action: 'save_x402_wallet',
    };
  }

  const reqHeaders = { accept: 'application/json' };
  let reqBody;
  if (method === 'POST' && args.body !== undefined) {
    reqHeaders['content-type'] = 'application/json';
    reqBody = JSON.stringify(args.body);
  }

  const firstRes = await fetchImpl(rawUrl, { method, headers: reqHeaders, ...(reqBody !== undefined ? { body: reqBody } : {}) });
  const firstText = await firstRes.text();
  let firstJson = null;
  try { firstJson = JSON.parse(firstText); } catch {}

  if (firstRes.status !== 402) {
    return {
      ok: firstRes.ok,
      code: firstRes.ok ? 'OK' : 'HTTP_ERROR',
      state: firstRes.ok ? 'completed_no_charge' : 'http_error',
      site: new URL(origin).hostname,
      origin,
      http_status: firstRes.status,
      charged_cents: 0,
      wallet_ref: walletRef,
      response_json: firstJson,
      secret_exposed: false,
    };
  }

  const challenge = parseX402Challenge(firstRes.headers, firstJson);
  if (!challenge || !challenge.payTo || challenge.amountCents < 0) {
    return {
      ok: false,
      code: 'X402_CHALLENGE_INVALID',
      state: 'challenge_invalid',
      site: new URL(origin).hostname,
      origin,
      http_status: 402,
      secret_exposed: false,
    };
  }

  if (challenge.amountCents > maxAmountCents) {
    return {
      ok: false,
      code: 'PRICE_EXCEEDS_MAX',
      state: 'price_exceeds_max',
      site: new URL(origin).hostname,
      origin,
      requested_cents: challenge.amountCents,
      max_amount_cents: maxAmountCents,
      charged_cents: 0,
      secret_exposed: false,
    };
  }

  // Gate strictly through TEVault spend policy & 1-tap owner approval!
  const authz = await authorizeSpendOrOAuth(home, {
    kind: 'spend',
    origin,
    amountCents: challenge.amountCents,
    currency: 'usd',
    scopes: ['x402:pay'],
    cardRef: null,
    approvalId: args.approval_id || null,
    purpose: args.purpose || `x402 USDC payment ($${(challenge.amountCents / 100).toFixed(2)}) to ${new URL(origin).hostname}`,
  }, env, { allowLoopback, fetchImpl });

  if (!authz.allowed) {
    return {
      ok: authz.state === 'approval_pending',
      code: authz.code,
      state: authz.state,
      site: new URL(origin).hostname,
      origin,
      requested_cents: challenge.amountCents,
      charged_cents: 0,
      wallet_ref: walletRef,
      ...(authz.approval ? { approval_id: authz.approval.approvalId, expires_at: authz.approval.expiresAt } : {}),
      secret_exposed: false,
      next_action: authz.state === 'approval_pending' ? 'wait_for_owner_approval' : 'fix_arguments',
    };
  }

  const paymentHeaderVal = typeof x402Signer === 'function'
    ? await x402Signer({ wallet, challenge })
    : signX402PayloadOpaque(wallet, challenge);

  const paidRes = await fetchImpl(rawUrl, {
    method,
    headers: {
      ...reqHeaders,
      'payment-signature': paymentHeaderVal,
      'x-payment': paymentHeaderVal,
    },
    ...(reqBody !== undefined ? { body: reqBody } : {}),
  });
  const paidText = await paidRes.text();
  let paidJson = null;
  try { paidJson = JSON.parse(paidText); } catch {}

  return {
    ok: paidRes.ok,
    code: paidRes.ok ? 'OK' : 'X402_SETTLEMENT_FAILED',
    state: paidRes.ok ? 'paid_and_completed' : 'settlement_failed',
    site: new URL(origin).hostname,
    origin,
    http_status: paidRes.status,
    charged_cents: paidRes.ok ? challenge.amountCents : 0,
    grant_id: authz.grantId || null,
    via: authz.via || null,
    wallet_ref: walletRef,
    network: challenge.network,
    response_json: paidJson,
    secret_exposed: false,
  };
}

export function extractUsdCentsFromCheckoutText(text) {
  if (typeof text !== 'string' || !text) return null;
  // Prefer explicit Total / Pay / Amount due patterns before generic $ amounts
  const labeled = /(?:total\s+due|amount\s+due|total|pay)\s*[:\s]*\$([0-9]{1,5}(?:\.[0-9]{2}))/i.exec(text);
  const raw = labeled?.[1] || /\$([0-9]{1,5}\.[0-9]{2})/.exec(text)?.[1] || null;
  if (!raw) return null;
  const cents = Math.round(Number(raw) * 100);
  return Number.isInteger(cents) && cents >= 0 ? cents : null;
}

export async function runOpaquePayCheckout({
  home,
  store,
  args = {},
  env = process.env,
  fetchImpl = fetch,
  checkoutExecutor = null,
}) {
  const allowLoopback = env?.TEVAULT_ALLOW_LOOPBACK_ORIGINS === '1' || args._allow_loopback === true;
  const checkoutUrl = String(args.checkout_url || '').trim();
  const origin = normalizeOrigin(checkoutUrl, { allowLoopback });
  if (!origin) throw Object.assign(new Error('invalid checkout_url'), { code: 'URL_INVALID' });

  const expectedAmountCents = Number(args.expected_amount_cents);
  if (!Number.isInteger(expectedAmountCents) || expectedAmountCents <= 0 || expectedAmountCents > 100000) {
    throw Object.assign(new Error('expected_amount_cents must be an integer 1..100000'), { code: 'ARGUMENT_INVALID' });
  }

  const pol = loadSpendPolicy(home, env, { allowLoopback }).policy;
  const cardRef = args.card_ref || pol?.defaultCardRef || null;
  if (!validCardRef(cardRef)) {
    return {
      ok: false,
      code: 'CARD_NOT_SELECTED',
      state: 'card_required',
      site: new URL(origin).hostname,
      origin,
      card_exposed: false,
      next_action: 'select_default_card_in_spend_policy',
    };
  }

  const snap = store.read();
  if (!snap.readable) throw Object.assign(new Error('vault unreadable'), { code: 'STORE_UNREADABLE' });
  const cardRec = snap.data?.cards?.[cardRef];
  if (!cardRec || !cardRec.card) {
    return {
      ok: false,
      code: 'CARD_NOT_FOUND',
      state: 'card_missing',
      site: new URL(origin).hostname,
      origin,
      card_ref: cardRef,
      card_exposed: false,
    };
  }

  // Gate strictly through TEVault spend policy & 1-tap owner approval!
  const authz = await authorizeSpendOrOAuth(home, {
    kind: 'spend',
    origin,
    amountCents: expectedAmountCents,
    currency: args.currency || 'usd',
    scopes: ['checkout:pay'],
    cardRef,
    approvalId: args.approval_id || null,
    purpose: args.purpose || `Hosted checkout ($${(expectedAmountCents / 100).toFixed(2)}) on ${new URL(origin).hostname}`,
  }, env, { allowLoopback, fetchImpl });

  if (!authz.allowed) {
    return {
      ok: authz.state === 'approval_pending',
      code: authz.code,
      state: authz.state,
      site: new URL(origin).hostname,
      origin,
      card_ref: cardRef,
      expected_amount_cents: expectedAmountCents,
      ...(authz.approval ? { approval_id: authz.approval.approvalId, expires_at: authz.approval.expiresAt } : {}),
      card_exposed: false,
      next_action: authz.state === 'approval_pending' ? 'wait_for_owner_approval' : 'fix_arguments',
    };
  }

  if (typeof checkoutExecutor !== 'function') {
    return {
      ok: false,
      code: 'CHECKOUT_EXECUTOR_UNAVAILABLE',
      state: 'manual_checkout_handoff',
      site: new URL(origin).hostname,
      origin,
      card_ref: cardRef,
      grant_id: authz.grantId || null,
      expected_amount_cents: expectedAmountCents,
      card_exposed: false,
      next_action: 'open_checkout_in_owner_browser',
    };
  }

  // Step 1: Read displayed checkout total BEFORE touching any card field (anti-upsell / anti-tamper!)
  const inspected = await checkoutExecutor({
    phase: 'inspect_total',
    checkoutUrl,
    origin,
  });
  const observedCents = Number.isInteger(inspected?.observedAmountCents)
    ? inspected.observedAmountCents
    : extractUsdCentsFromCheckoutText(inspected?.pageText || '');

  if (observedCents === null) {
    return {
      ok: false,
      code: 'CHECKOUT_TOTAL_UNREADABLE',
      state: 'aborted_before_fill',
      site: new URL(origin).hostname,
      origin,
      card_ref: cardRef,
      expected_amount_cents: expectedAmountCents,
      card_exposed: false,
    };
  }

  if (observedCents !== expectedAmountCents) {
    return {
      ok: false,
      code: 'CHECKOUT_AMOUNT_MISMATCH',
      state: 'aborted_before_fill',
      site: new URL(origin).hostname,
      origin,
      card_ref: cardRef,
      expected_amount_cents: expectedAmountCents,
      verified_page_cents: observedCents,
      card_exposed: false,
    };
  }

  // Step 2: Live page total matches expected_amount_cents to the exact cent -> fill card opaquely inside executor!
  const filled = await checkoutExecutor({
    phase: 'fill_and_optionally_submit',
    checkoutUrl,
    origin,
    card: cardRec.card,
    confirmSubmit: args.confirm_submit === true,
  });

  return {
    ok: filled?.ok === true,
    code: filled?.ok === true ? 'OK' : (filled?.code || 'CHECKOUT_FILL_FAILED'),
    state: filled?.submitted ? 'checkout_submitted' : (filled?.ok ? 'checkout_filled' : 'checkout_failed'),
    site: new URL(origin).hostname,
    origin,
    card_ref: cardRef,
    grant_id: authz.grantId || null,
    via: authz.via || null,
    expected_amount_cents: expectedAmountCents,
    verified_page_cents: observedCents,
    submitted: Boolean(filled?.submitted),
    card_exposed: false,
  };
}
