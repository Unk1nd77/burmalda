import { timingMark } from './timing.js';

// Contract: supabase/migrations/001_initial.sql. This module never writes tables.
export const ROUND_CAPACITY = 500;
export const potCents = (round) => Number.isInteger(round.pot_cents) ? round.pot_cents : round.grain_count * round.price_cents;
const roundFields = 'id,status,grain_count,price_cents,winner_grain,started_at,ended_at';
const grainFields = 'id,round_id,number,user_id,nickname,request_id,created_at';
const grainKey = (roundId, number) => `${roundId}:${number}`;
const sameRound = (a, b) => a?.id === b?.id && a?.status === b?.status &&
  a?.grain_count === b?.grain_count && a?.winner_grain === b?.winner_grain;
const sameGrain = (a, b) => a?.id === b?.id && a?.round_id === b?.round_id && a?.number === b?.number &&
  a?.user_id === b?.user_id && a?.nickname === b?.nickname && a?.request_id === b?.request_id &&
  a?.created_at === b?.created_at;
async function result(query) {
  const { data, error } = await query;
  if (error) throw error;
  return data;
}

export class GameStore {
  constructor(client, { storage, onSnapshot = () => {}, onConnection = () => {} } = {}) {
    this.client = client;
    this.storage = storage;
    this.onSnapshot = onSnapshot;
    this.onConnection = onConnection;
    this.watchId = null;
    this.revision = 0;
    this.snapshot = null;
    this.pending = null;
    this.inFlight = false;
    this.deferredRealtimeRound = null;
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
    // Avoid two anonymous accounts on simultaneous first visits in separate tabs.
    const session = globalThis.navigator?.locks
      ? await navigator.locks.request('sand-jar-anonymous-init', restore) : await restore();
    this.userId = session.user.id;
    this.pendingKey = `sand-jar:pending:${this.userId}`;
    try { this.pending = JSON.parse(this.storage?.getItem(this.pendingKey) || 'null'); }
    catch { this.pending = null; }
    if (this.pending && !/^[\da-f-]{36}$/i.test(this.pending.requestId)) this.pending = null;
    if (!this.channel) {
      this.channel = this.client.channel('sand-jar-db')
        .on('postgres_changes', { event: '*', schema: 'public', table: 'rounds' }, (payload) => {
          timingMark('realtime.received');
          if (this.applyRealtimeRound(payload.new)) timingMark('realtime.ui-applied');
          this.scheduleRefresh();
        })
        .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'grains' }, (payload) => {
          timingMark('realtime.received');
          const applied = this.applyRealtimeGrain(payload.new);
          if (applied.applied) timingMark('realtime.ui-applied');
          this.scheduleRefresh(applied.gap ? 0 : 80);
        })
        .subscribe((status) => {
          this.realtime = status === 'SUBSCRIBED';
          this.onConnection(this.realtime ? 'live' : 'polling');
          if (this.realtime) this.scheduleRefresh(); // Backfill every (re)subscription.
        });
    }
    this.pollTimer ??= setInterval(() => this.scheduleRefresh(), 5000);
    await this.refresh();
    return this.snapshot;
  }

  scheduleRefresh(delay = 80) {
    clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => {
      this.refresh().catch(() => this.onConnection('offline'));
    }, delay);
  }

  publish(snapshot) {
    this.snapshot = snapshot;
    this.onSnapshot(snapshot);
  }

  applyConfirmedGrain({
    roundId, grainNumber, confirmedPot = null, roundClosed = false,
    winnerGrain = null, grain = null, applyCore = true,
  }) {
    if (!this.snapshot || this.snapshot.round.id !== roundId || !Number.isInteger(grainNumber)) {
      return { applied: false, gap: false };
    }

    const current = this.snapshot.round;
    const gap = applyCore && grainNumber > current.grain_count + 1;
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
      else if (nextCount !== current.grain_count) round.pot_cents = nextCount * round.price_cents;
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

    const roundChanged = !sameRound(current, round) ||
      current.price_cents !== round.price_cents || current.ended_at !== round.ended_at ||
      potCents(current) !== potCents(round);
    if (!roundChanged && !metadataChanged) return { applied: false, gap };

    this.revision++;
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
    if (!row?.id || !this.snapshot || this.snapshot.round.id !== row.id) return false;
    if (this.inFlight) {
      this.deferredRealtimeRound = row;
      return false;
    }
    const current = this.snapshot.round;
    const nextCount = Number.isInteger(row.grain_count)
      ? Math.max(current.grain_count, row.grain_count) : current.grain_count;
    // Realtime delivery can be out of order. Never let an older round event undo a newer
    // server-confirmed core state; full reconciliation is allowed to correct downward later.
    const round = {
      ...current,
      ...row,
      grain_count: nextCount,
      status: current.status === 'tipped' || row.status === 'tipped' ? 'tipped' : current.status,
      winner_grain: row.winner_grain ?? current.winner_grain,
      ended_at: row.ended_at ?? current.ended_at,
    };
    round.pot_cents = nextCount * round.price_cents;
    const changed = !sameRound(current, round) ||
      current.price_cents !== round.price_cents || current.ended_at !== round.ended_at ||
      potCents(current) !== potCents(round);
    if (!changed) return false;
    this.revision++;
    this.publish({ ...this.snapshot, round });
    return true;
  }

  applyRealtimeGrain(grain) {
    const fullRow = grain?.id != null && grain?.round_id != null && Number.isInteger(grain.number) &&
      typeof grain.user_id === 'string' && typeof grain.nickname === 'string' &&
      typeof grain.request_id === 'string' && typeof grain.created_at === 'string';
    if (!fullRow) return { applied: false, gap: false };

    const pendingOwn = this.inFlight && grain.user_id === this.userId &&
      grain.request_id === this.pending?.requestId;
    return this.applyConfirmedGrain({
      roundId: grain.round_id,
      grainNumber: grain.number,
      grain,
      applyCore: !pendingOwn,
    });
  }

  async readSnapshot() {
    for (let attempt = 0; attempt < 4; attempt++) {
      const revision = this.revision;
      const active = await result(this.client.from('rounds').select(roundFields)
        .eq('status', 'open').order('id', { ascending: false }).limit(1).maybeSingle());
      if (!active) throw new Error('В базе нет открытого раунда.');
      const id = this.watchId ?? active.id;
      const round = id === active.id ? active : await result(this.client.from('rounds')
        .select(roundFields).eq('id', id).maybeSingle());
      if (!round) { this.watchId = null; this.revision++; continue; }

      const [grains, previous, verified] = await Promise.all([
        result(this.client.from('grains').select(grainFields).eq('round_id', id)
          .order('number', { ascending: false }).limit(ROUND_CAPACITY)),
        result(this.client.from('rounds').select(roundFields).eq('status', 'tipped')
          .order('id', { ascending: false }).limit(1).maybeSingle()),
        result(this.client.from('rounds').select(roundFields).eq('id', id).single()),
      ]);
      // SELECTs are separate HTTP requests: don't publish a torn snapshot at grain 500.
      if (revision !== this.revision || !sameRound(round, verified) || grains.length !== round.grain_count) continue;
      return { active, round, grains, previous, userId: this.userId };
    }
    throw new Error('Раунд обновляется. Повторяем синхронизацию.');
  }

  refresh() {
    this.dirty = true;
    if (this.inFlight) return Promise.resolve(this.snapshot);
    if (!this.refreshPromise) {
      this.refreshPromise = (async () => {
        let passes = 0;
        do {
          this.dirty = false;
          timingMark('reconcile.start');
          let snapshot;
          try {
            snapshot = await this.readSnapshot();
          } finally {
            timingMark('reconcile.end');
          }
          // A throw may start while the read is in progress. Defer its snapshot.
          if (this.inFlight) { this.dirty = true; break; }
          this.watchId = snapshot.round.id;
          this.publish(snapshot);
          this.onConnection(this.realtime ? 'live' : 'polling');
          passes++;
        } while (this.dirty && passes < 2 && !this.inFlight);
        return this.snapshot;
      })().finally(() => {
        this.refreshPromise = null;
        if (this.dirty && !this.inFlight) this.scheduleRefresh();
      });
    }
    return this.refreshPromise;
  }

  async followActive() {
    this.watchId = null;
    this.revision++;
    return this.refresh();
  }

  async throwGrain() {
    if (this.inFlight) throw new Error('Бросок уже отправляется.');
    if (!this.userId) throw new Error('Сессия ещё не готова.');
    this.inFlight = true;
    try {
      if (!this.pending) {
        this.pending = { requestId: crypto.randomUUID() };
        // Fail before RPC if request ID cannot survive a reload.
        try { this.storage.setItem(this.pendingKey, JSON.stringify(this.pending)); }
        catch { this.pending = null; throw new Error('Разрешите локальное хранилище для безопасного броска.'); }
      }
      const { data, error, status } = await this.client.rpc('throw_grain', { p_request_id: this.pending.requestId });
      if (error) {
        // A transport error may hide a committed throw. Keep its ID for retry.
        if (status >= 400 && status < 500 && status !== 408 && status !== 429) this.clearPending();
        throw new Error(error.code === 'P0001' ? 'Между бросками нужно подождать 2 секунды.' :
          'Бросок не подтверждён. Нажмите ещё раз, чтобы безопасно повторить запрос.');
      }
      if (!data?.round_id || !Number.isInteger(data.grain_number)) throw new Error('Неожиданный ответ throw_grain.');
      timingMark('throw.rpc-confirmed');
      const requestId = this.pending.requestId;
      this.clearPending();
      // Preserve the round the RPC actually used, including a replay after reload.
      this.watchId = data.round_id;
      this.revision++;
      // RPC confirms only core state. Never fabricate a grains row for missing metadata.
      this.applyRpcCore(data);
      timingMark('throw.ui-applied');
      return { ...data, request_id: requestId };
    } finally {
      this.inFlight = false;
      const deferredRound = this.deferredRealtimeRound;
      this.deferredRealtimeRound = null;
      if (deferredRound && this.applyRealtimeRound(deferredRound)) timingMark('realtime.ui-applied');
      if (this.dirty) this.scheduleRefresh(0);
    }
  }

  clearPending() {
    this.storage?.removeItem(this.pendingKey);
    this.pending = null;
  }

  dispose() {
    clearInterval(this.pollTimer);
    clearTimeout(this.refreshTimer);
    if (this.channel) this.client.removeChannel(this.channel);
  }
}
