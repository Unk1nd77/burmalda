import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { beginCell, contractAddress, storeStateInit } from '@ton/core';
import worker from '../worker/index.js';

const HOST = 'app.test';
const env = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test',
  SAND_WORKER_SECRET: 'test-worker-secret-that-is-longer-than-32-characters',
  THROW_RATE_LIMITER: { limit: async () => ({ success: true }) },
  ASSETS: { fetch: async () => new Response('asset') },
};

const base64Url = (value) => Buffer.from(value).toString('base64url');
const bearer = (sub) => `Bearer ${base64Url('{}')}.${base64Url(JSON.stringify({ sub }))}.signature`;
const sha256 = (...parts) => createHash('sha256').update(Buffer.concat(parts)).digest();

// A wallet shaped like v4: data = seqno, subwallet, public key.
function makeWallet() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const rawPublicKey = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');
  const stateInit = {
    code: beginCell().storeUint(0xc0de, 16).endCell(),
    data: beginCell().storeUint(0, 32).storeUint(698983191, 32).storeBuffer(rawPublicKey).endCell(),
  };
  const address = contractAddress(0, stateInit);
  return {
    privateKey,
    address,
    account: {
      address: address.toRawString(),
      network: '-239',
      public_key: rawPublicKey.toString('hex'),
      state_init: beginCell().store(storeStateInit(stateInit)).endCell().toBoc().toString('base64'),
    },
  };
}

function signProof(wallet, payload, { domain = HOST, timestamp = Math.floor(Date.now() / 1000), key = wallet.privateKey } = {}) {
  const workchain = Buffer.alloc(4);
  workchain.writeInt32BE(wallet.address.workChain);
  const domainBytes = Buffer.from(domain);
  const domainLength = Buffer.alloc(4);
  domainLength.writeUInt32LE(domainBytes.length);
  const time = Buffer.alloc(8);
  time.writeBigUInt64LE(BigInt(timestamp));
  const message = sha256(Buffer.from('ton-proof-item-v2/'), workchain, wallet.address.hash, domainLength, domainBytes, time, Buffer.from(payload));
  const digest = sha256(Buffer.from([0xff, 0xff]), Buffer.from('ton-connect'), message);
  return {
    timestamp,
    domain: { lengthBytes: domainBytes.length, value: domain },
    payload,
    signature: sign(null, digest, key).toString('base64'),
  };
}

const post = (path, body, sub = 'user-1') => worker.fetch(new Request(`https://${HOST}${path}`, {
  method: 'POST',
  headers: { authorization: bearer(sub), 'content-type': 'application/json' },
  body: JSON.stringify(body),
}), env);

const challenge = async (sub = 'user-1') => (await (await post('/api/wallet/challenge', {}, sub)).json()).payload;

async function withSupabase(handler, run) {
  const originalFetch = globalThis.fetch;
  const originalError = console.error;
  const calls = [];
  console.error = () => {};
  globalThis.fetch = async (url, init) => {
    const call = { url: String(url), headers: init.headers, body: JSON.parse(init.body) };
    calls.push(call);
    return handler(call);
  };
  try { await run(calls); }
  finally { globalThis.fetch = originalFetch; console.error = originalError; }
}

test('a valid wallet proof links the wallet with the player JWT', async () => {
  const profile = { signed_in: true, nickname: 'Игрок-AB12', ton_balance: '0', grain_balance: 7, identities: [{ provider: 'ton', label: null }], created: false, returning: true };
  await withSupabase(() => Response.json(profile), async (calls) => {
    const wallet = makeWallet();
    const payload = await challenge();
    assert.ok(payload.length <= 128, 'ton_proof payload must fit the TON Connect limit');

    const response = await post('/api/wallet/link', { ...wallet.account, proof: signProof(wallet, payload) });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), profile);

    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /\/rpc\/link_wallet$/);
    assert.equal(calls[0].headers.authorization, bearer('user-1'));
    assert.deepEqual(calls[0].body, { p_wallet: wallet.address.toRawString(), p_link: false, p_gateway_secret: env.SAND_WORKER_SECRET });

    // Linking to the current profile is asked for explicitly; a refusal keeps its code.
    const linkPayload = await challenge();
    await withSupabase(() => Response.json({ code: 'PT409', message: 'This sign-in method belongs to another profile', hint: 'IDENTITY_TAKEN' }, { status: 409 }), async (refusals) => {
      const refused = await post('/api/wallet/link', { ...wallet.account, proof: signProof(wallet, linkPayload), link: true });
      assert.equal(refused.status, 409);
      assert.equal((await refused.json()).code, 'IDENTITY_TAKEN');
      assert.equal(refusals[0].body.p_link, true);
    });
  });
});

test('forged or misdirected wallet proofs never reach the database', async () => {
  await withSupabase(() => Response.json({}), async (calls) => {
    const wallet = makeWallet();
    const other = makeWallet();
    const payload = await challenge();
    const good = signProof(wallet, payload);
    const stale = Math.floor(Date.now() / 1000) - 3600;

    const attempts = {
      'signed by another key': { ...wallet.account, proof: signProof(wallet, payload, { key: other.privateKey }) },
      'another wallet address': { ...wallet.account, address: other.account.address, proof: good },
      'another wallet key and state': { ...other.account, address: wallet.account.address, proof: signProof(other, payload) },
      'key that is not the owner': { ...wallet.account, public_key: other.account.public_key, proof: signProof(wallet, payload, { key: other.privateKey }) },
      'proof for another site': { ...wallet.account, proof: signProof(wallet, payload, { domain: 'evil.test' }) },
      'stale proof': { ...wallet.account, proof: signProof(wallet, payload, { timestamp: stale }) },
      'testnet wallet': { ...wallet.account, network: '-3', proof: good },
      'self-made challenge': { ...wallet.account, proof: signProof(wallet, 'ffffffff.0011223344556677.00000000000000000000000000000000') },
      'tampered payload': { ...wallet.account, proof: { ...good, payload: `${payload}x` } },
      'missing proof': { ...wallet.account },
    };
    for (const [name, body] of Object.entries(attempts)) {
      const response = await post('/api/wallet/link', body);
      assert.equal(response.status, 403, name);
      assert.equal((await response.json()).code, 'INVALID_WALLET_PROOF', name);
    }

    // A challenge issued to one session cannot be used by another.
    const response = await post('/api/wallet/link', { ...wallet.account, proof: good }, 'user-2');
    assert.equal(response.status, 403);

    assert.equal(calls.length, 0);
  });
});

test('wallet endpoints require a session and a configured gateway; unlink is gone', async () => {
  await withSupabase(() => Response.json({ wallet: null }), async (calls) => {
    let response = await worker.fetch(new Request(`https://${HOST}/api/wallet/challenge`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    }), env);
    assert.equal(response.status, 401);

    response = await worker.fetch(new Request(`https://${HOST}/api/wallet/challenge`, {
      method: 'POST', headers: { authorization: bearer('user-1'), 'content-type': 'application/json' }, body: '{}',
    }), { ...env, SAND_WORKER_SECRET: 'short' });
    assert.equal(response.status, 503);
    assert.equal(calls.length, 0);

    // Leaving a profile is /api/account/logout now; a wallet is never unlinked from its profile.
    response = await post('/api/wallet/unlink', {});
    assert.equal(response.status, 404);
    assert.equal(calls.length, 0);
  });
});

test('TON Connect manifest names the origin it is served from', async () => {
  const response = await worker.fetch(new Request(`https://${HOST}/tonconnect-manifest.json`), env);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { url: `https://${HOST}`, name: 'Burmalda', iconUrl: `https://${HOST}/icon.png` });
});
