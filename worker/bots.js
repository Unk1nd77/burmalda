import { callRpc, gatewayConfigured, logDependencyFailure } from './shared.js';

// TEST BOTS — dev site only, REMOVE AT LAUNCH (with TEST_COINS). The prototype's
// fake viewers throw real grains (migration 024, public.bot_throw): each is a
// real profile of the database that buys one grain with test money and throws
// it the way a player does — the counter, the pot, the jar, the feed, the tip
// at 500 and the winner's payout all happen for real.
//
// Driven by the existing every-minute cron (no extra Worker invocations): with
// TEST_COINS = "on", each run spreads BOT_THROWS_PER_MIN throws (8 if unset,
// 0 = off, at most 20) over the minute, a random bot each time. The database
// does nothing while the jar is not open or is tipping. Errors are only logged;
// the TON scan never waits for the bots.

// Same nicknames as the prototype, migration 024 (the only ones it accepts) and
// their colours in site/app.js.
export const BOT_NICKS = ['lexa_ton', 'marina.k', 'Тёмный_Лорд', 'kris', 'дед_инсайд', 'sasha_k', 'vovan228'];
const DEFAULT_PER_MIN = 8;
const MAX_PER_MIN = 20;
// Throws land within the first 55 s, so a run never overlaps the next one much.
const SPREAD_MS = 55000;

export function botThrowsPerMinute(env) {
  if (env?.TEST_COINS !== 'on') return 0;
  const raw = env.BOT_THROWS_PER_MIN;
  if (raw === undefined || raw === null || raw === '') return DEFAULT_PER_MIN;
  const count = Number(raw);
  return Number.isInteger(count) && count > 0 ? Math.min(count, MAX_PER_MIN) : 0;
}

const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// One minute of bot throws; null when bots are off. Never rejects.
export function runBots(env, { random = Math.random, sleep = pause } = {}) {
  const count = botThrowsPerMinute(env);
  if (!count || !gatewayConfigured(env)) return null;
  const slot = SPREAD_MS / count;
  // After one failure (no migration 024, the database down) the rest of this minute is skipped: one log line a minute.
  let failed = false;
  const fail = (error) => {
    failed = true;
    logDependencyFailure('supabase.bot_throw', error, [env.SAND_WORKER_SECRET]);
  };
  return Promise.all(Array.from({ length: count }, async (_, n) => {
    // One throw in each slot of the minute, at a random moment of it (the prototype's 4–9 s rhythm on average).
    await sleep(Math.round((n + random()) * slot));
    if (failed) return;
    const nickname = BOT_NICKS[Math.floor(random() * BOT_NICKS.length)];
    try {
      const result = await callRpc(env, 'bot_throw', { p_nickname: nickname });
      if (!result.ok) fail(new Error(`HTTP ${result.status}${result.body?.message ? `: ${result.body.message}` : ''}`));
    } catch (error) {
      fail(error);
    }
  })).then(() => undefined);
}
