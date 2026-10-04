import { readdirSync, readFileSync } from 'node:fs';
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
const app = readFileSync('site/app.js', 'utf8');
const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]));
for (const [, id] of app.matchAll(/\$\('([^']+)'\)/g)) assert.ok(ids.has(id), `Missing HTML element #${id}`);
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
console.log('Site/Worker syntax, DOM references and staged security/cooldown migration contract: OK');
