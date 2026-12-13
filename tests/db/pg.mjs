// A throwaway local Postgres for the migration tests: a fresh cluster in a
// temporary directory, reachable only through a Unix socket (no TCP), removed
// at the end. It never connects to Supabase or any other host.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CANDIDATE_BINS = [
  process.env.PG_BIN,
  '/Applications/Postgres.app/Contents/Versions/latest/bin',
  '/opt/homebrew/opt/postgresql@17/bin',
  '/opt/homebrew/opt/postgresql@16/bin',
  '/usr/local/opt/postgresql@17/bin',
  '/usr/lib/postgresql/17/bin',
  '/usr/lib/postgresql/16/bin',
].filter(Boolean);

export const SECRET = 'local-test-gateway-secret';
// USD per 1 TON that the harness sets before 026 and 027 (a test value).
export const TEST_TON_USD_RATE = 2;

export function findPostgres() {
  return CANDIDATE_BINS.find((dir) => ['initdb', 'pg_ctl', 'psql'].every((tool) => existsSync(join(dir, tool)))) ?? null;
}

const parseError = (stderr) => {
  const code = /ERROR:\s+([0-9A-Z]{5}):/.exec(stderr)?.[1] ?? null;
  const message = /ERROR:\s+(?:[0-9A-Z]{5}:\s+)?(.*)/.exec(stderr)?.[1]?.trim() ?? stderr.trim();
  const hint = /HINT:\s+(.*)/.exec(stderr)?.[1]?.trim() ?? null;
  const detail = /DETAIL:\s+(.*)/.exec(stderr)?.[1]?.trim() ?? null;
  return { code, message, hint, detail };
};

export async function startDatabase() {
  const bin = findPostgres();
  if (!bin) return null;
  const root = mkdtempSync(join(tmpdir(), 'sj-'));
  const data = join(root, 'data');
  const port = String(40000 + Math.floor(Math.random() * 20000));
  execFileSync(join(bin, 'initdb'), ['-D', data, '-U', 'postgres', '--auth=trust', '-E', 'UTF8', '--locale=C', '--no-sync'], { stdio: 'ignore' });
  execFileSync(join(bin, 'pg_ctl'), ['-D', data, '-l', join(root, 'log.txt'), '-w', '-o',
    `-c listen_addresses='' -c unix_socket_directories='${root}' -p ${port} -c fsync=off`, 'start'], { stdio: 'ignore' });

  const args = ['-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=verbose', '-h', root, '-p', port, '-U', 'postgres', '-d', 'postgres'];

  // Runs SQL; resolves { ok, out, error } (error parsed from psql's stderr).
  const run = (sql) => new Promise((resolve) => {
    const child = spawn(join(bin, 'psql'), [...args, '-f', '-']);
    let out = '', err = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('close', (status) => resolve(status === 0
      ? { ok: true, out: out.trim(), error: null }
      : { ok: false, out: out.trim(), error: parseError(err) }));
    child.stdin.end(`\\set VERBOSITY verbose\n${sql}\n`);
  });

  const exec = async (sql) => {
    const result = await run(sql);
    if (!result.ok) throw new Error(`SQL failed: ${result.error.message}\n${sql.slice(0, 400)}`);
    return result.out;
  };

  // Calls `call` (an SQL expression) the way PostgREST would for a request
  // carrying a JWT with sub = user: as role authenticated (anon without a user).
  // `after` runs inside the same transaction, after the call (e.g. pg_sleep).
  const as = async (user, call, { after = '' } = {}) => {
    const claims = user ? JSON.stringify({ sub: user, role: 'authenticated' }) : '{}';
    const result = await run(`BEGIN;
SET LOCAL ROLE ${user ? 'authenticated' : 'anon'};
SELECT set_config('request.jwt.claims', '${claims}', true) IS NULL;
SELECT (${call})::text;
${after}
COMMIT;`);
    if (!result.ok) return { error: result.error };
    const lines = result.out.split('\n');
    const value = lines[1] ?? '';
    try { return { data: JSON.parse(value) }; } catch { return { data: value }; }
  };

  // 026 and 027 refuse to run until the owner has set their rates by hand, in
  // the same SQL editor tab, right before applying (see the head of each
  // migration). The harness does the same with fixed TEST rates (not market
  // data): 1 TON = 2 USD at the switch to USDT (026) and at the switch back to
  // TON (027), so a TON amount goes TON → USDT → TON unchanged (2 × 0.5) and
  // the tests can compare balances across the switches exactly. 027 also asks
  // which pending USDT withdrawals were already paid in TON: none ('[]').
  const beforeMigration = {
    '026': `ALTER TABLE sand_private.settings ADD COLUMN IF NOT EXISTS ton_usd_switch_rate numeric;
UPDATE sand_private.settings SET ton_usd_switch_rate = ${TEST_TON_USD_RATE} WHERE id = 1;`,
    '027': `ALTER TABLE sand_private.settings ADD COLUMN IF NOT EXISTS ton_usd_switchback_rate numeric;
ALTER TABLE sand_private.settings ADD COLUMN IF NOT EXISTS switchback_paid_in_ton jsonb;
UPDATE sand_private.settings SET ton_usd_switchback_rate = ${TEST_TON_USD_RATE}, switchback_paid_in_ton = '[]' WHERE id = 1;`,
  };

  const migrate = async (files) => {
    for (const file of files) {
      const setup = beforeMigration[/(\d{3})_[^/]*\.sql$/.exec(file)?.[1]];
      if (setup) await exec(setup);
      await exec(readFileSync(file, 'utf8'));
    }
  };

  const stop = () => {
    try { execFileSync(join(bin, 'pg_ctl'), ['-D', data, '-m', 'immediate', '-w', 'stop'], { stdio: 'ignore' }); }
    finally { rmSync(root, { recursive: true, force: true }); }
  };

  return { exec, as, run, migrate, stop };
}

export function migrationFiles(upTo = Infinity) {
  const dir = new URL('../../supabase/migrations/', import.meta.url).pathname;
  return readdirSync(dir)
    .filter((name) => /^\d{3}_.*\.sql$/.test(name) && Number(name.slice(0, 3)) <= upTo)
    .sort()
    .map((name) => join(dir, name));
}

export const stubFile = new URL('./supabase-stub.sql', import.meta.url).pathname;
