import { Address, Cell, beginCell } from '@ton/core';
import { USDT_MASTER, jettonTransferCell } from './jetton.js';

// The USDT of a round → TON for the game wallet, through STON.fi (owner, 22.10).
// /admin prepares the message, the owner confirms it in the GAME wallet (TON
// Connect); no key is on the server. Checked 22.10.2026 against
// @ston-fi/sdk 2.7.0 (BaseRouterV2_1.createSwapBody / getSwapJettonToTonTxParams,
// used by v2.2 routers too) and the live api.ston.fi/v1/swap/simulate answer
// (router v2.2, pTON v2.1, gas_budget 0.3 TON, forward_gas 0.24 TON).
//
// The message: from the game wallet to ITS USDT jetton wallet, a TEP-74
// transfer of the USDT to the router, query_id = the payout's swap id (so the
// scan knows it), forward_ton 0.24 TON, forward_payload:
//   swap#6664de2a other_token_wallet:MsgAddress (the router's pTON wallet)
//     refund_address excesses_address (the game wallet) deadline:uint64
//     ^[ min_out:Coins receiver:MsgAddress (the game wallet) fwd_gas:Coins 0
//        custom_payload:(Maybe ^Cell) none refund_fwd_gas:Coins 0
//        refund_payload:(Maybe ^Cell) none ref_fee:uint16 10 ref_address none ]
// The TON comes to the game wallet from the router's pTON wallet as a
// ton_transfer (op 0x01f3835d, not a plain transfer: never taken for a top-up).
export const STONFI_API = 'https://api.ston.fi/v1';
// Pinned (review M2): the only router and pTON wallet a swap may go to — the
// STON.fi v2.2 USDT/TON route checked 22.10.2026. Anything else the API offers
// is refused (env STONFI_ROUTER / STONFI_PTON_WALLET may replace them, e.g.
// when STON.fi moves the pool; check the new ones first).
export const STONFI_ROUTER = 'EQCS4UEa5UaJLzOyyKieqQOQ2P9M-7kXpkO5HnP3Bv250cN3';
export const STONFI_PTON_WALLET = 'EQCSIMGBps_qzRG3uPYhON8bucyCtu0mYdL1-u4gSz77IBa3';
export const TON_ASSET = 'EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM9c';
export const OP_SWAP = 0x6664de2a;
export const SWAP_GAS_NANOTON = 300000000n; // SDK swapJettonToTon.gasAmount
export const SWAP_FORWARD_NANOTON = 240000000n; // SDK swapJettonToTon.forwardGasAmount
export const SWAP_DEADLINE_SECONDS = 15 * 60;
// The swap must give at least 99 % of the fresh quote (slippage 1 %).
export const SLIPPAGE_PERCENT = 1n;
// The quote may differ from the game's TON/USD rate by at most this much.
const RATE_GAP_PERCENT = 5n;

const raw = (value) => {
  try {
    return Address.parse(value).toRawString();
  } catch {
    return null;
  }
};
const digits = (value) => (/^\d{1,30}$/.test(String(value ?? '')) ? BigInt(value) : null);

