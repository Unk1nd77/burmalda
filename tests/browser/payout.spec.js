// Winner payout and «Вывести» (migration 019) in the browser, against the
// mocked backend (backend.mjs). Behind the network guard of playwright.config.js.
import { test, expect } from '@playwright/test';
import { backend } from './backend.mjs';

const PROD = /burmalda\.fans|workers\.dev|toncenter|tonapi\.io|api\.telegram\.org|accounts\.google\.com|fonts\.googleapis\.com|fonts\.gstatic\.com/;

async function guarded(context) {
  const leaks = [];
  await context.route(PROD, (route) => {
    if (!/fonts\.(googleapis|gstatic)\.com/.test(route.request().url())) leaks.push(route.request().url());
    return route.abort();
  });
  return leaks;
}

test('winner: the banner shows the prize (the pot minus the commission) and says it goes to the balance; the rules say the same', async ({ page, context }) => {
  const leaks = await guarded(context);
  const db = backend();
  for (let n = 0; n < 499; n++) db.add();
  await db.mount(context);
  await page.goto('/?intro=0');
  await expect(page.locator('#grainCount')).toHaveAttribute('data-count', '499');

  await page.locator('#howButton').click();
  await expect(page.locator('#howModal')).toContainText('Её хозяин получает 90% банка на баланс, 10% — комиссия игры.');
  await page.locator('#closeHow').click();

  await expect(page.locator('#throwButton')).toBeEnabled();
  await page.locator('#throwButton').click();
  await expect(page.locator('#winnerOverlay')).toHaveClass(/show/, { timeout: 15000 });
  await expect(page.locator('#winnerWho')).toContainText('Песчинка №123');
  await expect(page.locator('#winnerPot')).toHaveText('+3,6 TON');            // 90 % of 500 × 0.008 TON
  await expect(page.locator('#winnerCopy')).toHaveText('Раунд #1 · хозяин песчинки #123 получает 90% банка (4 TON) на баланс. Результат из базы данных.');
  await expect(page.locator('body')).not.toContainText('забирает банк');
  expect(leaks).toEqual([]);
});

test('winner: a round with another commission shows its own share, and my own win says where the money is', async ({ page, context }) => {
  const leaks = await guarded(context);
  const db = backend();
  db.rounds[0].commission_percent = 20;
  for (let n = 0; n < 499; n++) db.add();
  // The server picks #500 this time: the grain this page throws.
  const add = db.add;
  db.add = (...args) => {
    const grain = add(...args);
    if (grain.number === 500) db.rounds[0].winner_grain = 500;
    return grain;
  };
  await db.mount(context);
  await page.goto('/?intro=0');
  await expect(page.locator('#grainCount')).toHaveAttribute('data-count', '499');
  await expect(page.locator('#throwButton')).toBeEnabled();
  await page.locator('#throwButton').click();
  await expect(page.locator('#winnerOverlay')).toHaveClass(/show/, { timeout: 15000 });
  await expect(page.locator('#winnerWho')).toHaveText(/^Песчинка №\d+ — ваша$/);
  await expect(page.locator('#winnerPot')).toHaveText('+3,2 TON');            // 80 % of 4 TON
  await expect(page.locator('#winnerCopy')).toHaveText('Раунд #1 · вам — 80% банка (4 TON) на баланс. Вывести можно в профиле.');
  expect(leaks).toEqual([]);
});

