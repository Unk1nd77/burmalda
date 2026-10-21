// TON/USD now (migration 026, owner's decision 21.10): TON top-ups are credited
// at once at the last known reliable rate, kept in the database
// (settings.ton_usd_rate). This module fetches the CURRENT price from
// independent public sources; a rate counts only when at least two of them
// agree within 2 %. Every scan run (and a TON top-up quote) passes such a rate
// to the database; when none can be had, the last known one stays in force.
//
// Sources (read-only, no keys). TON was renamed Gram (GRAM) in June 2026 and the
// big exchanges moved their markets to GRAM pairs (checked 22.10.2026); the old
// TON pairs are delisted or frozen (Binance TONUSDT stood at 1.60 with the market
// at 1.35). So: GRAM-USDT on OKX, Bybit, KuCoin, Gate, Bitget and Binance, plus
// Kraken TONUSDT, Coinbase TON-USD and CoinGecko. CoinGecko and Coinbase often
// refuse Cloudflare's shared IPs (403/429); with eight sources two always agree.
const AGREE = 1.02;
const TIMEOUT_MS = 6000;

const finite = (value) => {
  const number = Number(value);
  return Number.isFinite(number) && number > 0.05 && number < 100 ? number : null;
};

async function getJson(url) {
  const response = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

// Each gives the current price, or null.
export const SOURCES = {
  async kraken() {
    const data = await getJson('https://api.kraken.com/0/public/Ticker?pair=TONUSDT');
    const ticker = Object.values(data?.result ?? {})[0];
    return finite(ticker?.c?.[0]);
  },
  async coinbase() {
    const data = await getJson('https://api.coinbase.com/api/v3/brokerage/market/products/TON-USD');
    return finite(data?.price);
  },
  async okx() {
    const data = await getJson('https://www.okx.com/api/v5/market/ticker?instId=GRAM-USDT');
    return finite(data?.data?.[0]?.last);
  },
  async bybit() {
    const data = await getJson('https://api.bybit.com/v5/market/tickers?category=spot&symbol=GRAMUSDT');
    return finite(data?.result?.list?.[0]?.lastPrice);
  },
  async kucoin() {
    const data = await getJson('https://api.kucoin.com/api/v1/market/orderbook/level1?symbol=GRAM-USDT');
    return finite(data?.data?.price);
  },
  async gate() {
    const data = await getJson('https://api.gateio.ws/api/v4/spot/tickers?currency_pair=GRAM_USDT');
    return finite(data?.[0]?.last);
  },
  async bitget() {
    const data = await getJson('https://api.bitget.com/api/v2/spot/market/tickers?symbol=GRAMUSDT');
    return finite(data?.data?.[0]?.lastPr);
  },
  async binance() {
    const data = await getJson('https://api.binance.com/api/v3/ticker/price?symbol=GRAMUSDT');
    return finite(data?.price);
  },
  async coingecko() {
    const data = await getJson('https://api.coingecko.com/api/v3/simple/price?ids=the-open-network&vs_currencies=usd');
    return finite(data?.['the-open-network']?.usd);
  },
};

// The two closest answers, if they agree within 2 %: { rate (their mean, 6
// decimals, rounded down), sources: [names] }, else null.
export function agreedRate(answers) {
  const sorted = Object.entries(answers)
    .filter(([, value]) => typeof value === 'number' && Number.isFinite(value))
    .sort((a, b) => a[1] - b[1]);
  let best = null;
  for (let i = 1; i < sorted.length; i++) {
    const ratio = sorted[i][1] / sorted[i - 1][1];
    if (ratio <= AGREE && (best === null || ratio < best.ratio)) best = { ratio, a: sorted[i - 1], b: sorted[i] };
  }
  if (!best) return null;
  return {
    rate: (Math.floor(((best.a[1] + best.b[1]) / 2) * 1e6) / 1e6).toFixed(6),
    sources: [best.a[0], best.b[0]],
  };
}

// { rate, sources } now, or null. Kept 60 s per Worker instance (a busy minute
// asks the sources once; CoinGecko answers 429 to shared IPs soon).
let cached = { at: 0, value: null };
export async function currentTonUsdRate(sources = SOURCES, now = Date.now()) {
  if (cached.value && now - cached.at < 60000) return cached.value;
  const entries = await Promise.all(Object.entries(sources).map(async ([name, read]) => {
    try {
      return [name, await read()];
    } catch (error) {
      console.warn('[sand-jar rate] source failed', { source: name, message: error?.message });
      return [name, null];
    }
  }));
  const answers = Object.fromEntries(entries);
  const value = agreedRate(answers);
  if (value) cached = { at: now, value };
  else console.warn('[sand-jar rate] no two sources agree within 2 %; the last known rate stays', { answers });
  return value;
}
