// TON amounts arrive from the server as nanoTON strings; they stay BigInt here
// so nothing is rounded on the way. Shown the Russian way: "0,5", "12,40".
export const NANO = 1000000000n;

export function nano(value) {
  if (typeof value === 'bigint') return value;
  return typeof value === 'string' && /^\d{1,20}$/.test(value) ? BigInt(value) : null;
}

// Rounds down (a balance never looks bigger than it is), at most `max` decimals.
export function formatTon(value, { min = 0, max = 3 } = {}) {
  const amount = nano(value) ?? 0n;
  const whole = amount / NANO;
  let fraction = (amount % NANO).toString().padStart(9, '0').slice(0, max).replace(/0+$/, '');
  if (fraction.length < min) fraction = fraction.padEnd(min, '0');
  const wholeText = Number(whole).toLocaleString('ru-RU');
  return fraction ? `${wholeText},${fraction}` : wholeText;
}

// Config the Worker serves at /api/config; the fallback keeps the page usable
// (prices shown, top-ups off) when it cannot be read.
const FALLBACK = {
  grain_price_nanoton: '8000000',
  packs: [10, 50, 100],
  topup: { ton: null, stars: null },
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
