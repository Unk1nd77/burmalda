import { Address, Cell, beginCell } from '@ton/core';

// USDT on the TON network (migrations 026, 027): the jetton's master contract,
// its messages, and the jetton wallets of the game and of players. Players may
// top up in USDT (credited as TON); the game swaps it to TON (worker/stonfi.js).
// USDT has 6 decimals: amounts are micro-USDT (1 USDT = 1 000 000).
export const USDT_MASTER = 'EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs';
export const USDT_MASTER_RAW = '0:b113a994b5024a16719f69139328eb759596c38a25f59028b146fecdc3621dfe';
export const OP_TRANSFER = 0x0f8a7ea5;
export const OP_TRANSFER_NOTIFICATION = 0x7362d09c;

// A top-up from the player's wallet (TON Connect): TON attached for the jetton
// wallets' gas (what is left comes back to the player as "excesses"), and the
// TON forwarded to the game wallet with the notification (≥ 1 nanoTON, or the
// game wallet is never told).
export const TRANSFER_GAS_NANOTON = 50000000n; // 0.05 TON
export const FORWARD_NANOTON = 1n;

const TONCENTER_V2 = 'https://toncenter.com/api/v2';
const TONCENTER_V3 = 'https://toncenter.com/api/v3';
const RAW_RE = /^-?\d+:[0-9a-fA-F]{64}$/;

export const rawOf = (value) => {
  if (typeof value !== 'string' || !value) return null;
  try {
    return Address.parse(RAW_RE.test(value) ? value.toLowerCase() : value).toRawString();
  } catch {
    return null;
  }
};

const toncenterHeaders = (env) => ({
  accept: 'application/json',
  ...(env.TONCENTER_API_KEY ? { 'x-api-key': env.TONCENTER_API_KEY } : {}),
});

// A forward payload (a slice, the Either already read) -> its text comment, or ''.
function commentOf(slice) {
  try {
    if (!slice || slice.remainingBits < 32) return '';
    if (slice.loadUint(32) !== 0) return '';
    return slice.loadStringTail().trim();
  } catch {
    return '';
  }
}

// Either Cell ^Cell: bit 0 = the payload follows in this cell, bit 1 = in a reference.
function eitherPayload(slice) {
  if (slice.remainingBits < 1) return null;
  return slice.loadBit() ? (slice.remainingRefs ? slice.loadRef().beginParse() : null) : slice;
}

// The body of a transfer_notification (TEP-74):
//   transfer_notification#7362d09c query_id:uint64 amount:Coins sender:MsgAddress forward_payload:(Either Cell ^Cell)
// -> { queryId (bigint), amount (bigint), sender (raw), comment } or null.
export function parseTransferNotification(bodyBase64) {
  try {
    const slice = Cell.fromBase64(bodyBase64).beginParse();
    if (slice.loadUint(32) !== OP_TRANSFER_NOTIFICATION) return null;
    const queryId = slice.loadUintBig(64);
    const amount = slice.loadCoins();
    const sender = slice.loadMaybeAddress();
    const comment = commentOf(eitherPayload(slice));
    return { queryId, amount, sender: sender ? sender.toRawString() : null, comment };
  } catch {
    return null;
  }
}

// The body of a jetton transfer (what a wallet sends to its own jetton wallet):
//   transfer#0f8a7ea5 query_id:uint64 amount:Coins destination:MsgAddress response_destination:MsgAddress
//     custom_payload:(Maybe ^Cell) forward_ton_amount:Coins forward_payload:(Either Cell ^Cell)
export function parseJettonTransfer(bodyBase64) {
  try {
    const slice = Cell.fromBase64(bodyBase64).beginParse();
    if (slice.loadUint(32) !== OP_TRANSFER) return null;
    const queryId = slice.loadUintBig(64);
    const amount = slice.loadCoins();
    const destination = slice.loadAddress();
    const response = slice.loadMaybeAddress();
    slice.loadMaybeRef();
    const forwardTon = slice.loadCoins();
    const comment = commentOf(eitherPayload(slice));
    return {
      queryId, amount, destination: destination.toRawString(), response: response ? response.toRawString() : null, forwardTon, comment,
    };
  } catch {
    return null;
  }
}

// A message body (BOC) that is a plain transfer's: empty, or a text comment (op 0).
// No body at all counts as empty.
export function plainBody(bodyBase64) {
  if (bodyBase64 === undefined || bodyBase64 === null || bodyBase64 === '') return true;
  try {
    const slice = Cell.fromBase64(bodyBase64).beginParse();
    if (slice.remainingBits === 0 && slice.remainingRefs === 0) return true;
    return slice.remainingBits >= 32 && slice.loadUint(32) === 0;
  } catch {
    return false;
  }
}

// A forward payload cell on its own (toncenter v3 gives it as a BOC) -> its text comment.
export function payloadComment(bocBase64) {
  if (typeof bocBase64 !== 'string' || !bocBase64) return '';
  try {
    return commentOf(Cell.fromBase64(bocBase64).beginParse());
  } catch {
    return '';
  }
}

// The first 32 bits (the op) of a forward payload cell (toncenter v3 gives it as a BOC), or null.
export function payloadOp(bocBase64) {
  if (typeof bocBase64 !== 'string' || !bocBase64) return null;
  try {
    const slice = Cell.fromBase64(bocBase64).beginParse();
    return slice.remainingBits >= 32 ? slice.loadUint(32) : null;
  } catch {
    return null;
  }
}

