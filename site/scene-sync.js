import { ROUND_CAPACITY } from './game-store.js';

const grainKey = (grain) => `${grain.round_id}:${grain.number}`;

// Visual adapter only: never writes or derives game results from physics counts.
export class SceneSync {
  constructor(scene, onReset = () => {}) {
    this.scene = scene;
    this.onReset = onReset;
    this.seen = new Set();
  }

  reset(round) {
    this.onReset();
    // Fill is a visual approximation, not the logical number of throws.
    const fill = round.grain_count === 0 ? -1 : Math.max(-.06, round.grain_count / ROUND_CAPACITY * .9 - .06);
    const position = this.scene.camera?.position.clone();
    const target = this.scene.controls?.target.clone();
    this.scene.reset(fill);
    if (position && this.sameRound) {
      this.scene.camera.position.copy(position);
      this.scene.controls.target.copy(target);
    }
  }

  update(snapshot, pendingRequest) {
    const { round, grains, userId } = snapshot;
    this.sameRound = this.round?.id === round.id;
    const previousCount = this.round?.grain_count;
    this.round = round;
    if (!this.sameRound) {
      clearTimeout(this.settleTimer);
      this.tipPending = false;
      this.seen = new Set(grains.map(grainKey));
      this.reset(round);
      return;
    }
    const fresh = grains.filter((grain) => !this.seen.has(grainKey(grain)) && grain.request_id !== pendingRequest);
    for (const grain of fresh.slice().reverse()) {
      this.seen.add(grainKey(grain));
      if (fresh.length <= 20 && !this.scene.falling) this.scene.add(grain.user_id === userId);
    }
    if (round.status === 'tipped') {
      clearTimeout(this.settleTimer);
      const latestRowPresent = grains.some((grain) => grain.round_id === round.id && grain.number === round.grain_count);
      // An own Realtime row can be buffered until its RPC confirms while a rounds UPDATE
      // already exposes the tipped core state. Keep waiting across repeated tipped snapshots:
      // tipping early would set scene.falling and prevent confirm() from animating grain #500.
      if (!latestRowPresent) this.tipPending = true;
      else if (fresh.length > 20) this.reset(round);
      else {
        this.tipPending = false;
        this.scene.tip();
      }
    } else if (previousCount !== round.grain_count) {
      clearTimeout(this.settleTimer);
      // Let one falling grain land, then reconcile the aggregate visual fill.
      this.settleTimer = setTimeout(() => this.reset(this.round), 4000);
    }
  }

  confirm(response) {
    const key = grainKey({ round_id: response.round_id, number: response.grain_number });
    const seen = this.seen.has(key);
    if (!seen) this.seen.add(key);
    if (this.round?.id !== response.round_id) {
      if (!seen) this.deferred = response;
      return;
    }
    if (!seen && !response.replayed && !this.scene.falling) this.scene.add(true);
    if (this.tipPending) {
      this.tipPending = false;
      this.scene.tip();
    }
  }

  ready() {
    if (this.deferred && this.deferred.round_id === this.round?.id) {
      this.seen.add(grainKey({ round_id: this.deferred.round_id, number: this.deferred.grain_number }));
      if (!this.deferred.replayed) this.scene.add(true);
      this.deferred = null;
    }
    if (this.round?.status === 'tipped') {
      this.tipPending = false;
      this.scene.tip();
    }
  }
}
