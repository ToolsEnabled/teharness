export const CARD_FILL_SCRIPT = `(field, value, expectedOrigin) => {
  if (location.origin !== expectedOrigin || location.protocol !== 'https:') return 'origin-mismatch';
  const names = { number: 'cc-number', cvc: 'cc-csc', expiry_month: 'cc-exp-month', expiry_year: 'cc-exp-year', cardholder: 'cc-name', postal_code: 'postal-code' };
  if (!Object.prototype.hasOwnProperty.call(names, field)) return 'no-field';
  const matches = [...document.querySelectorAll('input')].filter(el => {
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return el.autocomplete.split(/\\s+/).includes(names[field]) && rect.width > 0 && rect.height > 0
      && style.visibility !== 'hidden' && style.visibility !== 'collapse' && style.display !== 'none'
      && !el.disabled && !el.readOnly && el.type !== 'hidden' && !el.value;
  });
  if (matches.length !== 1) return 'no-field';
  const el = matches[0];
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return 'ok';
}`;
