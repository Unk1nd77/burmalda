// Player account = TON wallet, connected through TON Connect. The wallet signs
// a ton_proof over a server challenge; the Worker verifies it and links the
// wallet to this session. Purchased grains belong to the wallet.
const $ = (id) => document.getElementById(id);
const TON_CONNECT_URL = 'https://esm.sh/@tonconnect/ui@3.0.2';

export async function createAccount({ client, showToast, onChange }) {
  const { TonConnectUI, toUserFriendlyAddress } = await import(TON_CONNECT_URL);
  const ui = new TonConnectUI({ manifestUrl: `${location.origin}/tonconnect-manifest.json` });
  // A wallet restored from a previous visit was linked back then; a freshly
  // connected one counts only after the Worker accepted its proof.
  let linked = false, afterLink = null;

  const shortAddress = () => {
    const address = toUserFriendlyAddress(ui.wallet.account.address);
    return `${address.slice(0, 4)}…${address.slice(-4)}`;
  };

  function render() {
    $('accountButton').textContent = linked ? shortAddress() : 'Подключить кошелёк';
    if (linked) $('accountCurrent').textContent = toUserFriendlyAddress(ui.wallet.account.address);
  }

  async function api(path, body = {}) {
    const { data } = await client.auth.getSession();
    const accessToken = data?.session?.access_token;
    if (!accessToken) throw new Error('Сессия не готова. Обновите страницу.');
    const response = await fetch(path, {
      method: 'POST',
      headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok) throw new Error(payload?.message || 'Не удалось связаться с сервером.');
    return payload;
  }

  // The wallet signs this challenge while connecting.
  async function prepareProof() {
    ui.setConnectRequestParameters({ state: 'loading' });
    try {
      const { payload } = await api('/api/wallet/challenge');
      ui.setConnectRequestParameters({ state: 'ready', value: { tonProof: payload } });
    } catch (error) {
      ui.setConnectRequestParameters(null);
      throw error;
    }
  }

  async function link(wallet, proof) {
    try {
      const result = await api('/api/wallet/link', {
        address: wallet.account.address,
        network: wallet.account.chain,
        public_key: wallet.account.publicKey,
        state_init: wallet.account.walletStateInit,
        proof,
      });
      linked = true;
      render();
      onChange(result.grain_balance);
      const then = afterLink;
      afterLink = null;
      then?.();
    } catch (error) {
      afterLink = null;
      showToast(error.message || 'Кошелёк не подтверждён.');
      await ui.disconnect().catch(() => {});
    }
  }

  ui.onStatusChange((wallet) => {
    if (!wallet) {
      linked = false;
      render();
      onChange(null);
      return;
    }
    const proof = wallet.connectItems?.tonProof;
    if (proof && 'proof' in proof) void link(wallet, proof.proof);
  });

  async function connect(then = null) {
    afterLink = then;
    try {
      // A connected wallet without a confirmed link has to prove itself again.
      if (ui.wallet) await ui.disconnect();
      await prepareProof();
      await ui.openModal();
    } catch (error) {
      afterLink = null;
      showToast(error.message || 'Не удалось открыть подключение кошелька.');
    }
  }

  async function disconnect() {
    try { await api('/api/wallet/unlink'); }
    catch { /* The local disconnect below still ends the session on this device. */ }
    await ui.disconnect().catch(() => {});
    $('accountModal').close();
  }

  $('accountButton').addEventListener('click', () => {
    if (linked) $('accountModal').showModal();
    else void connect();
  });
  $('closeAccount').addEventListener('click', () => $('accountModal').close());
  $('accountDisconnect').addEventListener('click', () => { void disconnect(); });

  await ui.connectionRestored;
  linked = Boolean(ui.wallet);
  render();

  return {
    isLinked: () => linked,
    connect,
    // The server no longer knows this wallet for the session: prove it again.
    reconnect: (then) => { linked = false; render(); return connect(then); },
    sendTransaction: (transaction) => ui.sendTransaction(transaction),
  };
}
