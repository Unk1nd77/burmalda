import { Address } from '@ton/core';
import { UUID_RE, gatewayConfigured, json, logDependencyFailure, readBodyText, tonWallet, topupMinimum } from './shared.js';

// Incoming payments (ledger: migrations 009 and 011).
// 'ton' — transfers to the game wallet, matched by the transfer comment (the
// payment id) and picked up by the scheduled wallet scan. Since 011 a transfer
// tops up the player's TON balance (see account.js); grains are bought from it.
// 'trybit' — crypto acquiring (formerly CryptoCloud). New invoices are no longer
// created; the postback stays so an outstanding invoice still settles.
const TRYBIT_API = 'https://api.trybit.com/v2';
const TONCENTER_API = 'https://toncenter.com/api/v2';
const PAID_STATUSES = new Set(['paid', 'overpaid']);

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

async function supabaseRpc(env, name, args) {
  const response = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/${name}`, {
    method: 'POST',
    headers: {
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

// The old direct purchase of grains. Grains are now bought from the TON
// balance (/api/account/buy) after a top-up (/api/account/topup).
export function checkout() {
  return json({ code: 'CHECKOUT_REPLACED', message: 'Песчинки покупаются с баланса профиля.' }, 410);
}

// Scheduled: reads the game wallet's new transactions: settles the payments
// named in incoming comments (or credits a linked sender's wallet), and marks
// withdrawals and refunds sent when their outgoing transfer is on chain (025). The scan remembers how far it read (migration 012):
// it pages back from the newest transaction to that point, at most MAX_PAGES
// pages per run; a stretch it could not finish is kept as a "gap" and read on
// the next runs, so a payment cannot slip out of view. Safe to repeat — every
// transaction is credited at most once.
const PAGE_SIZE = 100;
const MAX_PAGES = 8;
const MAX_GAPS = 50;
const LT_RE = /^\d{1,30}$/;

const ltOf = (transaction) => {
  const lt = transaction?.transaction_id?.lt;
  return LT_RE.test(String(lt ?? '')) ? BigInt(lt) : null;
};

async function fetchTransactions(env, address, from) {
  const query = new URLSearchParams({ address, limit: String(PAGE_SIZE) });
  if (from) {
    query.set('lt', from.lt.toString());
    query.set('hash', from.hash);
  }
  const response = await fetch(`${TONCENTER_API}/getTransactions?${query}`, {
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
  return data.result;
}

function readScanState(raw) {
  const doneLt = LT_RE.test(String(raw?.done_lt ?? '')) ? BigInt(raw.done_lt) : null;
  const gaps = (Array.isArray(raw?.gaps) ? raw.gaps : [])
    .filter((gap) => LT_RE.test(String(gap?.from_lt)) && typeof gap?.from_hash === 'string' && LT_RE.test(String(gap?.until_lt)))
    .map((gap) => ({ from: { lt: BigInt(gap.from_lt), hash: gap.from_hash }, untilLt: BigInt(gap.until_lt) }));
  return { doneLt, gaps };
}

const writeScanState = ({ doneLt, gaps }) => ({
  done_lt: doneLt === null ? null : doneLt.toString(),
  gaps: gaps.map((gap) => ({ from_lt: gap.from.lt.toString(), from_hash: gap.from.hash, until_lt: gap.untilLt.toString() })),
});

// Raw "0:<hex>" for any address form toncenter gives (EQ…, UQ…, raw), or null.
// The database stores and compares wallets only in this form (account_identities).
export function rawAddress(value) {
  if (typeof value !== 'string' || !value) return null;
  try {
    return Address.parse(value).toRawString();
  } catch {
    return null;
  }
}

const textComment = (message) => (message?.msg_data?.['@type'] === 'msg.dataText' && typeof message.message === 'string'
  ? message.message.trim() : '');
const WITHDRAW_COMMENT_RE = /^w:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const REFUND_COMMENT_RE = /^r:(\d{1,18})$/;

// Incoming transfers: every one with a sender and a value, nothing sent back
// out (a bounce would have an outgoing message). The comment names a payment
// when it is a payment id; otherwise the sender's linked wallet decides, and an
// unknown sender is listed in /admin for a refund (migration 025).
export function incomingTransfers(transactions) {
  const transfers = [];
  for (const transaction of transactions) {
    const message = transaction?.in_msg;
    if (!message?.source || transaction.out_msgs?.length) continue;
    if (!/^[1-9]\d{0,30}$/.test(String(message.value)) || typeof transaction.transaction_id?.hash !== 'string') continue;
    const comment = textComment(message);
    transfers.push({
      payment_id: UUID_RE.test(comment) ? comment.toLowerCase() : null,
      tx_hash: transaction.transaction_id.hash,
      value: String(message.value),
      lt: ltOf(transaction)?.toString() ?? null,
      sender: rawAddress(message.source),
      comment: comment ? comment.slice(0, 120) : null,
    });
  }
  return transfers;
}

// Outgoing messages of the game wallet that carry the game's comments:
// 'w:<withdrawal id>' (a withdrawal sent from /admin) or 'r:<transfer id>' (a
// refund of an unidentified transfer). The database marks them done (025).
export function outgoingTransfers(transactions) {
  const outgoing = [];
  for (const transaction of transactions) {
    // Sent by the wallet itself: an external in-message (no source).
    if (transaction?.in_msg?.source || !Array.isArray(transaction?.out_msgs)) continue;
    if (typeof transaction.transaction_id?.hash !== 'string') continue;
    for (const message of transaction.out_msgs) {
      const comment = textComment(message);
      const withdrawal = WITHDRAW_COMMENT_RE.exec(comment);
      const refund = REFUND_COMMENT_RE.exec(comment);
      if (!withdrawal && !refund) continue;
      const destination = rawAddress(message.destination);
      if (!destination || !/^[1-9]\d{0,30}$/.test(String(message.value))) continue;
      outgoing.push({
        kind: withdrawal ? 'w' : 'r',
        ref: withdrawal ? withdrawal[1].toLowerCase() : refund[1],
        tx_hash: transaction.transaction_id.hash,
        lt: ltOf(transaction)?.toString() ?? null,
        destination,
        value: String(message.value),
      });
    }
  }
  return outgoing;
}

// One loud, searchable line per failed scan (audit M9); the cron run itself is
// then marked as failed by the scheduled handler (worker/index.js).
let warnedNoKey = false;
function scanFailed(stage, env) {
  console.error('[sand-jar ton scan] FAILED — nothing was saved, the next run retries from the same position', {
    stage,
    toncenter_api_key: Boolean(env.TONCENTER_API_KEY),
    ...(env.TONCENTER_API_KEY ? {} : {
      hint: 'TONCENTER_API_KEY is not set: without it toncenter allows about 1 request/s per IP, shared with other Workers — set the secret.',
    }),
  });
}

export async function scanTonWallet(env) {
  const address = tonWallet(env);
  if (!address) return { configured: false };
  const sensitive = [env.SAND_WORKER_SECRET, env.TONCENTER_API_KEY];
  if (!env.TONCENTER_API_KEY && !warnedNoKey) {
    warnedNoKey = true;
    console.warn('[sand-jar ton scan] TONCENTER_API_KEY is not set; toncenter may answer 429 under load (optional secret, recommended).');
  }

  let state;
  try {
    state = readScanState(await supabaseRpc(env, 'get_ton_scan_state', {}));
  } catch (error) {
    logDependencyFailure('supabase.get_ton_scan_state', error, sensitive);
    scanFailed('supabase.get_ton_scan_state', env);
    return { configured: true, error: true };
  }

  const collected = new Map(); // hash -> transaction
  let pages = 0;
  // Reads back from `from` (null = newest) until a transaction at or below
  // untilLt (null = just one page). Returns where it stopped if out of pages.
  const walk = async (from, untilLt) => {
    let cursor = from;
    while (pages < MAX_PAGES) {
      pages++;
      const page = await fetchTransactions(env, address, cursor);
      // A page that starts at `cursor` repeats that transaction first.
      const fresh = cursor ? page.filter((tx) => tx?.transaction_id?.hash !== cursor.hash || ltOf(tx) !== cursor.lt) : page;
      for (const transaction of fresh) {
        const lt = ltOf(transaction);
        if (lt === null || typeof transaction.transaction_id?.hash !== 'string') continue;
        if (untilLt !== null && lt <= untilLt) return { reached: true };
        collected.set(transaction.transaction_id.hash, transaction);
      }
      const last = page.at(-1);
      // Fewer than a page: the beginning of the wallet's history.
      if (untilLt === null || page.length < PAGE_SIZE || !last || ltOf(last) === null) return { reached: true };
      cursor = { lt: ltOf(last), hash: last.transaction_id.hash };
    }
    return { reached: false, stoppedAt: cursor };
  };

  let newestLt = state.doneLt;
  const gaps = [];
  try {
    // 1. Everything newer than the last run.
    const top = await walk(null, state.doneLt);
    for (const transaction of collected.values()) {
      const lt = ltOf(transaction);
      if (newestLt === null || lt > newestLt) newestLt = lt;
    }
    if (!top.reached && top.stoppedAt) {
      gaps.push({ from: top.stoppedAt, untilLt: state.doneLt });
      console.error('[sand-jar ton scan] did not reach the saved position in one run; the rest is kept as a gap', {
        from_lt: top.stoppedAt.lt.toString(), until_lt: state.doneLt?.toString() ?? null,
      });
    }
    // 2. Older stretches left over from earlier runs.
    for (const gap of state.gaps) {
      if (pages >= MAX_PAGES) { gaps.push(gap); continue; }
      const result = await walk(gap.from, gap.untilLt);
      if (!result.reached && result.stoppedAt) gaps.push({ from: result.stoppedAt, untilLt: gap.untilLt });
    }
  } catch (error) {
    // Nothing is saved: the next run starts from the same position.
    logDependencyFailure('toncenter.getTransactions', error, sensitive);
    scanFailed('toncenter.getTransactions', env);
    return { configured: true, error: true };
  }

  if (gaps.length > MAX_GAPS) {
    console.error('[sand-jar ton scan] too many unread stretches; the oldest are dropped — check payments by hand', {
      dropped: gaps.slice(MAX_GAPS).map((gap) => ({ from_lt: gap.from.lt.toString(), until_lt: gap.untilLt.toString() })),
    });
    gaps.length = MAX_GAPS;
  }

  const transactions = [...collected.values()];
  const transfers = incomingTransfers(transactions);
  const outgoing = outgoingTransfers(transactions);
  const next = { doneLt: newestLt, gaps };
  const unchanged = JSON.stringify(writeScanState(next)) === JSON.stringify(writeScanState(state));
  if (!transfers.length && !outgoing.length && unchanged) return { configured: true, matched: 0, applied: 0, gaps: gaps.length };

  try {
    // Below the minimum top-up: not credited, listed in /admin for a refund (audit2 L1, 025).
    const min = topupMinimum(env);
    const result = await supabaseRpc(env, 'confirm_ton_transfers', {
      p_transfers: transfers,
      p_outgoing: outgoing,
      p_scan_state: writeScanState(next),
      ...(min ? { p_min_nanoton: min.toString() } : {}),
    });
    if (result?.failed) console.error('[sand-jar ton scan] transfers failed to settle; see sand_private.ton_transfers', { failed: result.failed });
    // An outgoing transfer of the game that settled nothing: e.g. a withdrawal paid twice.
    if (Array.isArray(result?.unsettled) && result.unsettled.length) {
      console.error('[sand-jar ton scan] OUTGOING transfers that settled nothing — check by hand', { unsettled: result.unsettled });
    }
    return {
      configured: true,
      matched: transfers.length,
      applied: result?.applied ?? 0,
      withdrawals_sent: result?.withdrawals_sent ?? 0,
      refunded: result?.refunded ?? 0,
      gaps: gaps.length,
    };
  } catch (error) {
    logDependencyFailure('supabase.confirm_ton_transfers', error, sensitive);
    scanFailed('supabase.confirm_ton_transfers', env);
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