// A plain TON transfer's body: a text comment (op 0), as a BOC for TON Connect.
export const commentBody = (comment) => beginCell().storeUint(0, 32).storeStringTail(comment).endCell().toBoc().toString('base64');

// The game wallet's TON balance (nanoTON), from toncenter. Throws when it does not answer.
export async function tonBalanceOf(env, address) {
  const query = new URLSearchParams({ address });
  const response = await fetch(`${TONCENTER_V2}/getAddressBalance?${query}`, { headers: toncenterHeaders(env), signal: AbortSignal.timeout(8000) });
  const data = await response.json().catch(() => null);
  if (!response.ok || data?.ok !== true || !/^\d{1,30}$/.test(String(data.result))) {
    throw new Error(`toncenter getAddressBalance failed with HTTP ${response.status}`);
  }
  return BigInt(data.result);
}

// The jetton transfer the player's wallet sends to its own USDT jetton wallet:
// `amount` micro-USDT to the game wallet, the excess TON back to the player,
// the comment (the payment id) in the forward payload, which the game wallet
// receives with the notification. Returned as a BOC for TON Connect.
// Also the game's own USDT refunds (/admin): the same message from the game wallet.
export function jettonTransferBody({ amount, destination, responseTo, comment, queryId = 0n }) {
  const payload = beginCell().storeUint(0, 32).storeStringTail(comment).endCell();
  return jettonTransferCell({ amount, destination, responseTo, queryId, forwardTon: FORWARD_NANOTON, forwardPayload: payload })
    .toBoc()
    .toString('base64');
}

// TEP-74 transfer with any forward payload (a cell, kept in a reference).
export function jettonTransferCell({ amount, destination, responseTo, queryId = 0n, forwardTon, forwardPayload }) {
  return beginCell()
    .storeUint(OP_TRANSFER, 32)
    .storeUint(queryId, 64)
    .storeCoins(amount)
    .storeAddress(Address.parse(destination))
    .storeAddress(Address.parse(responseTo))
    .storeBit(false) // no custom payload
    .storeCoins(forwardTon)
    .storeBit(true) // the forward payload in a reference
    .storeRef(forwardPayload)
    .endCell();
}

// The USDT jetton wallet of `owner`, asked of the USDT master itself
// (get_wallet_address): the only answer a fake jetton cannot give. Raw form.
export async function usdtWalletOf(env, owner) {
  const ownerAddress = Address.parse(RAW_RE.test(owner) ? owner.toLowerCase() : owner);
  const response = await fetch(`${TONCENTER_V2}/runGetMethod`, {
    method: 'POST',
    headers: { ...toncenterHeaders(env), 'content-type': 'application/json' },
    body: JSON.stringify({
      address: USDT_MASTER,
      method: 'get_wallet_address',
      stack: [['tvm.Slice', beginCell().storeAddress(ownerAddress).endCell().toBoc().toString('base64')]],
    }),
    signal: AbortSignal.timeout(8000),
  });
  const data = await response.json().catch(() => null);
  const item = data?.result?.stack?.[0];
  const bytes = item?.[1]?.bytes;
  if (!response.ok || data?.ok !== true || data.result.exit_code !== 0 || typeof bytes !== 'string') {
    throw new Error(`toncenter runGetMethod get_wallet_address failed with HTTP ${response.status}`);
  }
  return Cell.fromBase64(bytes).beginParse().loadAddress().toRawString();
}

// The USDT jetton wallet of a player's wallet and its balance (micro-USDT), from
// toncenter's index: { address (raw), balance } — balance 0 (address possibly
// null) when the wallet has no USDT. Throws when toncenter does not answer.
export async function usdtHolding(env, owner) {
  const query = new URLSearchParams({ owner_address: owner, jetton_address: USDT_MASTER, limit: '1' });
  const response = await fetch(`${TONCENTER_V3}/jetton/wallets?${query}`, { headers: toncenterHeaders(env), signal: AbortSignal.timeout(8000) });
  const data = await response.json().catch(() => null);
  if (!response.ok || !Array.isArray(data?.jetton_wallets)) throw new Error(`toncenter v3 jetton/wallets failed with HTTP ${response.status}`);
  const wallet = data.jetton_wallets[0];
  if (!wallet) return { address: null, balance: 0n };
  if (rawOf(wallet.jetton) !== USDT_MASTER_RAW || rawOf(wallet.owner) !== rawOf(owner)) throw new Error('toncenter v3 jetton/wallets: unexpected wallet');
  return { address: rawOf(wallet.address), balance: /^\d{1,30}$/.test(String(wallet.balance)) ? BigInt(wallet.balance) : 0n };
}

// The game wallet's latest OUTGOING USDT transfers, as the game's own jetton
// wallet executed them (toncenter v3 indexes them from that wallet's
// transactions, so a transfer that failed there is marked aborted and one not
// yet executed is not listed yet: it shows up on a later scan).
export async function outgoingUsdtTransfers(env, gameWallet, limit = 50) {
  const query = new URLSearchParams({
    owner_address: gameWallet, direction: 'out', jetton_master: USDT_MASTER, limit: String(limit), sort: 'desc',
  });
  const response = await fetch(`${TONCENTER_V3}/jetton/transfers?${query}`, {
    headers: toncenterHeaders(env),
    signal: AbortSignal.timeout(8000),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !Array.isArray(data?.jetton_transfers)) {
    throw new Error(`toncenter v3 jetton/transfers failed with HTTP ${response.status}`);
  }
  return data.jetton_transfers;
}
