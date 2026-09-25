import { timingMark } from './timing.js';

// Contract: supabase/migrations/001_initial.sql. This module never writes tables.
export const ROUND_CAPACITY = 500;
export const potCents = (round) => Number.isInteger(round.pot_cents)
  ? round.pot_cents : round.grain_count * round.price_cents;

const roundFields = 'id,status,grain_count,price_cents,winner_grain,started_at,ended_at';
const grainFields = 'id,round_id,number,user_id,nickname,request_id,created_at';
const grainKey = (roundId, number) => `${roundId}:${number}`;
const validGrainNumber = (number) => Number.isInteger(number) && number > 0 && number <= ROUND_CAPACITY;
const sameRound = (a, b) => a?.id === b?.id && a?.status === b?.status &&
  a?.grain_count === b?.grain_count && a?.price_cents === b?.price_cents &&
  a?.winner_grain === b?.winner_grain && a?.started_at === b?.started_at &&
  a?.ended_at === b?.ended_at;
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
    this.deferredOwnRealtime = new Map();
    this.confirmedRounds = new Map();
    this.disposed = false;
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
          if (this.realtime) this.scheduleRefresh();
        });
    }

    this.pollTimer ??= setInterval(() => this.scheduleRefresh(), 5000);
    await this.refresh();
    return this.snapshot;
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

  publish(snapshot) {
    this.snapshot = snapshot;
    this.onSnapshot(snapshot);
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

  applyConfirmedGrain({
    roundId, grainNumber, confirmedPot = null, roundClosed = false,
    winnerGrain = null, grain = null, applyCore = true,
  }) {
    if (!this.snapshot || this.snapshot.round.id !== roundId || !validGrainNumber(grainNumber)) {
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

  applyRealtimeGrain(grain) {
    const fullRow = grain?.id != null && grain?.round_id != null && validGrainNumber(grain.number) &&
      typeof grain.user_id === 'string' && typeof grain.nickname === 'string' &&
      typeof grain.request_id === 'string' && typeof grain.created_at === 'string';
    if (!fullRow || !this.snapshot || this.snapshot.round.id !== grain.round_id) {
      return { applied: false, gap: false };
    }

    const pendingOwn = this.inFlight && grain.user_id === this.userId &&
      grain.request_id === this.pending?.requestId;
    if (pendingOwn) {
      this.deferredOwnRealtime.set(grain.request_id, grain);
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

  flushDeferredOwnRealtime(response) {
    const requestId = response?.request_id;
    const grain = requestId ? this.deferredOwnRealtime.get(requestId) : null;
    if (!grain) return false;
    this.deferredOwnRealtime.delete(requestId);

    if (grain.round_id !== response.round_id || grain.number !== response.grain_number) {
      this.scheduleRefresh(0);
      return false;
    }

    const applied = this.applyConfirmedGrain({
      roundId: grain.round_id,
      grainNumber: grain.number,
      grain,
      applyCore: false,
    });
    if (applied.applied) timingMark('realtime.ui-applied');
    return applied.applied;
  }

  async readSnapshot() {
    const getActive = () => result(this.client.from('rounds').select(roundFields)
      .eq('status', 'open').order('id', { ascending: false }).limit(1).maybeSingle());
    const getPrevious = () => result(this.client.from('rounds').select(roundFields)
      .eq('status', 'tipped').order('id', { ascending: false }).limit(1).maybeSingle());
    const getRound = (id) => result(this.client.from('rounds').select(roundFields).eq('id', id).maybeSingle());
    const getGrains = (id) => result(this.client.from('grains').select(grainFields).eq('round_id', id)
      .order('number', { ascending: false }).limit(ROUND_CAPACITY));

    for (let attempt = 0; attempt < 4; attempt++) {
      const revision = this.revision;
      const watchedId = this.watchId;
      let active, previous, round, grains;

      if (watchedId != null) {
        [active, previous, round, grains] = await Promise.all([
          getActive(), getPrevious(), getRound(watchedId), getGrains(watchedId),
        ]);
        if (!active) throw new Error('В базе нет открытого раунда.');
        if (!round) {
          this.watchId = null;
          this.revision++;
          continue;
        }
      } else {
        [active, previous] = await Promise.all([getActive(), getPrevious()]);
        if (!active) throw new Error('В базе нет открытого раунда.');
        round = active;
        grains = await getGrains(round.id);
      }

      const [verified, verifiedActive] = await Promise.all([
        getRound(round.id),
        active.id === round.id ? Promise.resolve(null) : getRound(active.id),
      ]);
      const finalActive = active.id === round.id ? verified : verifiedActive;

      if (revision !== this.revision || !verified || !finalActive ||
          !sameRound(round, verified) || !sameRound(active, finalActive) ||
          grains.length !== verified.grain_count ||
          this.isBelowConfirmedFloor(verified) || this.isBelowConfirmedFloor(finalActive)) {
        continue;
      }

      return { active: finalActive, round: verified, grains, previous, userId: this.userId };
    }

    throw new Error('Раунд обновляется. Повторяем синхронизацию.');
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
          let snapshot;
          try {
            snapshot = await this.readSnapshot();
          } finally {
            timingMark('reconcile.end');
          }

          if (this.inFlight) {
            this.dirty = true;
            break;
          }

          this.watchId = snapshot.round.id;
          this.publish(snapshot);
          this.onConnection(this.realtime ? 'live' : 'polling');
          passes++;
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

  async throwGrain() {
    if (this.inFlight) throw new Error('Бросок уже отправляется.');
    if (!this.userId) throw new Error('Сессия ещё не готова.');
    this.inFlight = true;

    try {
      if (!this.pending) {
        this.pending = { requestId: crypto.randomUUID() };
        try { this.storage.setItem(this.pendingKey, JSON.stringify(this.pending)); }
        catch {
          this.pending = null;
          throw new Error('Разрешите локальное хранилище для безопасного броска.');
        }
      }

      const requestId = this.pending.requestId;
      const { data, error, status } = await this.client.rpc('throw_grain', { p_request_id: requestId });

      if (error) {
        const hardFailure = status >= 400 && status < 500 && status !== 408 && status !== 429;
        if (hardFailure) {
          this.deferredOwnRealtime.delete(requestId);
          this.clearPending();
        }
        throw new Error(error.code === 'P0001' ? 'Между бросками нужно подождать 2 секунды.' :
          'Бросок не подтверждён. Нажмите ещё раз, чтобы безопасно повторить запрос.');
      }

      if (!data?.round_id || !validGrainNumber(data.grain_number) ||
          !Number.isInteger(data.pot_cents) || data.pot_cents < 0 ||
          (data.round_closed === true && !validGrainNumber(data.winner_grain))) {
        throw new Error('Неожиданный ответ throw_grain.');
      }

      timingMark('throw.rpc-confirmed');
      this.clearPending();
      this.watchId = data.round_id;
      const applied = this.applyRpcCore(data);
      if (!applied.applied) this.revision++;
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
    this.disposed = true;
    clearInterval(this.pollTimer);
    clearTimeout(this.refreshTimer);
    this.deferredOwnRealtime.clear();
    if (this.channel) this.client.removeChannel(this.channel);
  }
}
