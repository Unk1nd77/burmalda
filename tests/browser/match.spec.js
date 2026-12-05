// The page as the agreed prototype (scratchpad efir/index.html, 15.10): the stream chat,
// the «ДО ЗАНОСА · N БРОСКОВ» counter, the header without «Правила»; and the dev-only
// «+1 TON (тест)» (migration 021). Behind the network guard of playwright.config.js.
import { test, expect } from '@playwright/test';
import { backend, openRound } from './backend.mjs';

const PROD = /burmalda\.fans|workers\.dev|toncenter|tonapi\.io|api\.telegram\.org|accounts\.google\.com|fonts\.googleapis\.com|fonts\.gstatic\.com/;
async function guarded(context) {
  const leaks = [];
  await context.route(PROD, (route) => {
    if (!/fonts\.(googleapis|gstatic)\.com/.test(route.request().url())) leaks.push(route.request().url());
    return route.abort();
  });
  return leaks;
}

// Round 1 won by vovan228 (grain 155), round 2 open with `count` throws of lexa_ton.
function twoRounds(count) {
  const db = backend();
  db.rounds[0] = { ...db.rounds[0], status: 'tipped', grain_count: 500, winner_grain: 155, ended_at: new Date().toISOString() };
  db.grains.push({ id: 1, round_id: 1, number: 155, user_id: 'someone', nickname: 'vovan228', request_id: 'r', created_at: new Date().toISOString() });
  db.rounds.push(openRound(2));
  for (let n = 0; n < count; n++) db.add('someone').nickname = 'lexa_ton';
  return db;
}

test('chat: throws stacked from the bottom, yours as «вы», the last winner on the yellow plate; new throws go under it', async ({ page, context }) => {
  const leaks = await guarded(context);
  const db = twoRounds(3);
  await db.mount(context);
  await page.goto('/?intro=0');
  await expect(page.locator('#grainCount')).toHaveAttribute('data-count', '3');
  const texts = () => page.locator('#activityList li').allTextContents();
  await expect.poll(texts).toEqual(['lexa_ton закинул №1', 'lexa_ton закинул №2', 'lexa_ton закинул №3',
    'В прошлом раунде vovan228 забрал 3,6 TON']);
  await expect(page.locator('#activityList li.sys')).toHaveCSS('background-color', 'rgb(255, 198, 41)');
  // No tabs, no «Прошлый занос» box.
  await expect(page.locator('[role="tab"], #myTab, .previous')).toHaveCount(0);

  await page.locator('#throwButton').click();
  await expect(page.locator('#activityList li').last()).toHaveText('вы закинули №4');
  await expect(page.locator('#activityList li.mine b')).toHaveCSS('color', 'rgb(255, 198, 41)');
  db.broadcast(Object.assign(db.add('someone'), { nickname: 'marina.k' }));
  await expect.poll(texts).toEqual(['lexa_ton закинул №1', 'lexa_ton закинул №2', 'lexa_ton закинул №3',
    'В прошлом раунде vovan228 забрал 3,6 TON', 'вы закинули №4', 'marina.k закинул №5']);
  // Others' names are coloured from the prototype's palette; a name is the same colour on every row.
  const colors = await page.locator('#activityList li.throw:not(.mine) b').evaluateAll((items) => items.map((b) => getComputedStyle(b).color));
  expect(new Set(colors.slice(0, 3)).size).toBe(1);
  expect(leaks).toEqual([]);
});

test('chat: at most 12 rows — the plate is pushed out by later throws', async ({ page, context }) => {
  await guarded(context);
  const db = twoRounds(0);
  await db.mount(context);
  await page.goto('/?intro=0');
  await expect(page.locator('#activityList li')).toHaveText(['В прошлом раунде vovan228 забрал 3,6 TON']);
  for (let n = 0; n < 12; n++) db.broadcast(db.add('someone'));
  await expect(page.locator('#grainCount')).toHaveAttribute('data-count', '12');
  await expect(page.locator('#activityList li')).toHaveCount(12);
  await expect(page.locator('#activityList li.sys')).toHaveCount(0);
});

test('counter: «ДО ЗАНОСА» and the throws left with the Russian plural; «БАНК РАУНДА 0002»; red segments from 450', async ({ page, context }) => {
  await guarded(context);
  const db = twoRounds(214);
  await db.mount(context);
  await page.goto('/?intro=0');
  await expect(page.locator('#statusLabel')).toHaveText('ДО ЗАНОСА');
  await expect(page.locator('#grainCount')).toHaveText('286 БРОСКОВ');
  await expect(page.locator('.hud small')).toHaveText('БАНК РАУНДА 0002');
  await expect(page.locator('#potValue')).toHaveText('1,712 TON');
  await expect(page.locator('#segs span.on')).toHaveCount(21);
  const words = await page.evaluate(async () => {
    const { throwsLeftText } = await import('./shop.js');
    return [0, 1, 2, 4, 5, 11, 12, 14, 21, 22, 25, 101, 111, 112, 286, 500].map(throwsLeftText);
  });
  expect(words).toEqual(['0 БРОСКОВ', '1 БРОСОК', '2 БРОСКА', '4 БРОСКА', '5 БРОСКОВ', '11 БРОСКОВ', '12 БРОСКОВ', '14 БРОСКОВ',
    '21 БРОСОК', '22 БРОСКА', '25 БРОСКОВ', '101 БРОСОК', '111 БРОСКОВ', '112 БРОСКОВ', '286 БРОСКОВ', '500 БРОСКОВ']);
  for (let n = 214; n < 451; n++) db.add('someone');
  db.broadcast(db.add('someone'));
  await expect(page.locator('#grainCount')).toHaveText('48 БРОСКОВ');
  await expect(page.locator('#segs span.hot')).toHaveCount(45);
  await expect(page.locator('#activityList li.sys').last()).toHaveText('Банка почти полна — осталось меньше 50 бросков');
});

test('header: «? Войти» and «Звук» only; the rules are in the footer', async ({ page, context }) => {
  await guarded(context);
  const db = backend();
  db.guest = true;
  await db.mount(context);
  await page.goto('/?intro=0');
  await expect(page.locator('.topbar button:visible')).toHaveText(['?Войти', 'Звук: вкл']);
  await page.locator('footer #howButton').click();
  await expect(page.locator('#howModal')).toContainText('КАК ЭТО РАБОТАЕТ');
});

test('test coins: the top-up credits the picked amount at once only when the Worker says so', async ({ page, context }) => {
  const leaks = await guarded(context);
  const db = backend();
  await db.mount(context);
  await page.goto('/?intro=0');
  await page.locator('#profileButton').click();
  await expect(page.locator('#profileBalance')).toHaveText('0');
  await expect(page.locator('#testLoginNote')).toBeHidden();

  db.config = {
    grain_price_nanoton: '8000000', packs: [10, 50, 100], login: { ton: true, telegram: null },
    topup: { ton: { min_nanoton: '500000000', amounts_nanoton: ['1000000000'] }, stars: null }, test_coins: true,
  };
  await page.reload();
  await page.locator('#profileButton').click();
  await page.locator('#topupAmounts button').first().click();
  await page.locator('#topupButton').click();
  await expect(page.locator('#topupStatus')).toHaveText('Готово: +1 TON');
  await expect(page.locator('#activityList li.sys').last()).toHaveText('Баланс пополнен на 1 TON (тест)');
  await expect(page.locator('#tonBalance')).toHaveText('1');
  expect(db.testCoins).toHaveLength(1);
  expect(leaks).toEqual([]);
});
