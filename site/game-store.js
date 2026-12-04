import { timingMark } from './timing.js';

// Contract: 001_initial + 008_authoritative_throw_cooldown + 010_paid_throws + 016_round_snapshot.
// This module never writes tables directly.
export const ROUND_CAPACITY = 500;
// Rows of the newest grains one snapshot carries (the feed shows 9; the rest
// lets a reconnect animate a short burst). Own grains come as numbers (`mine`).
export const FEED_LIMIT = 20;
// Safety-net polling (audit H2): rare while Realtime is healthy, often only
// while it is down, never in a background tab (one refresh on return).
export const POLL_LIVE_MS = 60000;
export const POLL_DOWN_MS = 5000;
export const potCents = (round) => Number.isInteger(round.pot_cents)
  ? round.pot_cents : round.grain_count * round.price_cents;

const realtimeGrainSelect = ['id', 'round_id', 'number', 'nickname', 'created_at'];
const grainKey = (roundId, number) => `${roundId}:${number}`;
const validGrainNumber = (number) => Number.isInteger(number) && number > 0 && number <= ROUND_CAPACITY;
const authoritativeCooldownMs = (payload, now = Date.now()) => {
  const direct = Number(payload?.cooldown_remaining_ms ?? payload?.remaining_ms);
  if (Number.isFinite(direct) && direct >= 0) return Math.ceil(direct);
  const nextAllowedAt = Date.parse(payload?.next_allowed_at);
  if (Number.isFinite(nextAllowedAt)) return Math.max(0, nextAllowedAt - now);
  return null;
};
const cooldownFromError = (error, now = Date.now()) => {
  let details = error?.details;
  if (typeof details === 'string') {
    try { details = JSON.parse(details); }
    catch { details = null; }
  }
  return authoritativeCooldownMs(details, now);
};
const rateLimitMsFromError = (error) => {
  const seconds = Number(error?.retry_after_seconds);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds * 1000) : null;
};
const cooldownMessage = (remainingMs) => {
  const seconds = Math.max(1, Math.ceil(remainingMs / 1000));
  const mod10 = seconds % 10;
  const mod100 = seconds % 100;
  const unit = mod10 === 1 && mod100 !== 11 ? 'секунду' :
    mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14) ? 'секунды' : 'секунд';
  return `Между бросками нужно подождать ещё ${seconds} ${unit}.`;
};
const sameRound = (a, b) => a?.id === b?.id && a?.status === b?.status &&
  a?.grain_count === b?.grain_count && a?.price_cents === b?.price_cents &&
  a?.winner_grain === b?.winner_grain && a?.started_at === b?.started_at &&
  a?.ended_at === b?.ended_at;
const sameGrain = (a, b) => a?.id === b?.id && a?.round_id === b?.round_id && a?.number === b?.number &&
  a?.nickname === b?.nickname && a?.created_at === b?.created_at && a?.is_mine === b?.is_mine;

async function result(query) {
  const { data, error } = await query;
  if (error) throw error;
  return data;
}

export class GameStore {
  constructor(client, {
    storage,
    onSnapshot = () => {},
    onConnection = () => {},
    throwRequest = null,
    cooldownStorage = null,
    visibility = globalThis.document ?? null,
    pollLiveMs = POLL_LIVE_MS,
    pollDownMs = POLL_DOWN_MS,
  } = {}) {
    this.client = client;
    this.storage = storage;
    this.onSnapshot = onSnapshot;
    this.onConnection = onConnection;
    this.throwRequest = throwRequest ?? ((requestId) =>
      this.client.rpc('throw_grain', { p_request_id: requestId }));
    this.cooldownStorage = cooldownStorage;
    if (!this.cooldownStorage) {
      try { this.cooldownStorage = globalThis.localStorage; }
      catch { this.cooldownStorage = null; }
    }
    this.watchId = null;
    this.revision = 0;
    this.snapshot = null;
    this.pending = null;
    this.inFlight = false;
    this.deferredRealtimeRound = null;
    this.deferredRealtimeGrains = new Map();
    this.confirmedOwnKeys = new Set();
    this.confirmedRounds = new Map();
    this.disposed = false;
    // A tab in the background does not poll; coming back reads once and polls again.
    this.visibility = visibility;
    this.pollLiveMs = pollLiveMs;
    this.pollDownMs = pollDownMs;
    this.onVisibilityChange = () => {
      if (this.disposed) return;
      if (!this.isHidden() && this.snapshot) this.scheduleRefresh(0);
      this.schedulePoll();
    };
  }