test('«Вывести»: shows what may be withdrawn, sends a request for the amount, and lists it with its status', async ({ page, context }) => {
  const leaks = await guarded(context);
  const db = backend();
  db.ton = 5600000000;          // 2 TON of top-ups + 3.6 TON of winnings (one round at 0.008)
  db.withdrawable = 3600000000;
  await db.mount(context);
  await page.goto('/?intro=0');
  await page.locator('#profileButton').click();
  await expect(page.locator('#profileBalance')).toHaveText('5,6');
  await expect(page.locator('#withdrawable')).toHaveText('3,6');
  await expect(page.locator('#withdrawList')).toBeHidden();

  await page.getByRole('button', { name: 'Вывести', exact: true }).click();
  await expect(page.locator('#withdrawBox')).toBeVisible();
  await expect(page.locator('#withdrawAmount')).toHaveValue('3,6');
  await expect(page.locator('#withdrawNote')).toContainText('TON на кошелёк UQBTv_…CQqR, от 0,1 до 3,6 TON');

  // More than the winnings: refused on the page, nothing sent.
  await page.locator('#withdrawAmount').fill('4');
  await page.getByRole('button', { name: 'Отправить заявку' }).click();
  await expect(page.locator('#withdrawStatus')).toHaveText('Можно вывести не больше 3,6 TON.');
  await page.locator('#withdrawAmount').fill('0,05');
  await page.getByRole('button', { name: 'Отправить заявку' }).click();
  await expect(page.locator('#withdrawStatus')).toHaveText('Минимум для вывода — 0,1 TON.');
  expect(db.withdrawRequests).toEqual([]);

  await page.locator('#withdrawAmount').fill('2');
  await page.getByRole('button', { name: 'Отправить заявку' }).click();
  await expect(page.locator('#withdrawStatus')).toHaveText('Заявка принята: 2 TON, к получению 1,99 TON (комиссия сети 0,01 TON). Отправим на ваш кошелёк.');
  expect(db.withdrawRequests).toHaveLength(1);
  expect(db.withdrawRequests[0].amount).toBe('2000000000');
  expect(db.withdrawRequests[0].requestId).toMatch(/^[0-9a-f-]{36}$/);
  await expect(page.locator('#withdrawBox')).toBeHidden();
  await expect(page.locator('#withdrawable')).toHaveText('1,6');
  await expect(page.locator('#profileBalance')).toHaveText('3,6');
  await expect(page.locator('#tonBalance')).toHaveText('3,6');
  await expect(page.locator('#withdrawList li')).toHaveCount(1);
  await expect(page.locator('#withdrawList li').first()).toContainText('2 TON');
  await expect(page.locator('#withdrawList li em').first()).toHaveText('ждёт отправки');

  // After the owner marked it sent, the next opening of the profile shows it.
  db.withdrawItems[0].status = 'sent';
  await page.locator('#closeProfile').click();
  await page.locator('#profileButton').click();
  await expect(page.locator('#withdrawList li em').first()).toHaveText('отправлено');
  expect(leaks).toEqual([]);
});

test('«Вывести» without winnings or without a TON wallet explains what is missing and sends nothing', async ({ page, context }) => {
  const leaks = await guarded(context);
  const db = backend();
  db.ton = 2000000000;          // top-ups only
  await db.mount(context);
  await page.goto('/?intro=0');
  await page.locator('#profileButton').click();
  await expect(page.locator('#withdrawable')).toHaveText('0');
  await page.getByRole('button', { name: 'Вывести', exact: true }).click();
  await expect(page.locator('#withdrawStatus')).toHaveText('Вывести можно только выигрыш, от 0,1 TON. Сейчас доступно 0 TON.');
  await expect(page.locator('#withdrawBox')).toBeHidden();

  db.withdrawable = 1000000000;
  db.withdrawWallet = null;
  await page.locator('#closeProfile').click();
  await page.locator('#profileButton').click();
  await expect(page.locator('#withdrawable')).toHaveText('1');
  await page.getByRole('button', { name: 'Вывести', exact: true }).click();
  await expect(page.locator('#withdrawStatus')).toHaveText('Выигрыш выводим только на кошелёк профиля. Привяжите его ниже, в «Способах входа».');
  await expect(page.locator('#withdrawBox')).toBeHidden();
  expect(db.withdrawRequests).toEqual([]);
  expect(leaks).toEqual([]);
});
