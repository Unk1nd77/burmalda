// Contract: supabase/migrations/001_initial.sql. This module never writes tables.
export const ROUND_CAPACITY = 500;
export const potCents = (round) => Number.isInteger(round.pot_cents) ? round.pot_cents : round.grain_count * round.price_cents;
const roundFields = 'id,status,grain_count,price_cents,winner_grain,started_at,ended_at';
const grainFields = 'id,round_id,number,user_id,nickname,request_id,created_at';
const sameRound = (a, b) => a?.id === b?.id && a?.status === b?.status &&
  a?.grain_count === b?.grain_count && a?.winner_grain === b?.winner_grain;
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
          this.applyRealtimeRound(payload.new);
          this.scheduleRefresh();
        })
        .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'grains' }, (payload) => {
          this.applyRealtimeGrain(payload.new);
          this.scheduleRefresh();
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

  scheduleRefresh() {
    clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => {
      this.refresh().catch(() => this.onConnection('offline'));
    }, 80);
  }

  publish(snapshot) {
    this.snapshot = snapshot;
    this.onSnapshot(snapshot);
  }

  applyRpcCore(data) {
    if (!this.snapshot || this.snapshot.round.id !== data.round_id) return false;
    const current = this.snapshot.round;
    const nextCount = Math.max(current.grain_count, data.grain_number);
    const round = {
      ...current,
      grain_count: nextCount,
      status: data.round_closed ? 'tipped' : current.status,
      winner_grain: data.winner_grain ?? current.winner_grain,
    };
    if (nextCount === data.grain_number && Number.isInteger(data.pot_cents)) round.pot_cents = data.pot_cents;
    else if (nextCount !== current.grain_count) round.pot_cents = nextCount * current.price_cents;
    if (sameRound(current, round) && potCents(current) === potCents(round)) return false;
    this.publish({ ...this.snapshot, round });
    return true;
  }

  applyRealtimeRound(row) {
    if (!row?.id || !this.snapshot || this.snapshot.round.id !== row.id) return false;
    if (this.inFlight) {
      this.deferredRealtimeRound = row;
      return false;
    }
    this.revision++;
    const round = { ...this.snapshot.round, ...row };
    if (Number.isInteger(row.grain_count)) round.pot_cents = row.grain_count * round.price_cents;
    const changed = !sameRound(this.snapshot.round, round) ||
      this.snapshot.round.ended_at !== round.ended_at || potCents(this.snapshot.round) !== potCents(round);
    if (changed) this.publish({ ...this.snapshot, round });
    return true;
  }

  applyRealtimeGrain(grain) {
    const fullRow = grain?.id != null && grain?.round_id != null && Number.isInteger(grain.number) &&
      typeof grain.user_id === 'string' && typeof grain.nickname === 'string' &&
      typeof grain.request_id === 'string' && typeof grain.created_at === 'string';
    if (!fullRow || !this.snapshot || this.snapshot.round.id !== grain.round_id) return false;

    this.revision++;
    const grains = this.snapshot.grains.slice();
    const index = grains.findIndex((item) => item.round_id === grain.round_id && item.number === grain.number);
    if (index >= 0) grains[index] = grain;
    else grains.push(grain);
    grains.sort((a, b) => b.number - a.number);
    if (grains.length > ROUND_CAPACITY) grains.length = ROUND_CAPACITY;

    const pendingOwn = this.inFlight && grain.user_id === this.userId &&
      grain.request_id === this.pending?.requestId;
    const current = this.snapshot.round;
    const round = !pendingOwn && grain.number > current.grain_count
      ? { ...current, grain_count: grain.number, pot_cents: grain.number * current.price_cents }
      : current;
    this.publish({ ...this.snapshot, round, grains });
    return true;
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
      const [grains, previous] = await Promise.all([
        result(this.client.from('grains').select(grainFields).eq('round_id', id)
          .order('number', { ascending: false }).limit(ROUND_CAPACITY)),
        result(this.client.from('rounds').select(roundFields).eq('status', 'tipped')
          .order('id', { ascending: false }).limit(1).maybeSingle()),
      ]);
      const verified = await result(this.client.from('rounds').select(roundFields).eq('id', id).single());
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
        while (this.dirty && !this.inFlight) {
          this.dirty = false;
          const revision = this.revision;
          const snapshot = await this.readSnapshot();
          if (revision !== this.revision) { this.dirty = true; continue; }
          // A throw may start while the read is in progress. Defer its snapshot.
          if (this.inFlight) { this.dirty = true; break; }
          this.watchId = snapshot.round.id;
          this.snapshot = snapshot;
          this.onSnapshot(snapshot);
          this.onConnection(this.realtime ? 'live' : 'polling');
        }
        return this.snapshot;
      })().finally(() => { this.refreshPromise = null; });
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
      const requestId = this.pending.requestId;
      this.clearPending();
      // Preserve the round the RPC actually used, including a replay after reload.
      this.watchId = data.round_id;
      this.revision++;
      // RPC confirms only core state. Never fabricate a grains row for missing metadata.
      this.applyRpcCore(data);
      return { ...data, request_id: requestId };
    } finally {
      this.inFlight = false;
      const deferredRound = this.deferredRealtimeRound;
      this.deferredRealtimeRound = null;
      if (deferredRound) this.applyRealtimeRound(deferredRound);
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
