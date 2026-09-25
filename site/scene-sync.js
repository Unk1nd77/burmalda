import { ROUND_CAPACITY } from './game-store.js';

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
      this.seen = new Set(grains.map((grain) => grain.request_id));
      this.reset(round);
      return;
    }
    const fresh = grains.filter((grain) => !this.seen.has(grain.request_id) && grain.request_id !== pendingRequest);
    for (const grain of fresh.slice().reverse()) {
      this.seen.add(grain.request_id);
      if (fresh.length <= 20 && !this.scene.falling) this.scene.add(grain.user_id === userId);
    }
    if (round.status === 'tipped') {
      clearTimeout(this.settleTimer);
      if (fresh.length > 20) this.reset(round);
      else this.scene.tip();
    } else if (previousCount !== round.grain_count) {
      clearTimeout(this.settleTimer);
      // Let one falling grain land, then reconcile the aggregate visual fill.
      this.settleTimer = setTimeout(() => this.reset(this.round), 4000);
    }
  }

  confirm(response) {
    if (this.round?.id !== response.round_id) { this.deferred = response; return; }
    if (this.seen.has(response.request_id)) return;
    this.seen.add(response.request_id);
    if (!response.replayed && !this.scene.falling) this.scene.add(true);
  }

  ready() {
    if (this.deferred && this.deferred.round_id === this.round?.id) {
      if (!this.deferred.replayed) this.scene.add(true);
      this.deferred = null;
    }
    if (this.round?.status === 'tipped') this.scene.tip();
  }
}
