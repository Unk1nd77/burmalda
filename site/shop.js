// Buying grains: straight from the profile's TON balance. Not enough TON
// closes the shop, plays the "out of grains" meme and offers a top-up.
import { formatTon, nano } from './ton.js';

const $ = (id) => document.getElementById(id);

export const grainsWord = (count) => {
  const n10 = count % 10, n100 = count % 100;
  return n10 === 1 && n100 !== 11 ? 'песчинка' : n10 >= 2 && n10 <= 4 && (n100 < 10 || n100 >= 20) ? 'песчинки' : 'песчинок';
};

// «286 БРОСКОВ»: throws left to the round's end, as the jar's counter says it.
export function throwsLeftText(left) {
  const n10 = left % 10, n100 = left % 100;
  const word = n10 === 1 && n100 !== 11 ? 'БРОСОК' : n10 >= 2 && n10 <= 4 && (n100 < 10 || n100 >= 20) ? 'БРОСКА' : 'БРОСКОВ';
  return `${left} ${word}`;
}

export function createShop({ api, profile, config, say, signal }) {
  const price = nano(config.grain_price_nanoton) ?? 8000000n;
  // A purchase whose answer was lost keeps its request id, so pressing the
  // same pack again repeats it instead of paying twice.
  const pending = new Map();
  let busy = false;

  const close = () => { if ($('shopModal').open) $('shopModal').close(); };

  function open() {
    // Without a profile every way to money leads to the profile, where signing in happens.
    if (!profile.signedIn()) {
      profile.open();
      return;
    }
    $('shopBalance').textContent = formatTon(profile.tonBalance());
    $('shopStatus').textContent = '';
    if (!$('shopModal').open) $('shopModal').showModal();
  }

  function notEnough(grains, cost, balance) {
    close();
    signal('empty');
    const missing = cost > balance ? cost - balance : 0n;
    $('lowText').textContent = `${grains} ${grainsWord(grains)} стоят ${formatTon(cost)} TON, а на балансе ${formatTon(balance)} TON. ` +
      `Не хватает ${formatTon(missing, { max: 9 })} TON.`;
    if (!$('lowModal').open) $('lowModal').showModal();
  }

  async function buy(grains) {
    if (busy) return;
    busy = true;
    const cost = price * BigInt(grains);
    if (profile.tonBalance() < cost && !pending.has(grains)) {
      // Looks short here: ask the server once before saying so (audit H4).
      await profile.refreshBalances();
      if (profile.tonBalance() < cost) {
        busy = false;
        notEnough(grains, cost, profile.tonBalance());
        return;
      }
    }
    $('shopStatus').textContent = 'Покупаем…';
    const requestId = pending.get(grains) ?? crypto.randomUUID();
    pending.set(grains, requestId);
    try {
      const result = await api('/api/account/buy', { request_id: requestId, grains });
      pending.delete(grains);
      profile.setBalances(result);
      $('shopBalance').textContent = formatTon(profile.tonBalance());
      $('shopStatus').textContent = `Готово: +${result.grains} ${grainsWord(result.grains)}, списано ${formatTon(result.cost_nanoton)} TON`;
      // the chat line of the prototype: «Вы купили 10 песчинок за 0,08 TON (тест)»
      say(`Вы купили ${result.grains} ${grainsWord(result.grains)} за ${formatTon(result.cost_nanoton)} TON${config.test_coins === true ? ' (тест)' : ''}`);
      signal('topup');
      setTimeout(close, 700);
    } catch (error) {
      if (!error.ambiguous) pending.delete(grains);
      if (error.code === 'INSUFFICIENT_TON') {
        const balance = nano(error.payload?.ton_balance) ?? profile.tonBalance();
        profile.setBalances({ ton_balance: balance.toString() });
        notEnough(grains, nano(error.payload?.cost_nanoton) ?? cost, balance);
      } else if (error.code === 'SIGN_IN_REQUIRED') {
        close();
        void profile.refresh().then(() => profile.open());
      } else {
        $('shopStatus').textContent = error.message || 'Покупка не прошла.';
      }
    } finally {
      busy = false;
    }
  }

  for (const grains of config.packs ?? [10, 50, 100]) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'pack';
    button.dataset.grains = String(grains);
    const big = document.createElement('b'), unit = document.createElement('span'), cost = document.createElement('em');
    big.textContent = String(grains);
    unit.textContent = grainsWord(grains);
    cost.textContent = `${formatTon(price * BigInt(grains))} TON`;
    button.append(big, unit, cost);
    button.addEventListener('click', () => { void buy(grains); });
    $('shopPacks').append(button);
  }
  $('shopPrice').textContent = `Песчинка стоит ${formatTon(price, { max: 9 })} TON и сразу списывается с баланса.`;
  // #buyButton is wired in app.js, from the first second (audit2 L3).
  $('closeShop').addEventListener('click', close);
  $('closeLow').addEventListener('click', () => $('lowModal').close());
  $('lowTopup').addEventListener('click', () => { $('lowModal').close(); profile.open(); });

  return { open };
}