  async start() {
    if (!this.startPromise) this.startPromise = this.initialize().catch((error) => {
      this.startPromise = null;
      throw error;
    });
    return this.startPromise;
  }

  async initialize() {
    const restore = async () => {
      let { data, error } = await this.client.auth.getSession();
      if (error) throw error;
      if (!data.session) {
        ({ data, error } = await this.client.auth.signInAnonymously());
        if (error) throw error;
      }
      if (!data.session?.user?.id) throw new Error('Не удалось восстановить сессию.');
      return data.session;
    };
    const session = globalThis.navigator?.locks
      ? await navigator.locks.request('sand-jar-anonymous-init', restore) : await restore();
    this.userId = session.user.id;
    this.pendingKey = `sand-jar:pending:${this.userId}`;
    this.cooldownKey = `sand-jar:cooldown:${this.userId}`;
    this.rateLimitKey = `sand-jar:rate-limit:${this.userId}`;
    try { this.pending = JSON.parse(this.storage?.getItem(this.pendingKey) || 'null'); }
    catch { this.pending = null; }
    if (this.pending && !/^[\da-f-]{36}$/i.test(this.pending.requestId)) this.pending = null;

    if (!this.channel) {
      this.channel = this.client.channel('sand-jar-db')
        .on('postgres_changes', { event: '*', schema: 'public', table: 'rounds' }, (payload) => {
          timingMark('realtime.received');
          if (this.applyRealtimeRound(payload.new)) timingMark('realtime.ui-applied');
          this.armRealtimeGapWatch();
        })
        .on('postgres_changes', {
          event: 'INSERT',
          schema: 'public',
          table: 'grains',
          select: realtimeGrainSelect,
        }, (payload) => {
          timingMark('realtime.received');
          const applied = this.applyRealtimeGrain(payload.new);
          if (applied.applied) timingMark('realtime.ui-applied');
          if (applied.gap) this.scheduleRefresh(0);
          this.armRealtimeGapWatch();
        })
        .subscribe((status) => {
          const wasRealtime = this.realtime === true;
          this.realtime = status === 'SUBSCRIBED';
          this.onConnection(this.realtime ? 'live' : 'polling');
          // Initial state is loaded by initialize(). Only reconnect needs an
          // immediate backfill for events that may have been missed offline.
          if (this.realtime && !wasRealtime && this.snapshot) this.scheduleRefresh(0);
          if (this.realtime !== wasRealtime) this.schedulePoll();
        });
      this.visibility?.addEventListener?.('visibilitychange', this.onVisibilityChange);
    }

    if (!this.pollTimer) this.schedulePoll();
    await this.refresh();
    return this.snapshot;
  }

  isHidden() {
    return this.visibility?.hidden === true;
  }

  pollIntervalMs() {
    return this.realtime === true ? this.pollLiveMs : this.pollDownMs;
  }

