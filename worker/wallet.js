import { Buffer } from 'node:buffer';
import { Address, Cell, loadStateInit } from '@ton/core';
import { gatewayConfigured, json, logDependencyFailure, readUserJson } from './shared.js';

// Player account = TON wallet. The browser connects a wallet through TON
// Connect, the wallet signs a ton_proof over a challenge issued here, and a
// verified proof links the wallet to the current Supabase session. Purchased
// grains belong to the wallet, so connecting it elsewhere brings them along.
const MAINNET = '-239';
const CHALLENGE_TTL_SECONDS = 15 * 60;
const PROOF_MAX_AGE_SECONDS = 15 * 60;
// Bit offsets of the owner's public key in the data cell of standard wallets:
// v1/v2/v3r1 (seqno), v3r2/v4 (seqno + subwallet), v5 (flag + seqno + wallet id).
const PUBLIC_KEY_OFFSETS = [32, 64, 65];

const encoder = new TextEncoder();
const hex = (bytes) => Buffer.from(bytes).toString('hex');
const sha256 = async (bytes) => Buffer.from(await crypto.subtle.digest('SHA-256', bytes));

const notConfigured = () => json({ code: 'GATEWAY_NOT_CONFIGURED', message: 'Worker gateway is not configured' }, 503);
const rejected = (reason) => json({ code: 'INVALID_WALLET_PROOF', message: `Wallet proof rejected: ${reason}` }, 403);

// Unverified read of the JWT subject. It only scopes a challenge to a session;
// the database verifies the token itself when the link is written.
function sessionSubject(authorization) {
  try {
    const payload = authorization.replace(/^Bearer\s+/i, '').split('.')[1];
    const { sub } = JSON.parse(Buffer.from(payload, 'base64url').toString());
    return typeof sub === 'string' ? sub : '';
  } catch {
    return '';
  }
}

async function challengeSignature(env, body, subject) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(`wallet-challenge:${env.SAND_WORKER_SECRET}`),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, encoder.encode(`${body}:${subject}`))).slice(0, 32);
}

// Stateless challenge: "<expiry>.<nonce>.<hmac>", bound to the session subject.
async function issueChallenge(env, subject, now = Date.now()) {
  const expiry = (Math.floor(now / 1000) + CHALLENGE_TTL_SECONDS).toString(16);
  const body = `${expiry}.${hex(crypto.getRandomValues(new Uint8Array(8)))}`;
  return `${body}.${await challengeSignature(env, body, subject)}`;
}

async function challengeValid(env, payload, subject, now = Date.now()) {
  const parts = typeof payload === 'string' ? payload.split('.') : [];
  if (parts.length !== 3 || !/^[0-9a-f]+$/.test(parts[0])) return false;
  if (parseInt(parts[0], 16) * 1000 < now) return false;
  return parts[2] === await challengeSignature(env, `${parts[0]}.${parts[1]}`, subject);
}

