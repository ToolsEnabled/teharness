// Payment card values remain inside the encrypted native store and browser driver.
// No display labels, PAN fragments, CVC lengths or caller-provided metadata escape.
import crypto from 'node:crypto';
export const CARD_FIELDS = Object.freeze(['number', 'cvc', 'expiry_month', 'expiry_year', 'cardholder', 'postal_code']);
export const validCardRef = ref => typeof ref === 'string' && /^card_[a-f0-9]{32}$/.test(ref);
export function validateCard(card) {
  if (!card || typeof card !== 'object' || Array.isArray(card)
    || Object.keys(card).some(k => !CARD_FIELDS.includes(k))) return false;
  if (typeof card.number !== 'string' || !/^[0-9]{12,19}$/.test(card.number)) return false;
  let sum = 0, double = false;
  for (const c of [...card.number].reverse()) { let n = Number(c); if (double) { n *= 2; if (n > 9) n -= 9; } sum += n; double = !double; }
  if (sum % 10) return false;
  return (card.cvc === undefined || (typeof card.cvc === 'string' && /^[0-9]{3,4}$/.test(card.cvc)))
    && (card.postal_code === undefined || (typeof card.postal_code === 'string' && card.postal_code.length > 0 && card.postal_code.length <= 32 && !/[\x00-\x1f\x7f]/.test(card.postal_code)))
    && typeof card.expiry_month === 'string' && /^(0[1-9]|1[0-2])$/.test(card.expiry_month)
    && typeof card.expiry_year === 'string' && /^20[0-9]{2}$/.test(card.expiry_year)
    && typeof card.cardholder === 'string' && card.cardholder.trim().length > 0
    && card.cardholder.length <= 200 && !/[\x00-\x1f\x7f]/.test(card.cardholder);
}
export function newCardRef(card = null) {
  const avoid = card && typeof card === 'object'
    ? CARD_FIELDS.map(k => card[k]).filter(s => typeof s === 'string' && s.length >= 3).map(s => s.toLowerCase())
    : [];
  for (let i = 0; i < 32; i++) {
    const ref = 'card_' + crypto.randomBytes(16).toString('hex');
    if (!avoid.some(s => ref.includes(s))) return ref;
  }
  return 'card_' + crypto.randomBytes(16).toString('hex');
}
export function cardMetadata(cards, allowed = () => true) {
  return Object.values(cards || {}).filter(c => validCardRef(c?.ref) && (c.site === '*' || (typeof c.site === 'string' && /^[a-z0-9.-]+$/.test(c.site) && allowed(c.site))) && !cardSecrets({ cards }).filter(s => s.length >= 12).some(s => (c.site || '').includes(s)))
    .map(c => ({ ref: c.ref, site: c.site, kind: 'payment_card' }));
}
// Count every omitted card without returning card data. Completeness is authoritative
// only when all stored records survived validation, policy and projection.
export function inspectCardInventory(cards, allowed = () => true) {
  if (!cards || typeof cards !== 'object' || Array.isArray(cards))
    return { complete: false, total: 0, malformed: 1, filtered: 0, dropped: 0 };
  const rows = Object.values(cards);
  let malformed = 0, filtered = 0;
  for (const [key, row] of Object.entries(cards)) {
    if (!row || key !== row.ref || !validCardRef(row.ref) || !validateCard(row.card)
        || !(row.site === '*' || (typeof row.site === 'string' && /^[a-z0-9.-]+$/.test(row.site)))) { malformed++; continue; }
    if (row.site !== '*' && !allowed(row.site)) filtered++;
  }
  const projected = cardMetadata(cards, allowed);
  const dropped = Math.max(0, rows.length - malformed - filtered - projected.length);
  return { complete: malformed === 0 && filtered === 0 && dropped === 0,
    total: rows.length, malformed, filtered, dropped };
}
export function cardSecrets(doc) {
  return Object.values(doc?.cards || {}).flatMap(c => CARD_FIELDS.map(k => c?.card?.[k])).filter(s => typeof s === 'string' && s);
}
