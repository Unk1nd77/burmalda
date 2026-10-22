import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY } from '../site/supabase-config.js';

for (const directory of ['site', 'worker']) {
  for (const file of readdirSync(directory).filter((name) => /\.(m?js)$/.test(name))) {
    execFileSync(process.execPath, ['--check', `${directory}/${file}`], { stdio: 'inherit' });
  }
}
assert.equal(SUPABASE_URL, 'https://owxsetpqaonywaiwsnrb.supabase.co');
assert.ok(SUPABASE_PUBLISHABLE_KEY.startsWith('sb_publishable_'), 'Only a publishable browser key is allowed.');
if (process.argv.includes('--require-config')) {
  assert.ok(!SUPABASE_PUBLISHABLE_KEY.includes('...'), 'Replace the placeholder in site/supabase-config.js before deployment.');
}
const html = readFileSync('site/index.html', 'utf8');
const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]));
for (const file of ['app.js', 'profile.js', 'shop.js']) {
  const source = readFileSync(`site/${file}`, 'utf8');
  for (const [, id] of source.matchAll(/\$\('([^']+)'\)/g)) assert.ok(ids.has(id), `Missing HTML element #${id} (${file})`);
}
assert.ok(!/onlineCount|tipDemoButton|roundCountdown/.test(html), 'Fabricated demo controls must not return.');

const privacyProjection = readFileSync('supabase/migrations/002_privacy_hardening.sql', 'utf8');
const privacyRestriction = readFileSync('supabase/migrations/004_restrict_grain_columns.sql', 'utf8');
const workerGatewayAdditive = readFileSync('supabase/migrations/005_gateway_secret_rpc_parameter.sql', 'utf8');
const workerGatewayEnforce = readFileSync('supabase/migrations/006_enforce_worker_gateway.sql', 'utf8');
const authoritativeCooldown = readFileSync('supabase/migrations/008_authoritative_throw_cooldown.sql', 'utf8');
assert.match(privacyProjection, /list_public_grains/i);
assert.doesNotMatch(privacyProjection, /REVOKE SELECT ON TABLE public\.grains/i);
assert.match(privacyRestriction, /REVOKE SELECT ON TABLE public\.grains FROM anon, authenticated/i);
assert.match(privacyRestriction, /GRANT SELECT \(id, round_id, number, nickname, created_at\)/i);
assert.match(workerGatewayAdditive, /p_gateway_secret/i);
assert.match(workerGatewayAdditive, /vault\.decrypted_secrets/i);
assert.doesNotMatch(workerGatewayAdditive, /REVOKE EXECUTE ON FUNCTION sand_private\.throw_grain_impl/i);
assert.match(workerGatewayEnforce, /REVOKE EXECUTE ON FUNCTION sand_private\.throw_grain_impl/i);
assert.match(workerGatewayEnforce, /Worker gateway required/i);
assert.match(authoritativeCooldown, /throw_cooldowns/i);
assert.match(authoritativeCooldown, /cooldown_remaining_ms/i);
assert.match(authoritativeCooldown, /next_allowed_at/i);
assert.match(authoritativeCooldown, /remaining_ms/i);
const payments = readFileSync('supabase/migrations/009_payments.sql', 'utf8');
const paidThrows = readFileSync('supabase/migrations/010_wallet_accounts.sql', 'utf8');
assert.match(payments, /REVOKE ALL ON TABLE sand_private\.grain_balances FROM PUBLIC, anon, authenticated/i);
assert.match(paidThrows, /REVOKE ALL ON TABLE sand_private\.player_wallets FROM PUBLIC, anon, authenticated/i);
assert.match(paidThrows, /Wallet required/);
assert.match(payments, /assert_worker_gateway/i);
assert.match(paidThrows, /assert_worker_gateway/i);
assert.match(paidThrows, /PT402/);
const accounts = readFileSync('supabase/migrations/011_accounts_ton_balance.sql', 'utf8');
for (const table of ['accounts', 'account_identities', 'account_sessions', 'ton_ledger', 'grain_balances']) {
  assert.match(accounts, new RegExp(`REVOKE ALL ON TABLE sand_private\\.${table} FROM PUBLIC, anon, authenticated`, 'i'), `011 must close ${table}`);
}
assert.match(accounts, /ton_balance >= 0/);
assert.match(accounts, /ton_ledger_reference_unique UNIQUE \(entry_type, reference\)/);
assert.match(accounts, /FOR UPDATE/);
assert.match(accounts, /assert_worker_gateway/);
const scan = readFileSync('supabase/migrations/012_ton_scan_cursor.sql', 'utf8');
const stars = readFileSync('supabase/migrations/015_telegram_stars.sql', 'utf8');
for (const table of ['ton_transfers', 'ton_scan_state']) {
  assert.match(scan, new RegExp(`REVOKE ALL ON TABLE sand_private\\.${table} FROM PUBLIC, anon, authenticated`, 'i'), `012 must close ${table}`);
}
assert.match(stars, /assert_worker_gateway/);
assert.match(stars, /'stars:' \|\| p_charge_id/);
// Audit H6/M8: the page loads no code from a CDN; libraries come from site/vendor (npm run vendor).
for (const file of ['index.html', ...readdirSync('site').filter((name) => /\.(m?js)$/.test(name))]) {
  assert.doesNotMatch(readFileSync(`site/${file}`, 'utf8'), /cdn\.jsdelivr\.net|esm\.sh|unpkg\.com|importmap/, `site/${file} must not load code from a CDN`);
}
assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/, 'no inline <script> (the CSP forbids it)');
if (process.argv.includes('--require-config')) {
  for (const file of ['three.js', 'supabase.js', 'tonconnect-ui.js']) {
    assert.ok(existsSync(`site/vendor/${file}`), `site/vendor/${file} is missing: run npm run vendor before deploying`);
  }
}
const snapshot = readFileSync('supabase/migrations/016_round_snapshot.sql', 'utf8');
assert.match(snapshot, /FUNCTION public\.get_round_snapshot/);
assert.match(snapshot, /SECURITY DEFINER/);
assert.match(snapshot, /REVOKE ALL ON FUNCTION public\.get_round_snapshot\(bigint, integer\) FROM PUBLIC, anon, authenticated/);
assert.doesNotMatch(snapshot, /'user_id'|'request_id'/, '016 must keep the public grain projection');
assert.match(readFileSync('site/game-store.js', 'utf8'), /rpc\('get_round_snapshot'/);
// Night audit 2: the grain owner and the other new private tables stay closed; the price is the database's.
const profileSafety = readFileSync('supabase/migrations/017_profile_safety.sql', 'utf8');
for (const table of ['grain_owners', 'telegram_login_hashes']) {
  assert.match(profileSafety, new RegExp(`REVOKE ALL ON TABLE sand_private\\.${table} FROM PUBLIC, anon, authenticated`, 'i'), `017 must close ${table}`);
}
assert.doesNotMatch(profileSafety, /ALTER PUBLICATION/i, '017 must not publish grain owners over Realtime');
assert.match(profileSafety, /INSERT INTO sand_private\.grain_owners/);
const moneyRules = readFileSync('supabase/migrations/018_money_rules.sql', 'utf8');
assert.match(moneyRules, /REVOKE ALL ON TABLE sand_private\.settings FROM PUBLIC, anon, authenticated/i);
assert.match(moneyRules, /DROP FUNCTION IF EXISTS public\.buy_grains\(uuid, integer, bigint, text\)/);
assert.doesNotMatch(readFileSync('worker/account.js', 'utf8'), /p_price_nanoton/, 'the Worker must not send a grain price (018)');
// 019: payouts and withdrawals stay private; owner tools only for the Worker (anon + gateway secret), never for players.
const payouts = readFileSync('supabase/migrations/019_payout_and_withdrawals.sql', 'utf8');
for (const table of ['round_payouts', 'withdrawals']) {
  assert.match(payouts, new RegExp(`REVOKE ALL ON TABLE sand_private\\.${table} FROM PUBLIC, anon, authenticated`, 'i'), `019 must close ${table}`);
}
assert.doesNotMatch(payouts, /ALTER PUBLICATION/i, '019 must not publish payouts or withdrawals over Realtime');
assert.doesNotMatch(payouts, /GRANT EXECUTE ON FUNCTION public\.admin_\w+\([^)]*\) TO [^;]*authenticated/i, 'owner tools are not for players');
assert.match(payouts, /PERFORM sand_private\.settle_round/);
assert.ok(!/private[_-]?key|mnemonic/i.test(readFileSync('worker/admin.js', 'utf8') + readFileSync('worker/withdrawals.js', 'utf8')), 'no wallet keys on the server');
// A grain guessed by 017 (backfill_017) is never paid automatically: such a round waits for a person.
assert.match(payouts, /backfill_017/, '019 must send rounds won by a guessed grain owner to review');
// 020: the price the page shows, the star rate and the database price are one number (1 star = 1 grain).
// Since 027 the money is TON again: the database's numbers are sand_private.settings.*_nanoton (027).
const mig027 = readFileSync('supabase/migrations/027_ton_money_again.sql', 'utf8');
const setting027 = (column) => mig027.match(new RegExp(`${column} bigint NOT NULL DEFAULT (\\d+)`))?.[1];
const wranglerText = readFileSync('wrangler.jsonc', 'utf8');
const wranglerVar = (name) => wranglerText.match(new RegExp(`^\\s*"${name}":\\s*"(\\d+)"`, 'm'))?.[1];
assert.equal(mig027.match(/SET grain_price_nanoton = (\d+)/)?.[1], '8000000', '027 must set the grain price 0.008 TON');
assert.equal(wranglerVar('GRAIN_PRICE_NANOTON'), '8000000', 'GRAIN_PRICE_NANOTON must equal the database price (027)');
assert.equal(wranglerVar('STAR_PRICE_NANOTON'), setting027('star_price_nanoton'), 'STAR_PRICE_NANOTON must equal settings.star_price_nanoton (1 star = 1 grain)');
assert.equal(wranglerVar('STAR_PRICE_NANOTON'), wranglerVar('GRAIN_PRICE_NANOTON'), '1 star = 1 grain');
assert.equal(wranglerVar('TOPUP_MIN_NANOTON'), setting027('topup_min_nanoton'), 'TOPUP_MIN_NANOTON must equal settings.topup_min_nanoton (027)');
assert.equal(wranglerVar('WITHDRAW_MIN_NANOTON'), setting027('withdraw_min_nanoton'), 'WITHDRAW_MIN_NANOTON must equal settings.withdraw_min_nanoton (027)');
assert.ok(!/GRAIN_PRICE_MICRO|STAR_PRICE_MICRO/.test(wranglerText), 'no USDT prices in wrangler.jsonc since 027');
assert.ok(!existsSync('site/gasless-test.html') && !existsSync('worker/gasless.js'), 'the gasless test page is removed (027)');
// 022: test coins only through the Worker (gateway secret, player JWT); never anon, never Realtime.
const testCoins021 = readFileSync('supabase/migrations/022_test_coins.sql', 'utf8');
assert.match(testCoins021, /PERFORM sand_private\.assert_worker_gateway\(p_gateway_secret\)/);
assert.doesNotMatch(testCoins021, /GRANT EXECUTE ON FUNCTION public\.grant_test_coins\([^)]*\) TO [^;]*anon/i, 'test coins are not for anon');
assert.doesNotMatch(testCoins021, /ALTER PUBLICATION/i);
assert.match(readFileSync('worker/test-coins.js', 'utf8'), /hostname\.endsWith\('\.workers\.dev'\)/, 'test coins only on *.workers.dev');
// 024: test bots — the Worker's cron only (anon + gateway secret), never a player session, never Realtime of private tables.
const testBots = readFileSync('supabase/migrations/024_test_bots.sql', 'utf8');
assert.match(testBots, /PERFORM sand_private\.assert_worker_gateway\(p_gateway_secret\)/);
assert.match(testBots, /REVOKE ALL ON TABLE sand_private\.test_bots FROM PUBLIC, anon, authenticated/i);
assert.doesNotMatch(testBots, /GRANT EXECUTE ON FUNCTION public\.bot_throw\([^)]*\) TO [^;]*authenticated/i, 'bots are not for players');
assert.doesNotMatch(testBots, /ALTER PUBLICATION/i);
assert.match(readFileSync('supabase/maintenance/wipe_test_money.sql', 'utf8'), /sand_private\.test_bots/, 'the wipe removes the test bots');
console.log('Site/Worker syntax, DOM references and staged security/cooldown migration contract: OK');
