// Money arrives from the server as integer strings in the currency's smallest
// unit: nanoTON (the game's money, again since migration 027, 9 decimals) or
// micro-USDT (USDT top-ups, rounds and requests of 026's time, 6 decimals). They stay BigInt here so
// nothing is rounded on the way. Shown the Russian way: "0,5", "4,5".
export const NANO = 1000000000n;
export const MICRO = 1000000n;

// An amount string (or BigInt) -> BigInt, or null.
export function nano(value) {
  if (typeof value === 'bigint') return value;
  return typeof value === 'string' && /^\d{1,20}$/.test(value) ? BigInt(value) : null;
}
export const micro = nano;

function format(amount, one, digits, { min = 0, max = 3 } = {}) {
  const whole = amount / one;
  let fraction = (amount % one).toString().padStart(digits, '0').slice(0, max).replace(/0+$/, '');
  if (fraction.length < min) fraction = fraction.padEnd(min, '0');
  const wholeText = Number(whole).toLocaleString('ru-RU');
  return fraction ? `${wholeText},${fraction}` : wholeText;
}

// Rounds down (a balance never looks bigger than it is), at most `max` decimals.
export const formatTon = (value, options) => format(nano(value) ?? 0n, NANO, 9, { max: 3, ...options });
export const formatUsdt = (value, options) => format(micro(value) ?? 0n, MICRO, 6, { max: 2, ...options });

// An amount in a round's or a withdrawal's own currency: «3,6 TON», «4,5 USDT» (026's).
export const formatMoney = (value, currency, options) => (currency === 'USDT'
  ? `${formatUsdt(value, options)} USDT` : `${formatTon(value, options)} TON`);

// What a player types ("0,5", "2", "1.25") -> units of `digits` decimals, or null.
function parseAmount(text, digits, one) {
  const match = new RegExp(`^(\\d{1,9})(?:[.,](\\d{0,${digits}}))?$`)
    .exec(String(text ?? '').trim().replace(/[\s\u00A0\u202F]/g, ''));
  if (!match) return null;
  return BigInt(match[1]) * one + BigInt((match[2] ?? '').padEnd(digits, '0'));
}
export const parseTon = (text) => parseAmount(text, 9, NANO);
export const parseUsdt = (text) => parseAmount(text, 6, MICRO);

// Config the Worker serves at /api/config; the fallback keeps the page usable
// (prices shown, top-ups off) when it cannot be read.
const FALLBACK = {
  currency: 'TON',
  grain_price_nanoton: '8000000',
  packs: [10, 50, 100],
  topup: { ton: null, usdt: null, stars: null },
  login: { ton: true, telegram: null, google: true },
};

export async function loadConfig() {
  try {
    const response = await fetch('/api/config', { signal: AbortSignal.timeout(8000) });
    const config = response.ok ? await response.json() : null;
    if (!config || !nano(config.grain_price_nanoton)) return FALLBACK;
    return {
      ...FALLBACK,
      ...config,
      topup: { ...FALLBACK.topup, ...config.topup },
      login: { ...FALLBACK.login, ...config.login },
    };
  } catch {
    return FALLBACK;
  }
}
