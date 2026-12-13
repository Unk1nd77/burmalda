// Night audit 2 (15.10) in the browser, against the mocked backend. The audit's
// FINDING tests (L3, M5 + M3) now check the fixes; H2 and L2 cover the new
// profile controls. The whole suite runs behind the network guard of
// playwright.config.js; the last test checks that guard itself.
import { test, expect } from '@playwright/test';
import { backend } from './backend.mjs';

const PROD = /burmalda\.fans|workers\.dev|toncenter|tonapi\.io|api\.telegram\.org|accounts\.google\.com|fonts\.googleapis\.com|fonts\.gstatic\.com/;

// Any request to the owner's hosts is aborted and remembered (there must be none).
// The page's own Google Fonts link is aborted quietly: the page asks, the guard refuses.
async function guarded(context) {
  const leaks = [];
  await context.route(PROD, (route) => {
    if (!/fonts\.(googleapis|gstatic)\.com/.test(route.request().url())) leaks.push(route.request().url());
    return route.abort();
  });
  return leaks;
}
const slowSignup = (context, ms = 4000) => context.route('**/auth/v1/signup', async (route) => {
  await new Promise((resolve) => setTimeout(resolve, ms));
  return route.fallback();
});

test('L3: «Войти» answers at once while the game loads — «Загружаем профиль…», then the sign-in buttons', async ({ page, context }) => {
  await guarded(context);
  const db = backend();
  db.guest = true;
  await db.mount(context);
  await slowSignup(context); // a phone on 3G: the session takes 4 s
  await page.goto('/?intro=0');
  await page.locator('#profileButton').click();
  await expect(page.locator('#profileModal')).toHaveJSProperty('open', true);
  await expect(page.locator('#profileLoading')).toHaveText('Загружаем профиль…');
  await expect(page.locator('#profileLoading')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Через Telegram' })).toBeVisible({ timeout: 15000 });
  await expect(page.locator('#profileLoading')).toBeHidden({ timeout: 15000 });
  await page.getByRole('button', { name: 'Через Telegram' }).click();
  await expect(page.locator('#activityList li.sys').last()).toHaveText('Вход через Telegram пока не настроен.');
});

test('L3: a signed-in player who opens the profile while it loads gets the whole account view — the top-up amounts too', async ({ page, context }) => {
  await guarded(context);
  const db = backend();
  await db.mount(context);
  await slowSignup(context, 1500);
  await page.goto('/?intro=0');
  await page.locator('#profileButton').click();
  await expect(page.locator('#profileLoading')).toHaveText('Загружаем профиль…');
  // The dialog was already open when the profile arrived: it is still a fresh account view.
  await expect(page.locator('#profileAccount')).toBeVisible({ timeout: 15000 });
  await expect(page.locator('#topupAmounts button')).toHaveCount(3);
  await expect(page.locator('#topupButton')).toHaveText('ВВЕДИТЕ СУММУ');
  await page.locator('#topupAmounts button').first().click();
  await expect(page.locator('#topupButton')).toBeEnabled();
});

test('L3: «Купить» pressed while loading opens the shop once the profile is known; closing the dialog cancels it', async ({ page, context }) => {
  await guarded(context);
  const db = backend();
  db.ton = 500000000;
  await db.mount(context);
  await slowSignup(context);
  await page.goto('/?intro=0');
  await page.locator('#buyButton').click();
  await expect(page.locator('#profileLoading')).toBeVisible();
  await expect(page.locator('#shopModal')).toHaveJSProperty('open', true, { timeout: 15000 });
  await expect(page.locator('#profileModal')).toHaveJSProperty('open', false);

  await page.evaluate(() => localStorage.clear()); // a new session: the slow sign-up again
  await page.reload();
  await page.locator('#profileButton').click();
  await expect(page.locator('#profileLoading')).toBeVisible();
  await page.locator('#closeProfile').click();
  await page.waitForTimeout(2500);
  await expect(page.locator('#profileModal')).toHaveJSProperty('open', false);
});

const NICKS = {
  normal: 'Вася Пупкин',
  // Written before the rules (the database refuses them now): the feed reads «Игрок».
  ligature: 'ﷺ'.repeat(20),
  cuneiform: '\u{1242B}'.repeat(20),
  filler: 'ㅤㅤ',
  fakeMine: 'Ваша песчинка',
  rtl: 'Вася‮укпуп',
  lsep: 'Вася Пупкин',
  // Allowed, but wide: cut with «…», never longer than its row.
  wide: 'Ш'.repeat(20),
  wideLatin: 'W'.repeat(20),
};

test('M5 + M3: names never break the feed — no overflow, same row height, no mirroring, no fake «Ваша песчинка»', async ({ page, context }) => {
  const leaks = await guarded(context);
  const db = backend();
  db.nickname = 'Ш'.repeat(20);
  await db.mount(context);
  for (const nickname of Object.values(NICKS)) db.add('someone-else').nickname = nickname;
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto('/?intro=0');
  await expect(page.locator('#activityList li')).toHaveCount(Object.keys(NICKS).length);
  await expect(page.locator('#profileNick')).toHaveText(db.nickname);
  const rows = await page.locator('#activityList li').evaluateAll((items) => items.map((li) => {
    const strong = li.querySelector('b');
    const box = li.getBoundingClientRect();
    const name = strong.getBoundingClientRect();
    return {
      text: strong.textContent, small: li.querySelector('span').getBoundingClientRect().right <= box.right + 1,
      rowHeight: Math.round(box.height), nameWidth: Math.round(name.width),
      overflowsRow: name.right > box.right + 1, bidi: getComputedStyle(strong).unicodeBidi,
    };
  }));
  const nick = await page.locator('#profileNick').evaluate((el) => ({
    bidi: getComputedStyle(el).unicodeBidi, overflow: getComputedStyle(el).textOverflow,
    inside: el.getBoundingClientRect().right <= el.closest('button').getBoundingClientRect().right + 1,
  }));
  // Nothing of the feed or of the header's name reaches past the screen. (The page as a whole may
  // still scroll here: without the web fonts, which the guard blocks, the throw button's fallback
  // font is wider than 375 px — not a nickname matter.)
  const pastScreen = await page.evaluate(() => [...document.querySelectorAll('#activityList *, #profileButton, #profileButton *')]
    .filter((el) => el.getBoundingClientRect().right > window.innerWidth + 1).map((el) => el.textContent));
  await page.locator('#activityList').screenshot({ path: test.info().outputPath('feed.png') });
  test.info().annotations.push({ type: 'rows', description: JSON.stringify(rows) });
  expect(leaks).toEqual([]);

  // A stream chat: the newest at the bottom, so the rows come in the order of NICKS.
  const shown = rows.map((row) => row.text);
  expect(shown).toEqual(['Вася Пупкин', 'Игрок', 'Игрок', 'Игрок', 'Игрок', 'Игрок', 'Игрок', NICKS.wide, NICKS.wideLatin]);
  const normal = rows.find((row) => row.text === NICKS.normal);
  for (const row of rows) {
    expect(row.overflowsRow, `${row.text} runs out of its row`).toBe(false);
    expect(row.small, `«закинул №» of ${row.text} is pushed out`).toBe(true);
    expect(Math.abs(row.rowHeight - normal.rowHeight), `${row.text}: row ${row.rowHeight}px vs ${normal.rowHeight}px`).toBeLessThanOrEqual(2);
    expect(row.nameWidth, `${row.text} is invisible`).toBeGreaterThan(3);
    expect(row.bidi).toBe('isolate');
  }
  expect(nick).toEqual({ bidi: 'isolate', overflow: 'ellipsis', inside: true });
  expect(pastScreen).toEqual([]);
});

test('H2: «Отвязать» next to the methods (asks once more, never on this device\'s own); «Выйти на всех устройствах»', async ({ page, context }) => {
  await guarded(context);
  const db = backend();
  db.identities = [{ provider: 'telegram', label: '@vasya' }, { provider: 'ton', label: null }];
  db.via = 'ton';
  await db.mount(context);
  await page.goto('/?intro=0');
  await page.locator('#profileButton').click();
  await expect(page.locator('#loginLinks')).toContainText('Telegramпривязан · @vasya');
  // The method this device signed in with has no «Отвязать»; Google is not linked yet.
  await expect(page.locator('#loginLinks button[data-unlink]')).toHaveCount(1);
  await expect(page.locator('#loginLinks button[data-link="google"]')).toHaveText('Привязать');

  const unlink = page.locator('#loginLinks button[data-unlink="telegram"]');
  await unlink.click();
  await expect(unlink).toHaveText('Точно отвязать?');
  expect(db.unlinks).toEqual([]);
  await unlink.click();
  await expect(page.locator('#linksStatus')).toHaveText('Telegram отвязан.');
  expect(db.unlinks).toEqual(['telegram']);
  await expect(page.locator('#loginLinks button[data-unlink]')).toHaveCount(0); // the last method stays
  await expect(page.locator('#loginLinks button[data-link="telegram"]')).toHaveText('Привязать');

  await page.getByRole('button', { name: 'Выйти на всех устройствах' }).click();
  await expect(page.locator('#linksStatus')).toHaveText('Готово: другие устройства вышли из профиля (2). Это устройство осталось в профиле.');
  expect(db.logoutOthers).toBe(1);
  await expect(page.locator('#profileNick')).toHaveText('Игрок-ТЕСТ'); // this device stays in

  // A refusal from the server is shown as it is.
  db.identities = [{ provider: 'telegram', label: '@vasya' }, { provider: 'ton', label: null }];
  db.unlinkRefusal = { code: 'OLDER_SIGN_IN_METHOD', message: 'Этот способ привязан раньше того, которым вы вошли.', status: 403 };
  db.via = 'google';
  await page.reload();
  await page.locator('#profileButton').click();
  await page.locator('#loginLinks button[data-unlink="ton"]').click();
  await page.locator('#loginLinks button[data-unlink="ton"]').click();
  await expect(page.locator('#linksStatus')).toHaveText('Этот способ привязан раньше того, которым вы вошли.');
});

test('H2: linking a new method long after signing in asks to sign in again, before any wallet or Telegram window', async ({ page, context }) => {
  await guarded(context);
  const db = backend();
  db.linkWindowMs = 0;
  db.config = {
    grain_price_nanoton: '8000000', packs: [10, 50, 100],
    topup: { ton: { min_nanoton: '500000000', amounts_nanoton: ['500000000'] }, stars: null },
    login: { ton: true, telegram: { bot_id: 123456789 } },
  };
  await db.mount(context);
  await page.goto('/?intro=0');
  await page.locator('#profileButton').click();
  await page.locator('#loginLinks button[data-link="telegram"]').click();
  await expect(page.locator('#linksStatus')).toContainText('войдите заново');
  await expect(page.locator('#activityList li.sys').last()).toHaveText('Сначала войдите заново.');
  expect(db.telegramLogins).toEqual([]);
  expect(await page.evaluate(() => window.__telegramOptions ?? null)).toBe(null);
});

test('L2: only a page coming back from Google asks the server to finish a Google sign-in; a refused link says why', async ({ page, context }) => {
  await guarded(context);
  const db = backend();
  await db.mount(context);
  await page.goto('/?intro=0');
  await expect(page.locator('#profileNick')).toHaveText('Игрок-ТЕСТ');
  expect(db.profileBodies).toEqual([{}]);

  // Back from "Привязать Google" twenty minutes after signing in.
  db.linkError = 'REAUTH_REQUIRED';
  await page.evaluate(() => sessionStorage.setItem('sand-jar:oauth', 'link'));
  await page.reload();
  await expect(page.locator('#linksStatus')).toContainText('войдите заново');
  expect(db.profileBodies.at(-1)).toEqual({ google: true });
  await expect(page.locator('#activityList li.sys').last()).toHaveText('Google не привязался.');
  // The flag is used once: the next load is an ordinary one.
  await page.reload();
  await expect(page.locator('#profileNick')).toHaveText('Игрок-ТЕСТ');
  expect(db.profileBodies.at(-1)).toEqual({});
});

test('HOLDS: the test browser cannot reach the owner\'s hosts at all (guard self-check, no route mocks here)', async ({ page }) => {
  // Only meaningful (and only safe) with the guard of playwright.config.js in place.
  const args = test.info().project.use.launchOptions?.args ?? [];
  expect(args.some((arg) => arg.startsWith('--host-resolver-rules=MAP * ~NOTFOUND'))).toBe(true);
  const reached = [];
  for (const target of ['https://burmalda.fans/', 'https://owxsetpqaonywaiwsnrb.supabase.co/auth/v1/settings', 'https://toncenter.com/api/v2/', 'https://api.telegram.org/', 'https://fonts.googleapis.com/']) {
    try { await page.goto(target, { timeout: 5000 }); reached.push(target); } catch { /* blocked: good */ }
  }
  expect(reached).toEqual([]);
});