// A fresh quote for `units` micro-USDT → TON. Returns
// { router, ptonWallet, askUnits, minOut, gas, forwardGas } (addresses raw), or
// throws with a message for the owner. expectedNano: what the game's rate says.
export async function quoteUsdtToTon(units, { expectedNano = null, fetcher = fetch, router: pinnedRouter = STONFI_ROUTER, ptonWallet: pinnedPton = STONFI_PTON_WALLET } = {}) {
  const query = new URLSearchParams({
    offer_address: USDT_MASTER, ask_address: TON_ASSET, units: units.toString(),
    slippage_tolerance: '0.01', dex_v2: 'true',
  });
  const response = await fetcher(`${STONFI_API}/swap/simulate?${query}`, {
    method: 'POST', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10000),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) throw new Error(`STON.fi не дал котировку (HTTP ${response.status}).`);
  const router = data.router ?? {};
  if (Number(router.major_version) !== 2 || String(router.pton_version) !== '2.1') {
    throw new Error(`STON.fi предлагает роутер v${router.major_version}.${router.minor_version} / pTON ${router.pton_version} — это сообщение собрано для v2 и pTON 2.1.`);
  }
  const routerRaw = raw(router.address ?? data.router_address);
  const ptonWallet = raw(router.pton_wallet_address);
  if (!routerRaw || !ptonWallet || raw(data.ask_jetton_wallet) !== ptonWallet) throw new Error('STON.fi: непонятный ответ (адреса).');
  if (routerRaw !== raw(pinnedRouter) || ptonWallet !== raw(pinnedPton)) {
    throw new Error(`STON.fi предлагает другой роутер (${router.address ?? data.router_address}) — обмен не предлагаем. Проверьте его и задайте STONFI_ROUTER / STONFI_PTON_WALLET.`);
  }
  if (raw(data.offer_address) !== raw(USDT_MASTER) || raw(data.ask_address) !== raw(TON_ASSET)) throw new Error('STON.fi: котировка не USDT → TON.');
  if (digits(data.offer_units) !== units) throw new Error('STON.fi: котировка на другую сумму.');
  const askUnits = digits(data.ask_units);
  if (!askUnits || askUnits <= 0n) throw new Error('STON.fi: обмен сейчас невозможен.');
  if (expectedNano && expectedNano > 0n) {
    const gap = askUnits > expectedNano ? askUnits - expectedNano : expectedNano - askUnits;
    if (gap * 100n > expectedNano * RATE_GAP_PERCENT) {
      throw new Error('Котировка STON.fi отличается от курса игры больше чем на 5 % — обмен не предлагаем, попробуйте позже.');
    }
  }
  const gas = digits(data.gas_params?.gas_budget) ?? SWAP_GAS_NANOTON;
  const forwardGas = digits(data.gas_params?.forward_gas) ?? SWAP_FORWARD_NANOTON;
  if (gas > 500000000n || forwardGas >= gas) throw new Error('STON.fi просит странный газ — обмен не предлагаем.');
  return { router: routerRaw, ptonWallet, askUnits, minOut: (askUnits * (100n - SLIPPAGE_PERCENT)) / 100n, gas, forwardGas };
}

// The swap payload (forward_payload of the jetton transfer).
export function swapPayload({ ptonWallet, gameWallet, minOut, deadline }) {
  const game = Address.parse(gameWallet);
  return beginCell()
    .storeUint(OP_SWAP, 32)
    .storeAddress(Address.parse(ptonWallet))
    .storeAddress(game) // refund_address
    .storeAddress(game) // excesses_address
    .storeUint(deadline, 64)
    .storeRef(beginCell()
      .storeCoins(minOut)
      .storeAddress(game) // receiver
      .storeCoins(0n) // fwd_gas
      .storeMaybeRef(null) // custom_payload
      .storeCoins(0n) // refund_fwd_gas
      .storeMaybeRef(null) // refund_payload
      .storeUint(10, 16) // ref_fee (the SDK's default; no referral address)
      .storeAddress(null)
      .endCell())
    .endCell();
}

// The TON Connect message: { address (the game's USDT jetton wallet), amount (gas), payload }.
export function swapMessage({ gameWallet, gameJettonWallet, quote, units, queryId, now = Math.floor(Date.now() / 1000) }) {
  const body = jettonTransferCell({
    amount: units,
    destination: quote.router,
    responseTo: gameWallet,
    queryId: BigInt(queryId),
    forwardTon: quote.forwardGas,
    forwardPayload: swapPayload({ ptonWallet: quote.ptonWallet, gameWallet, minOut: quote.minOut, deadline: now + SWAP_DEADLINE_SECONDS }),
  });
  return {
    address: Address.parseRaw(gameJettonWallet).toString({ bounceable: true, urlSafe: true }),
    amount: quote.gas.toString(),
    payload: body.toBoc().toString('base64'),
  };
}

// For checks: a swap jetton transfer body -> its fields.
export function parseSwapTransfer(bocBase64) {
  const slice = Cell.fromBase64(bocBase64).beginParse();
  const op = slice.loadUint(32);
  const queryId = slice.loadUintBig(64);
  const amount = slice.loadCoins();
  const destination = slice.loadAddress().toRawString();
  const response = slice.loadAddress().toRawString();
  slice.loadMaybeRef();
  const forwardTon = slice.loadCoins();
  const payload = (slice.loadBit() ? slice.loadRef() : slice.asCell()).beginParse();
  const swap = {
    op: payload.loadUint(32), askWallet: payload.loadAddress().toRawString(), refund: payload.loadAddress().toRawString(),
    excesses: payload.loadAddress().toRawString(), deadline: payload.loadUint(64),
  };
  const more = payload.loadRef().beginParse();
  Object.assign(swap, {
    minOut: more.loadCoins(), receiver: more.loadAddress().toRawString(), fwdGas: more.loadCoins(),
    customPayload: more.loadMaybeRef(), refundFwdGas: more.loadCoins(), refundPayload: more.loadMaybeRef(),
    refFee: more.loadUint(16), refAddress: more.loadMaybeAddress(),
  });
  return { op, queryId, amount, destination, response, forwardTon, swap };
}
