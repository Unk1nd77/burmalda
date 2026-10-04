import { beginCell } from '@ton/core';
import { UUID_RE, gatewayConfigured, json, logDependencyFailure, readBodyText, readUserJson } from './shared.js';

// Purchases of grains. Two providers share one ledger (migration 009):
// 'ton' — direct transfers to one wallet, matched by the transfer comment and
// picked up by the scheduled wallet scan; 'trybit' — crypto acquiring (formerly
// CryptoCloud), confirmed by its postback. PAYMENT_PROVIDER selects which one
// /api/checkout uses; 'ton' is the default.
const TRYBIT_API = 'https://api.trybit.com/v2';
const TONCENTER_API = 'https://toncenter.com/api/v2';
const MAX_GRAINS = 1000;
const PAID_STATUSES = new Set(['paid', 'overpaid']);

// Returns { address, price } (price in nanotons per grain) or null.
function tonConfig(env) {
  if (!gatewayConfigured(env)) return null;
  if (typeof env.TON_WALLET_ADDRESS !== 'string' || !/^[A-Za-z0-9_-]{48}$/.test(env.TON_WALLET_ADDRESS)) return null;
  if (!/^[1-9]\d{0,17}$/.test(String(env.GRAIN_PRICE_NANOTON ?? ''))) return null;
  return { address: env.TON_WALLET_ADDRESS, price: BigInt(env.GRAIN_PRICE_NANOTON) };
}

const formatTon = (nano) => {
  const text = nano.toString().padStart(10, '0');
  return `${text.slice(0, -9)}.${text.slice(-9)}`.replace(/\.?0+$/, '');
};

const trybitConfigured = (env) => gatewayConfigured(env)
  && [env.TRYBIT_API_KEY, env.TRYBIT_SHOP_ID, env.TRYBIT_SECRET_KEY].every((value) => typeof value === 'string' && value)
  && Number(env.GRAIN_PRICE_USD) > 0;

const notConfigured = () => json({ code: 'PAYMENTS_NOT_CONFIGURED', message: 'Payments are not configured' }, 503);

// Invoice creation returns "INV-XXXXXXXX", postbacks send "XXXXXXXX".
const normalizeInvoiceId = (value) => (typeof value === 'string' ? value.replace(/^INV-/i, '') : '');

const base64UrlBytes = (value) => Uint8Array.from(
  atob(value.replace(/-/g, '+').replace(/_/g, '/')),
  (char) => char.charCodeAt(0),
);

async function verifyPostbackToken(token, secret) {
  const parts = typeof token === 'string' ? token.split('.') : [];
  if (parts.length !== 3) return false;
  try {
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    if (JSON.parse(decoder.decode(base64UrlBytes(parts[0]))).alg !== 'HS256') return false;
    const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    const valid = await crypto.subtle.verify('HMAC', key, base64UrlBytes(parts[2]), encoder.encode(`${parts[0]}.${parts[1]}`));
    if (!valid) return false;
    const { exp } = JSON.parse(decoder.decode(base64UrlBytes(parts[1])));
    return exp === undefined || (typeof exp === 'number' && exp * 1000 > Date.now());
  } catch {
    return false;
  }
}