  // One timer, re-armed after every tick and whenever Realtime or visibility changes.
  schedulePoll() {
    clearTimeout(this.pollTimer);
    this.pollTimer = null;
    if (this.disposed || this.isHidden()) return;
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      this.scheduleRefresh(0);
      this.schedulePoll();
    }, this.pollIntervalMs());
  }

  highestKnownGrainNumber() {
    return this.snapshot?.grains?.[0]?.number ?? 0;
  }

  armRealtimeGapWatch(delay = 600) {
    clearTimeout(this.realtimeGapTimer);
    this.realtimeGapTimer = null;
    if (this.disposed || !this.snapshot) return;

    const expected = this.snapshot.round?.grain_count ?? 0;
    if (expected <= this.highestKnownGrainNumber()) return;

    this.realtimeGapTimer = setTimeout(() => {
      this.realtimeGapTimer = null;
      const currentExpected = this.snapshot?.round?.grain_count ?? 0;
      if (currentExpected > this.highestKnownGrainNumber()) this.scheduleRefresh(0);
    }, delay);
  }

  scheduleRefresh(delay = 80) {
    if (this.disposed) return;
    if (this.refreshPromise) {
      this.dirty = true;
      return;
    }
    if (this.refreshTimer) {
      if (delay > 0) return;
      clearTimeout(this.refreshTimer);
    }
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      this.refresh().catch(() => this.onConnection('offline'));
    }, delay);
  }

  // `mine`: numbers of this session's grains in the shown round — the server's list
  // from the last snapshot plus own rows confirmed since (never unconfirmed ones).
  publish(snapshot) {
    const mine = new Set((snapshot.mine ?? []).filter(validGrainNumber));
    for (const grain of snapshot.grains) {
      if (grain.is_mine === true && grain.round_id === snapshot.round.id) mine.add(grain.number);
    }
    this.snapshot = { ...snapshot, mine: [...mine].sort((a, b) => b - a) };
    this.onSnapshot(this.snapshot);
  }

  rememberConfirmedRound(round) {
    if (!round?.id) return;
    const current = this.confirmedRounds.get(round.id);
    const floor = {
      id: round.id,
      grain_count: Math.max(current?.grain_count ?? 0, round.grain_count ?? 0),
      status: current?.status === 'tipped' || round.status === 'tipped' ? 'tipped' : (round.status ?? current?.status),
      winner_grain: round.winner_grain ?? current?.winner_grain ?? null,
    };
    this.confirmedRounds.set(round.id, floor);
    if (this.confirmedRounds.size > 8) this.confirmedRounds.delete(this.confirmedRounds.keys().next().value);
  }

  isBelowConfirmedFloor(round) {
    const floor = this.confirmedRounds.get(round?.id);
    if (!floor) return false;
    if (round.grain_count < floor.grain_count) return true;
    if (floor.status === 'tipped' && round.status !== 'tipped') return true;
    if (floor.winner_grain != null && round.winner_grain !== floor.winner_grain) return true;
    return false;
  }

  normalizeRealtimeGrain(row) {
    const valid = row?.id != null && row?.round_id != null && validGrainNumber(row.number) &&
      typeof row.nickname === 'string' && typeof row.created_at === 'string';
    if (!valid) return null;
    const key = grainKey(row.round_id, row.number);
    return {
      id: row.id,
      round_id: row.round_id,
      number: row.number,
      nickname: row.nickname,
      created_at: row.created_at,
      is_mine: this.confirmedOwnKeys.has(key),
    };
  }

  applyConfirmedGrain({
    roundId, grainNumber, confirmedPot = null, roundClosed = false,
    winnerGrain = null, grain = null, applyCore = true,
  }) {
    if (!this.snapshot || this.snapshot.round.id !== roundId || !validGrainNumber(grainNumber)) {
      return { applied: false, gap: false };
    }

    const current = this.snapshot.round;
    const highestKnownGrain = this.snapshot.grains[0]?.number ?? 0;
    const gap = applyCore && grain != null && grainNumber > highestKnownGrain + 1;
    let round = current;

    if (applyCore) {
      const nextCount = Math.max(current.grain_count, grainNumber);
      round = {
        ...current,
        grain_count: nextCount,
        status: roundClosed ? 'tipped' : current.status,
        winner_grain: winnerGrain ?? current.winner_grain,
      };
      if (nextCount === grainNumber && Number.isInteger(confirmedPot)) round.pot_cents = confirmedPot;
      else if (nextCount !== current.grain_count) round.pot_cents = nextCount * current.price_cents;
    }

    let grains = this.snapshot.grains;
    let metadataChanged = false;
    if (grain) {
      const key = grainKey(grain.round_id, grain.number);
      const index = grains.findIndex((item) => grainKey(item.round_id, item.number) === key);
      if (index < 0) {
        grains = [...grains, grain];
        metadataChanged = true;
      } else if (!sameGrain(grains[index], grain)) {
        grains = grains.slice();
        grains[index] = grain;
        metadataChanged = true;
      }
      if (metadataChanged) {
        grains.sort((a, b) => b.number - a.number);
        if (grains.length > ROUND_CAPACITY) grains.length = ROUND_CAPACITY;
      }
    }

    const roundChanged = !sameRound(current, round) || potCents(current) !== potCents(round);
    if (!roundChanged && !metadataChanged) return { applied: false, gap };

    this.revision++;
    if (applyCore) this.rememberConfirmedRound(round);
    this.publish({ ...this.snapshot, round, grains });
    return { applied: true, gap };
  }

  applyRpcCore(data) {
    return this.applyConfirmedGrain({
      roundId: data.round_id,
      grainNumber: data.grain_number,
      confirmedPot: data.pot_cents,
      roundClosed: data.round_closed === true,
      winnerGrain: data.winner_grain,
    });
  }

  applyRealtimeRound(row) {
    if (!row?.id || !this.snapshot) return false;

    if (row.id !== this.snapshot.round.id) {
      const validOpen = row.status === 'open' && Number.isInteger(row.grain_count) && row.grain_count >= 0 &&
        row.grain_count <= ROUND_CAPACITY && Number.isInteger(row.price_cents) && row.price_cents > 0;
      if (!validOpen || (this.snapshot.active?.id != null && row.id < this.snapshot.active.id)) return false;
      this.revision++;
      this.rememberConfirmedRound(row);
      this.publish({ ...this.snapshot, active: { ...row } });
      return true;
    }

    if (this.inFlight) {
      this.deferredRealtimeRound = row;
      this.revision++;
      return false;
    }

    const current = this.snapshot.round;
    const nextCount = Number.isInteger(row.grain_count)
      ? Math.max(current.grain_count, row.grain_count) : current.grain_count;
    const round = {
      ...current,
      ...row,
      grain_count: nextCount,
      status: current.status === 'tipped' || row.status === 'tipped' ? 'tipped' : current.status,
      winner_grain: row.winner_grain ?? current.winner_grain,
      ended_at: row.ended_at ?? current.ended_at,
      price_cents: Number.isInteger(row.price_cents) && row.price_cents > 0 ? row.price_cents : current.price_cents,
    };
    round.pot_cents = nextCount * round.price_cents;

    const changed = !sameRound(current, round) || potCents(current) !== potCents(round);
    if (!changed) return false;

    this.revision++;
    this.rememberConfirmedRound(round);
    this.publish({ ...this.snapshot, round, active: this.snapshot.active?.id === round.id ? round : this.snapshot.active });
    return true;
  }

  applyRealtimeGrain(row) {
    const grain = this.normalizeRealtimeGrain(row);
    if (!grain || !this.snapshot || this.snapshot.round.id !== grain.round_id) {
      return { applied: false, gap: false };
    }

    const key = grainKey(grain.round_id, grain.number);
    if (this.inFlight) {
      // Without user_id/request_id in the public payload, any grain received while our
      // request is in flight is held until the RPC tells us which round+number is ours.
      this.deferredRealtimeGrains.set(key, grain);
      this.revision++;
      return { applied: false, gap: false, deferred: true };
    }

    return this.applyConfirmedGrain({
      roundId: grain.round_id,
      grainNumber: grain.number,
      grain,
      applyCore: true,
    });
  }

  flushDeferredRealtime(response = null) {
    const ownKey = response?.round_id && validGrainNumber(response?.grain_number)
      ? grainKey(response.round_id, response.grain_number) : null;
    if (ownKey) this.confirmedOwnKeys.add(ownKey);
    if (!this.deferredRealtimeGrains.size) return { applied: false, gap: false };

    const rows = [...this.deferredRealtimeGrains.values()].sort((a, b) => a.number - b.number);
    this.deferredRealtimeGrains.clear();
    let applied = false;
    let gap = false;

    for (const row of rows) {
      const key = grainKey(row.round_id, row.number);
      const isMine = key === ownKey || this.confirmedOwnKeys.has(key);
      const change = this.applyConfirmedGrain({
        roundId: row.round_id,
        grainNumber: row.number,
        grain: { ...row, is_mine: isMine },
        applyCore: key !== ownKey,
      });
      applied ||= change.applied;
      gap ||= change.gap;
    }

    if (applied) timingMark('realtime.ui-applied');
    if (gap) this.scheduleRefresh(0);
    return { applied, gap };
  }

  // One RPC = one SELECT = one consistent picture (016_round_snapshot), so there is
  // nothing to cross-check and nothing to retry. Answers { snapshot } or
  // { stale } when the answer must not be shown: the watched round changed
  // meanwhile ('watch': read again), or this tab already confirmed a newer state
  // through Realtime/RPC ('behind': keep it — that is not a lost connection).
  async readSnapshot() {
    const watchedId = this.watchId;
    const data = await result(this.client.rpc('get_round_snapshot', {
      p_round_id: watchedId ?? null, p_feed_limit: FEED_LIMIT,
    }));
    if (!data?.active) throw new Error('В базе нет открытого раунда.');
    const { active, round } = data;
    if (!round?.id || !Number.isInteger(round.grain_count) || !Array.isArray(data.grains)) {
      throw new Error('Неожиданный ответ базы.');
    }
    if (watchedId !== this.watchId) return { stale: 'watch' };
    if (this.isBelowConfirmedFloor(round) || this.isBelowConfirmedFloor(active)) return { stale: 'behind' };

    const grains = data.grains.filter((grain) => grain?.round_id === round.id && validGrainNumber(grain.number));
    const mine = (Array.isArray(data.mine) ? data.mine : []).filter(validGrainNumber);
    for (const number of mine) this.confirmedOwnKeys.add(grainKey(round.id, number));
    for (const grain of grains) {
      if (grain.is_mine === true) this.confirmedOwnKeys.add(grainKey(grain.round_id, grain.number));
    }
    return { snapshot: { active, round, grains, previous: data.previous ?? null, mine } };
  }

  refresh() {
    if (this.disposed) return Promise.resolve(this.snapshot);
    clearTimeout(this.refreshTimer);
    this.refreshTimer = null;
    this.dirty = true;
    if (this.inFlight) return Promise.resolve(this.snapshot);

    if (!this.refreshPromise) {
      this.refreshPromise = (async () => {
        let passes = 0;
        do {
          this.dirty = false;
          timingMark('reconcile.start');
          let read;
          try {
            read = await this.readSnapshot();
          } finally {
            timingMark('reconcile.end');
          }

          if (this.inFlight) {
            this.dirty = true;
            break;
          }
          passes++;
          // The database answered, so the connection is fine either way.
          if (read.stale !== 'watch') this.onConnection(this.realtime ? 'live' : 'polling');
          if (read.stale) {
            if (read.stale === 'watch') this.dirty = true;
            continue;
          }

          this.watchId = read.snapshot.round.id;
          this.publish(read.snapshot);
        } while (this.dirty && passes < 2 && !this.inFlight && !this.disposed);

        return this.snapshot;
      })().finally(() => {
        this.refreshPromise = null;
        if (this.dirty && !this.inFlight && !this.disposed) this.scheduleRefresh();
      });
    }

    return this.refreshPromise;
  }

  async followActive() {
    this.watchId = null;
    this.revision++;
    return this.refresh();
  }

  cooldownRemainingMs(now = Date.now()) {
    if (!this.cooldownKey || !this.cooldownStorage) return 0;
    try {
      const until = Number(this.cooldownStorage.getItem(this.cooldownKey));
      return Number.isFinite(until) ? Math.max(0, until - now) : 0;
    } catch {
      return 0;
    }
  }

  markCooldown(durationMs, now = Date.now()) {
    const duration = Number(durationMs);
    const currentUntil = now + this.cooldownRemainingMs(now);
    if (!Number.isFinite(duration) || duration <= 0) return currentUntil;
    const until = Math.max(currentUntil, now + Math.ceil(duration));
    try { this.cooldownStorage?.setItem(this.cooldownKey, String(until)); }
    catch { /* Server cooldown remains the final fallback. */ }
    return until;
  }

  rateLimitRemainingMs(now = Date.now()) {
    if (!this.rateLimitKey || !this.cooldownStorage) return 0;
    try {
      const until = Number(this.cooldownStorage.getItem(this.rateLimitKey));
      return Number.isFinite(until) ? Math.max(0, until - now) : 0;
    } catch {
      return 0;
    }
  }

  markRateLimit(durationMs, now = Date.now()) {
    const duration = Number(durationMs);
    const currentUntil = now + this.rateLimitRemainingMs(now);
    if (!Number.isFinite(duration) || duration <= 0) return currentUntil;
    const until = Math.max(currentUntil, now + Math.ceil(duration));
    try { this.cooldownStorage?.setItem(this.rateLimitKey, String(until)); }
    catch { /* Edge rate limit remains authoritative. */ }
    return until;
  }

  async throwGrain() {
    if (this.inFlight) throw new Error('Бросок уже отправляется.');
    if (!this.userId) throw new Error('Сессия ещё не готова.');
    this.inFlight = true;

    try {
      const execute = () => this.throwGrainLocked();
      const locks = globalThis.navigator?.locks;
      return locks?.request
        ? await locks.request(`sand-jar-throw:${this.userId}`, execute)
        : await execute();
    } finally {
      this.inFlight = false;
      const deferredRound = this.deferredRealtimeRound;
      this.deferredRealtimeRound = null;
      if (deferredRound && this.applyRealtimeRound(deferredRound)) timingMark('realtime.ui-applied');
      if (this.dirty) this.scheduleRefresh(0);
    }
  }

  async throwGrainLocked() {
    const retryingAmbiguousRequest = Boolean(this.pending);
    const localRateLimitMs = this.rateLimitRemainingMs();
    if (localRateLimitMs > 0) {
      const rateLimitError = new Error(
        `Слишком много запросов с этой сети. Повторите через ${Math.max(1, Math.ceil(localRateLimitMs / 1000))} с.`);
      rateLimitError.code = 'LOCAL_RATE_LIMIT';
      rateLimitError.status = 429;
      rateLimitError.ambiguous = false;
      rateLimitError.retryAfterMs = localRateLimitMs;
      throw rateLimitError;
    }

    const localCooldownMs = this.cooldownRemainingMs();
    if (!retryingAmbiguousRequest && localCooldownMs > 0) {
      // A different tab for the same anonymous auth session may have thrown
      // while this tab waited for the cross-tab Web Lock.
      this.flushDeferredRealtime();
      const cooldownError = new Error(cooldownMessage(localCooldownMs));
      cooldownError.code = 'LOCAL_COOLDOWN';
      cooldownError.status = 429;
      cooldownError.ambiguous = false;
      cooldownError.cooldownMs = localCooldownMs;
      throw cooldownError;
    }

    if (!this.pending) {
      this.pending = { requestId: crypto.randomUUID() };
      try { this.storage.setItem(this.pendingKey, JSON.stringify(this.pending)); }
      catch {
        this.pending = null;
        throw new Error('Разрешите локальное хранилище для безопасного броска.');
      }
    }

    const requestId = this.pending.requestId;
    const { data, error, status } = await this.throwRequest(requestId);

    if (error) {
      const definiteIngressFailure = error.code === 'RATE_LIMITED';
      const hardFailure = status >= 400 && status < 500 && status !== 408 && status !== 429;
      const serverCooldownMs = error.code === 'P0001' ? cooldownFromError(error) : null;
      const ingressRateLimitMs = error.code === 'RATE_LIMITED' ? rateLimitMsFromError(error) : null;
      if (serverCooldownMs != null && serverCooldownMs > 0) this.markCooldown(serverCooldownMs);
      if (ingressRateLimitMs != null && ingressRateLimitMs > 0) this.markRateLimit(ingressRateLimitMs);
      // A rejected retry cannot disprove a previous ambiguous commit, so preserve
      // its UUID. A fresh request rejected by the edge rate limiter never reached
      // the database RPC and can be discarded safely.
      if ((hardFailure || error.code === 'RATE_LIMITED') && !retryingAmbiguousRequest) {
        this.clearPending();
        // A definite failure means none of the buffered rows can be ours.
        this.flushDeferredRealtime();
      }
      const failure = new Error(error.code === 'P0001'
        ? (serverCooldownMs != null ? cooldownMessage(serverCooldownMs) : 'Между бросками нужно немного подождать.')
        : definiteIngressFailure ? error.message
          : error.code === 'PT402' ? 'Песчинки закончились. Купите ещё, чтобы бросить.'
          : 'Бросок не подтверждён. Нажмите ещё раз, чтобы безопасно повторить запрос.');
      failure.code = error.code || 'THROW_FAILED';
      failure.status = status;
      failure.ambiguous = !definiteIngressFailure && (status === 0 || status === 408 || status === 429 || status >= 500);
      failure.cooldownMs = serverCooldownMs ?? 0;
      failure.retryAfterMs = ingressRateLimitMs ?? 0;
      throw failure;
    }

    const serverCooldownMs = authoritativeCooldownMs(data);
    if (!data?.round_id || !validGrainNumber(data.grain_number) ||
        !Number.isInteger(data.pot_cents) || data.pot_cents < 0 ||
        serverCooldownMs == null ||
        (data.round_closed === true && !validGrainNumber(data.winner_grain))) {
      const failure = new Error('Неожиданный ответ throw_grain.');
      failure.code = 'INVALID_THROW_RESPONSE';
      failure.status = status;
      failure.ambiguous = true;
      throw failure;
    }

    timingMark('throw.rpc-confirmed');
    const ownKey = grainKey(data.round_id, data.grain_number);
    this.confirmedOwnKeys.add(ownKey);
    this.clearPending();
    this.markCooldown(serverCooldownMs);
    this.watchId = data.round_id;
    const applied = this.applyRpcCore(data);
    if (!applied.applied) this.revision++;
    timingMark('throw.ui-applied');
    // The RPC does not return row metadata. Normally Realtime supplies it;
    // recover once if that INSERT event is missing instead of waiting for the next poll.
    this.armRealtimeGapWatch();

    return { ...data };
  }

  clearPending() {
    this.storage?.removeItem(this.pendingKey);
    this.pending = null;
  }

  dispose() {
    this.disposed = true;
    clearTimeout(this.pollTimer);
    this.visibility?.removeEventListener?.('visibilitychange', this.onVisibilityChange);
    clearTimeout(this.refreshTimer);
    clearTimeout(this.realtimeGapTimer);
    this.deferredRealtimeGrains.clear();
    if (this.channel) this.client.removeChannel(this.channel);
  }
}
