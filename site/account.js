// TON wallet through TON Connect, loaded only when a wallet is actually needed:
// signing in with it, linking it to the profile, or paying a top-up from it
// (the only way to top up with TON: the wallet gets the address, the amount
// and the comment ready, the player only confirms).
// The wallet signs a ton_proof over a server challenge; the Worker verifies it
// and signs this session in to the wallet's profile (or links the wallet).
// Vendored (scripts/vendor.mjs, exact version in package.json); relative to this module.
const TON_CONNECT_URL = './vendor/tonconnect-ui.js';

export function createTonConnect({ api, showToast, onSignedIn }) {
  let ready = null, ui = null, mode = null;

  async function link(wallet, proof) {
    const linkMode = mode === 'link';
    mode = null;
    try {
      const profile = await api('/api/wallet/link', {
        address: wallet.account.address,
        network: wallet.account.chain,
        public_key: wallet.account.publicKey,
        state_init: wallet.account.walletStateInit,
        proof,
        link: linkMode,
      });
      onSignedIn(profile, linkMode);
    } catch (error) {
      showToast(error.message || 'Кошелёк не подтверждён.');
      await ui.disconnect().catch(() => {});
    }
  }

  function load() {
    ready ??= (async () => {
      const { TonConnectUI } = await import(TON_CONNECT_URL);
      ui = new TonConnectUI({ manifestUrl: `${location.origin}/tonconnect-manifest.json` });
      ui.onStatusChange((wallet) => {
        const proof = wallet?.connectItems?.tonProof;
        if (mode && proof && 'proof' in proof) void link(wallet, proof.proof);
      });
      await ui.connectionRestored;
      return ui;
    })().catch((error) => {
      ready = null;
      throw error;
    });
    return ready;
  }

  // Opens the wallet list; the wallet signs the challenge while connecting.
  async function connect(nextMode) {
    try {
      await load();
      // A connected wallet must prove itself again for this session.
      if (ui.wallet) await ui.disconnect();
      ui.setConnectRequestParameters({ state: 'loading' });
      const { payload } = await api('/api/wallet/challenge');
      ui.setConnectRequestParameters({ state: 'ready', value: { tonProof: payload } });
      mode = nextMode;
      await ui.openModal();
    } catch (error) {
      mode = null;
      ui?.setConnectRequestParameters(null);
      showToast(error.message || 'Не удалось открыть подключение кошелька.');
    }
  }

  return {
    signIn: () => connect('signin'),
    link: () => connect('link'),
    // For a top-up: a wallet connected in this browser, connecting one first
    // (the TON Connect window, no proof needed: the payment is named by its
    // comment). True once connected; false when the player closed the window.
    async ensureWallet() {
      try { await load(); } catch { return false; }
      if (ui.wallet) return true;
      mode = null;
      ui.setConnectRequestParameters(null);
      return new Promise((resolve) => {
        let done = false, timer = null;
        const stops = [];
        const finish = (value) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          stops.forEach((stop) => { try { stop(); } catch { /* already gone */ } });
          resolve(value);
        };
        stops.push(ui.onStatusChange((wallet) => { if (wallet) finish(true); }, () => finish(false)));
        stops.push(ui.onModalStateChange((state) => {
          if (state?.status !== 'closed' || ui.wallet) return;
          // Closed without a wallet; after picking one, give its app two minutes to answer.
          if (state.closeReason === 'wallet-selected') timer ??= setTimeout(() => finish(Boolean(ui.wallet)), 120000);
          else finish(false);
        }));
        ui.openModal().catch(() => finish(false));
      });
    },
    send: (transaction) => ui.sendTransaction(transaction),
    async disconnect() {
      if (ready) await load().then((loaded) => loaded.wallet && loaded.disconnect()).catch(() => {});
    },
  };
}
