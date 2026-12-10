/**
 * Exact decimal-string arithmetic helpers (money is never compared as float).
 * Values are parsed into BigInt scaled by 10^18 (same precision as the ledger's numeric(38,18)).
 */
import type { DecimalString } from "../interfaces/matching.js";

const SCALE = 18;
const DECIMAL_RE = /^-?[0-9]+(\.[0-9]+)?$/;

export function isDecimalString(v: unknown): v is DecimalString {
  return typeof v === "string" && DECIMAL_RE.test(v);
}

/** Parse a decimal string to a BigInt scaled by 1e18. Throws RangeError on invalid input or >18 decimals. */
export function toScaled(v: DecimalString): bigint {
  if (!isDecimalString(v)) throw new RangeError("invalid decimal string: " + JSON.stringify(v));
  const neg = v.startsWith("-");
  const body = neg ? v.slice(1) : v;
  const [intPart, fracPart = ""] = body.split(".");
  if (fracPart.length > SCALE) throw new RangeError("too many decimal places (max 18): " + v);
  const scaled = BigInt(intPart ?? "0") * 10n ** BigInt(SCALE) + BigInt(fracPart.padEnd(SCALE, "0"));
  return neg ? -scaled : scaled;
}

export function fromScaled(s: bigint): DecimalString {
  const neg = s < 0n;
  const abs = neg ? -s : s;
  const unit = 10n ** BigInt(SCALE);
  const intPart = abs / unit;
  const frac = (abs % unit).toString().padStart(SCALE, "0").replace(/0+$/, "");
  return (neg ? "-" : "") + intPart.toString() + (frac ? "." + frac : "");
}

/** -1, 0 or 1. */
export function cmpDecimal(a: DecimalString, b: DecimalString): -1 | 0 | 1 {
  const x = toScaled(a);
  const y = toScaled(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

export function minDecimal(values: readonly DecimalString[]): DecimalString {
  if (values.length === 0) throw new RangeError("minDecimal of empty list");
  let best = values[0] as DecimalString;
  for (const v of values) if (cmpDecimal(v, best) < 0) best = v;
  return best;
}

export function maxDecimal(a: DecimalString, b: DecimalString): DecimalString {
  return cmpDecimal(a, b) >= 0 ? a : b;
}

export function addDecimal(a: DecimalString, b: DecimalString): DecimalString {
  return fromScaled(toScaled(a) + toScaled(b));
}

export function subDecimal(a: DecimalString, b: DecimalString): DecimalString {
  return fromScaled(toScaled(a) - toScaled(b));
}

/** Lossy conversion for scoring only (never for budget/limit checks). */
export function toNumber(v: DecimalString): number {
  return Number(v);
}
