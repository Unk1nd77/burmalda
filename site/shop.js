// Grain purchases: balance of purchased grains and the TON payment dialog.
// The balance itself lives in the database; this module only reads it.
const $ = (id) => document.getElementById(id);
const PACKS = [10, 50, 100];
const POLL_MS = 5000;
const TRANSFER_VALID_SECONDS = 600;

export function createShop({ client, account, showToast, onBalance }) {
  let balance = null, pollTimer = null, busy = false;

  const setBalance = (value) => {
    if (!Number.isInteger(value) || value < 0) return;
    const grew = balance != null && value > balance;
    balance = value;
    onBalance(balance);
    if (grew && $('shopModal').open) {
      showToast(`Оплата получена · песчинок на балансе: ${balance}`);
      close();
    }
  };

  async function refresh() {
    try {
      const { data, error } = await client.rpc('get_my_grain_balance');
      if (!error) setBalance(data);
    } catch { /* Balance stays unknown; the server still enforces it on throw. */ }
    return balance;
  }

  function stopPolling() {
    clearInterval(pollTimer);
    pollTimer = null;
  }

  function showStep(waiting) {
    $('shopPacks').hidden = waiting;
    $('shopPayment').hidden = !waiting;
  }

  function close() {
    stopPolling();
    if ($('shopModal').open) $('shopModal').close();
  }

  function open() {
    // Grains belong to a wallet, so buying starts with connecting one.
    if (!account?.isLinked()) {
      if (account) void account.connect(open);
      else showToast('Подключение кошелька недоступно. Обновите страницу.');
      return;
    }
    showStep(false);
    if (!$('shopModal').open) $('shopModal').showModal();
  }

  async function buy(grains) {
    if (busy) return;
    busy = true;
    try {
      const { data: sessionData } = await client.auth.getSession();
      const accessToken = sessionData?.session?.access_token;
      if (!accessToken) throw new Error('Сессия не готова. Обновите страницу.');
      const response = await fetch('/api/checkout', {
        method: 'POST',
        headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ grains }),
        signal: AbortSignal.timeout(15000),
      });
      const payment = await response.json().catch(() => null);
      if (payment?.code === 'WALLET_REQUIRED') {
        close();
        void account.reconnect(open);
        return;
      }
      if (!response.ok || !payment?.address) {
        throw new Error(payment?.code === 'PAYMENTS_NOT_CONFIGURED'
          ? 'Оплата пока не настроена.' : payment?.message || 'Не удалось создать платёж.');
      }

      // The wallet shows the transfer with the amount and comment already filled in.
      try {
        await account.sendTransaction({
          validUntil: Math.floor(Date.now() / 1000) + TRANSFER_VALID_SECONDS,
          messages: [{ address: payment.address, amount: payment.amount_nanoton, payload: payment.payload }],
        });
      } catch {
        throw new Error('Перевод не подтверждён в кошельке.');
      }

      $('shopSummary').textContent = `${payment.grains} песчинок · ${payment.amount_ton} TON`;
      showStep(true);
      stopPolling();
      pollTimer = setInterval(refresh, POLL_MS);
    } catch (error) {
      showToast(error.message || 'Не удалось создать платёж.');
    } finally {
      busy = false;
    }
  }

  for (const grains of PACKS) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'shop-pack';
    button.textContent = `${grains} песчинок`;
    button.addEventListener('click', () => { void buy(grains); });
    $('shopPacks').append(button);
  }
  $('buyButton').addEventListener('click', open);
  $('closeShop').addEventListener('click', close);
  $('shopModal').addEventListener('close', stopPolling);

  return { open, refresh, setBalance, balance: () => balance };
}