async function trybit(env, path, body) {
  const response = await fetch(`${TRYBIT_API}${path}`, {
    method: 'POST',
    headers: {
      authorization: `Token ${env.TRYBIT_API_KEY}`,
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  });
  const data = await response.json();
  if (!response.ok || data?.status !== 'success') throw new Error(`Trybit ${path} failed with HTTP ${response.status}`);
  return data.result;
}

async function supabaseRpc(env, name, args, authorization) {
  const response = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/${name}`, {
    method: 'POST',
    headers: {
      ...(authorization ? { authorization } : {}),
      apikey: env.SUPABASE_PUBLISHABLE_KEY,
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify({ ...args, p_gateway_secret: env.SAND_WORKER_SECRET }),
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) {
    const error = new Error(`Supabase ${name} failed with HTTP ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return response.json();
}

// create_payment refuses a session without a linked wallet (SQLSTATE 28000,
// which PostgREST answers with 401/403).
const walletRequired = (error) => (error?.status === 401 || error?.status === 403
  ? json({ code: 'WALLET_REQUIRED', message: 'Connect a wallet before buying grains' }, 403)
  : null);

const upstreamUnavailable = () => json({ code: 'UPSTREAM_UNAVAILABLE', message: 'Платёж не создан. Повторите попытку.' }, 502);

export async function checkout(request, env) {
  const input = await readUserJson(request, env, { scope: 'checkout', retryHint: 'Повторите попытку.' });
  if (input instanceof Response) return input;
  const { authorization, body } = input;

  const grains = body?.grains;
  if (!Number.isInteger(grains) || grains < 1 || grains > MAX_GRAINS) {
    return json({ code: 'INVALID_GRAINS', message: `grains must be an integer from 1 to ${MAX_GRAINS}` }, 400);
  }

  return env.PAYMENT_PROVIDER === 'trybit'
    ? checkoutTrybit(env, authorization, grains)
    : checkoutTon(env, authorization, grains);
}

async function checkoutTon(env, authorization, grains) {
  const config = tonConfig(env);
  if (!config) return notConfigured();

  const paymentId = crypto.randomUUID();
  const amount = config.price * BigInt(grains);

  try {
    await supabaseRpc(env, 'create_payment', {
      p_payment_id: paymentId,
      p_provider: 'ton',
      p_provider_ref: null,
      p_currency: 'TON',
      p_amount: amount.toString(),
      p_grains: grains,
    }, authorization);
  } catch (error) {
    logDependencyFailure('supabase.create_payment', error, [authorization, env.SAND_WORKER_SECRET]);
    return walletRequired(error) ?? upstreamUnavailable();
  }

  // The comment is what ties the transfer to this payment. `payload` is the
  // same comment as a message body for TON Connect, so the player never types it.
  return json({
    payment_id: paymentId,
    provider: 'ton',
    grains,
    address: config.address,
    amount_nanoton: amount.toString(),
    amount_ton: formatTon(amount),
    comment: paymentId,
    payload: beginCell().storeUint(0, 32).storeStringTail(paymentId).endCell().toBoc().toString('base64'),
    pay_url: `ton://transfer/${config.address}?amount=${amount}&text=${paymentId}`,
  }, 201);
}

async function checkoutTrybit(env, authorization, grains) {
  if (!trybitConfigured(env)) return notConfigured();

  const sensitive = [authorization, env.SAND_WORKER_SECRET, env.TRYBIT_API_KEY];
  const paymentId = crypto.randomUUID();
  const amount = Math.round(grains * Number(env.GRAIN_PRICE_USD) * 100) / 100;

  let invoice;
  try {
    invoice = await trybit(env, '/invoice/create', {
      shop_id: env.TRYBIT_SHOP_ID,
      amount,
      currency: 'USD',
      order_id: paymentId,
    });
  } catch (error) {
    logDependencyFailure('trybit.invoice.create', error, sensitive);
    return upstreamUnavailable();
  }

  const invoiceId = normalizeInvoiceId(invoice?.uuid);
  if (!invoiceId || typeof invoice?.link !== 'string') {
    logDependencyFailure('trybit.invoice.create', new Error('Invoice response has no uuid or link'), sensitive);
    return upstreamUnavailable();
  }

  try {
    await supabaseRpc(env, 'create_payment', {
      p_payment_id: paymentId,
      p_provider: 'trybit',
      p_provider_ref: invoiceId,
      p_currency: 'USD',
      p_amount: amount,
      p_grains: grains,
    }, authorization);
  } catch (error) {
    logDependencyFailure('supabase.create_payment', error, sensitive);
    return walletRequired(error) ?? upstreamUnavailable();
  }

  return json({ payment_id: paymentId, provider: 'trybit', grains, amount_usd: amount, pay_url: invoice.link }, 201);
}

// Scheduled: reads recent incoming transfers of the wallet and settles the
// payments named in their comments. Safe to repeat — confirmation is idempotent.
export async function scanTonWallet(env) {
  const config = tonConfig(env);
  if (!config) return { configured: false };

  const sensitive = [env.SAND_WORKER_SECRET, env.TONCENTER_API_KEY];
  let transactions;
  try {
    const response = await fetch(`${TONCENTER_API}/getTransactions?address=${config.address}&limit=100`, {
      headers: {
        accept: 'application/json',
        ...(env.TONCENTER_API_KEY ? { 'x-api-key': env.TONCENTER_API_KEY } : {}),
      },
      signal: AbortSignal.timeout(8000),
    });
    const data = await response.json();
    if (!response.ok || data?.ok !== true || !Array.isArray(data.result)) {
      throw new Error(`toncenter getTransactions failed with HTTP ${response.status}`);
    }
    transactions = data.result;
  } catch (error) {
    logDependencyFailure('toncenter.getTransactions', error, sensitive);
    return { configured: true, error: true };
  }

  // Incoming transfers only: a sender, nothing sent back out (a bounce would
  // have an outgoing message), a plain-text comment holding a payment ID.
  const transfers = [];
  for (const transaction of transactions) {
    const message = transaction?.in_msg;
    const comment = typeof message?.message === 'string' ? message.message.trim() : '';
    if (!message?.source || transaction.out_msgs?.length) continue;
    if (message.msg_data?.['@type'] !== 'msg.dataText' || !UUID_RE.test(comment)) continue;
    if (!/^[1-9]\d*$/.test(String(message.value)) || typeof transaction.transaction_id?.hash !== 'string') continue;
    transfers.push({ payment_id: comment.toLowerCase(), tx_hash: transaction.transaction_id.hash, value: String(message.value) });
  }
  if (!transfers.length) return { configured: true, matched: 0, applied: 0 };

  try {
    const result = await supabaseRpc(env, 'confirm_ton_transfers', { p_transfers: transfers });
    return { configured: true, matched: transfers.length, applied: result?.applied ?? 0 };
  } catch (error) {
    logDependencyFailure('supabase.confirm_ton_transfers', error, sensitive);
    return { configured: true, matched: transfers.length, error: true };
  }
}

export async function paymentPostback(request, env) {
  if (request.method !== 'POST') {
    return json({ code: 'METHOD_NOT_ALLOWED', message: 'POST required' }, 405);
  }
  if (!trybitConfigured(env)) return notConfigured();

  let fields;
  try {
    const text = await readBodyText(request, 16384) ?? '';
    fields = /^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') || '')
      ? JSON.parse(text)
      : Object.fromEntries(new URLSearchParams(text));
  } catch {
    return json({ code: 'INVALID_BODY', message: 'Invalid postback body' }, 400);
  }

  if (!await verifyPostbackToken(fields?.token, env.TRYBIT_SECRET_KEY)) {
    return json({ code: 'INVALID_SIGNATURE', message: 'Postback signature rejected' }, 403);
  }

  const invoiceId = normalizeInvoiceId(String(fields.invoice_id ?? ''));
  if (!/^[A-Za-z0-9]{4,32}$/.test(invoiceId)) {
    return json({ code: 'INVALID_INVOICE_ID', message: 'Valid invoice_id required' }, 400);
  }

  // The postback token is not bound to the body, so the invoice state is read
  // back from Trybit instead of being trusted from the request.
  const sensitive = [env.SAND_WORKER_SECRET, env.TRYBIT_API_KEY, env.TRYBIT_SECRET_KEY];
  let invoice;
  try {
    const result = await trybit(env, '/invoice/merchant/info', { uuids: [`INV-${invoiceId}`] });
    invoice = Array.isArray(result) ? result.find((item) => normalizeInvoiceId(item?.uuid) === invoiceId) : null;
  } catch (error) {
    logDependencyFailure('trybit.invoice.info', error, sensitive);
    return json({ code: 'UPSTREAM_UNAVAILABLE', message: 'Invoice state unavailable' }, 502);
  }

  if (!invoice) return json({ code: 'UNKNOWN_INVOICE', message: 'Invoice not found' }, 404);
  if (!PAID_STATUSES.has(invoice.status)) {
    return json({ message: 'Postback received', applied: false, invoice_status: String(invoice.status) });
  }

  let confirmation;
  try {
    confirmation = await supabaseRpc(env, 'confirm_payment', {
      p_invoice_id: invoiceId,
      p_received: Number.isFinite(Number(invoice.received_usd)) ? Number(invoice.received_usd) : null,
      p_test_mode: invoice.test_mode === true,
    });
  } catch (error) {
    logDependencyFailure('supabase.confirm_payment', error, sensitive);
    return json({ code: 'UPSTREAM_UNAVAILABLE', message: 'Payment not recorded' }, 502);
  }

  if (!confirmation?.found) return json({ code: 'UNKNOWN_INVOICE', message: 'Invoice not found' }, 404);
  return json({ message: 'Postback received', applied: confirmation.replayed !== true });
}