// Returns the wallet's raw address ("0:<hex>") when the proof holds, otherwise
// throws an Error whose message names the failed check.
export async function verifyTonProof({ address, network, public_key: publicKeyHex, state_init: stateInit, proof }, host, now = Date.now()) {
  if (network !== MAINNET) throw new Error('mainnet wallet required');
  if (typeof address !== 'string' || typeof publicKeyHex !== 'string' || typeof stateInit !== 'string') throw new Error('malformed account');
  if (!/^[0-9a-f]{64}$/i.test(publicKeyHex)) throw new Error('malformed public key');
  if (!proof || typeof proof.payload !== 'string' || typeof proof.signature !== 'string') throw new Error('malformed proof');
  if (proof.domain?.value !== host) throw new Error('issued for another site');
  const timestamp = Number(proof.timestamp);
  if (!Number.isInteger(timestamp) || Math.abs(now / 1000 - timestamp) > PROOF_MAX_AGE_SECONDS) throw new Error('expired');

  const wallet = Address.parseRaw(address);
  const publicKey = Buffer.from(publicKeyHex, 'hex');

  // The state init must hash to the address, and must carry the public key
  // that signed the proof: that ties the key to this exact wallet.
  const stateInitCell = Cell.fromBase64(stateInit);
  if (!stateInitCell.hash().equals(wallet.hash)) throw new Error('state init does not match the address');
  const { data } = loadStateInit(stateInitCell.beginParse());
  const ownsKey = Boolean(data) && PUBLIC_KEY_OFFSETS.some((offset) => {
    const slice = data.beginParse();
    if (slice.remainingBits < offset + 256) return false;
    slice.skip(offset);
    return slice.loadBuffer(32).equals(publicKey);
  });
  if (!ownsKey) throw new Error('public key is not the wallet owner');

  const workchain = Buffer.alloc(4);
  workchain.writeInt32BE(wallet.workChain);
  const domain = Buffer.from(proof.domain.value);
  const domainLength = Buffer.alloc(4);
  domainLength.writeUInt32LE(domain.length);
  const time = Buffer.alloc(8);
  time.writeBigUInt64LE(BigInt(timestamp));
  const message = Buffer.concat([
    Buffer.from('ton-proof-item-v2/'), workchain, wallet.hash, domainLength, domain, time, Buffer.from(proof.payload),
  ]);
  const digest = await sha256(Buffer.concat([Buffer.from([0xff, 0xff]), Buffer.from('ton-connect'), await sha256(message)]));

  const key = await crypto.subtle.importKey('raw', publicKey, { name: 'Ed25519' }, false, ['verify']);
  const signed = await crypto.subtle.verify('Ed25519', key, Buffer.from(proof.signature, 'base64'), digest);
  if (!signed) throw new Error('bad signature');

  return `${wallet.workChain}:${hex(wallet.hash)}`;
}

async function walletRpc(env, name, args, authorization) {
  const response = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/${name}`, {
    method: 'POST',
    headers: {
      authorization,
      apikey: env.SUPABASE_PUBLISHABLE_KEY,
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify({ ...args, p_gateway_secret: env.SAND_WORKER_SECRET }),
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error(`Supabase ${name} failed with HTTP ${response.status}`);
  return response.json();
}

const readWalletRequest = (request, env) => readUserJson(request, env, { scope: 'wallet', retryHint: 'Повторите попытку.' });

export async function walletChallenge(request, env) {
  const input = await readWalletRequest(request, env);
  if (input instanceof Response) return input;
  if (!gatewayConfigured(env)) return notConfigured();
  return json({ payload: await issueChallenge(env, sessionSubject(input.authorization)) });
}

export async function walletLink(request, env) {
  const input = await readWalletRequest(request, env);
  if (input instanceof Response) return input;
  const { authorization, body } = input;
  if (!gatewayConfigured(env)) return notConfigured();

  if (!await challengeValid(env, body?.proof?.payload, sessionSubject(authorization))) {
    return rejected('challenge expired or issued for another session');
  }

  let wallet;
  try {
    wallet = await verifyTonProof(body ?? {}, new URL(request.url).host);
  } catch (error) {
    return rejected(error instanceof Error ? error.message : 'malformed proof');
  }

  try {
    return json(await walletRpc(env, 'link_wallet', { p_wallet: wallet }, authorization));
  } catch (error) {
    logDependencyFailure('supabase.link_wallet', error, [authorization, env.SAND_WORKER_SECRET]);
    return json({ code: 'UPSTREAM_UNAVAILABLE', message: 'Кошелёк не привязан. Повторите попытку.' }, 502);
  }
}

export async function walletUnlink(request, env) {
  const input = await readWalletRequest(request, env);
  if (input instanceof Response) return input;
  if (!gatewayConfigured(env)) return notConfigured();

  try {
    return json(await walletRpc(env, 'unlink_wallet', {}, input.authorization));
  } catch (error) {
    logDependencyFailure('supabase.unlink_wallet', error, [input.authorization, env.SAND_WORKER_SECRET]);
    return json({ code: 'UPSTREAM_UNAVAILABLE', message: 'Кошелёк не отвязан. Повторите попытку.' }, 502);
  }
}

// TON Connect manifest. Served by the Worker so it always names the origin the
// page was opened on (workers.dev now, the custom domain after launch).
export function tonConnectManifest(request) {
  const { origin } = new URL(request.url);
  return json({ url: origin, name: 'Burmalda', iconUrl: `${origin}/icon.png` }, 200, {
    'cache-control': 'public, max-age=300',
    'access-control-allow-origin': '*',
  });
}
