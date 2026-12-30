'use strict';
// Exact rational arithmetic over the supplied finite binary64 values.
// Decisions use compare(); toNumber() is only for rounded public summaries.
const ZERO = Object.freeze({ n: 0n, d: 1n });
function gcd(a, b) {
  a = a < 0n ? -a : a;
  while (b) { const r = a % b; a = b; b = r; }
  return a;
}
function rational(n, d = 1n) {
  if (d <= 0n) throw new RangeError('positive denominator required');
  if (n === 0n) return ZERO;
  const g = gcd(n, d);
  return { n: n / g, d: d / g };
}
function fromNumber(value) {
  if (!Number.isFinite(value)) throw new TypeError('finite number required');
  if (value === 0) return ZERO;
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  const bits = view.getBigUint64(0);
  const exponent = Number((bits >> 52n) & 2047n);
  const fraction = bits & ((1n << 52n) - 1n);
  const mantissa = exponent ? (1n << 52n) + fraction : fraction;
  const shift = exponent ? exponent - 1075 : -1074;
  const sign = bits >> 63n ? -1n : 1n;
  return shift >= 0 ? rational(sign * (mantissa << BigInt(shift)))
    : rational(sign * mantissa, 1n << BigInt(-shift));
}
function add(a, b) {
  const g = gcd(a.d, b.d);
  return rational(a.n * (b.d / g) + b.n * (a.d / g), (a.d / g) * b.d);
}
function subtract(a, b) { return add(a, { n: -b.n, d: b.d }); }
function multiply(a, b) {
  const g = gcd(a.n, b.d), h = gcd(b.n, a.d);
  return rational((a.n / g) * (b.n / h), (a.d / h) * (b.d / g));
}
function divideInteger(a, count) {
  if (!Number.isSafeInteger(count) || count <= 0) throw new RangeError('positive safe integer required');
  return rational(a.n, a.d * BigInt(count));
}
function compare(a, b) {
  const x = a.n * b.d, y = b.n * a.d;
  return x < y ? -1 : x > y ? 1 : 0;
}
function sum(values) { return values.reduce(add, ZERO); }
function mean(values) {
  if (!values.length) throw new RangeError('nonempty mean required');
  // Every finite binary64 value is an integer multiple of 2^-1074.
  // Accumulate those integer units with one reusable decoder and normalize
  // only the final mean, avoiding a map and per-observation gcd reductions.
  const view = new DataView(new ArrayBuffer(8));
  let total = 0n;
  values.forEach(value => {
    if (!Number.isFinite(value)) throw new TypeError('finite number required');
    view.setFloat64(0, value);
    const bits = view.getBigUint64(0);
    const exponent = Number((bits >> 52n) & 2047n);
    const fraction = bits & ((1n << 52n) - 1n);
    const mantissa = exponent ? (1n << 52n) + fraction : fraction;
    const units = mantissa << BigInt(exponent ? exponent - 1 : 0);
    total += bits >> 63n ? -units : units;
  });
  const count = values.length;
  if (!Number.isSafeInteger(count) || count <= 0) throw new RangeError('positive safe integer required');
  return rational(total, (1n << 1074n) * BigInt(count));
}
function toNumber(value) {
  if (!value.n) return 0;
  const sign = value.n < 0n ? -1 : 1;
  const n = value.n < 0n ? -value.n : value.n, d = value.d;
  let e = n.toString(2).length - d.toString(2).length;
  if (e >= 0 ? n < (d << BigInt(e)) : (n << BigInt(-e)) < d) e--;
  if (e > 1023) return sign * Infinity;
  const shift = e < -1022 ? 1074 : 52 - e;
  const scaledN = shift >= 0 ? n << BigInt(shift) : n;
  const scaledD = shift >= 0 ? d : d << BigInt(-shift);
  let m = scaledN / scaledD;
  const rem = scaledN % scaledD;
  if (2n * rem > scaledD || (2n * rem === scaledD && m % 2n)) m++;
  // Carry at the top of the finite range must become Infinity, not NaN.
  if (e === 1023 && m === (1n << 53n)) return sign * Infinity;
  return sign * Number(m) * (2 ** (e < -1022 ? -1074 : e - 52));
}
module.exports = Object.freeze({ ZERO, rational, fromNumber, add, subtract, multiply,
  divideInteger, compare, sum, mean, toNumber });
