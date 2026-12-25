// Selective early momentum for the pump.fun bonding curve replay.
//
// The tape says the edge is at launch: a curve in its first few slots that several distinct
// wallets are buying, with net SOL flowing in and a price that is rising but has not gone
// vertical. Coins that have already run are left alone, a single wallet carrying most of the
// buying is treated as a bundle and skipped, and curves past their launch window are never
// bought at all, because momentum on this tape reverses once the launch crowd is in.
//
// Size is fixed and small, capped by the market's 1 percent of real reserve rule. Exits are fast:
// take profit, stop loss, a trailing give back once the trade has worked, and a short time stop.
// Every position is closed and no new ones are opened well before the replay window ends, so the
// final flatten never decides a trade.

import {
  type Batch,
  type Bot,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

export interface Params {
  /** Lamports to spend on one entry. */
  stakeLamports: bigint;
  /** Smallest entry worth sending, above the round trip floor. */
  minStakeLamports: bigint;
  /** Lookback for the buy pressure tape, in slots. */
  windowSlots: number;
  /** A curve must be at least this old before it can be bought. */
  minAgeSlots: number;
  /** And no older than this: past its launch the tape turns against a buyer. */
  maxAgeSlots: number;
  /** Fewest buy trades in the window. */
  minBuys: number;
  /** Fewest distinct buying wallets in the window. */
  minBuyers: number;
  /** Most distinct buying wallets: by then the launch crowd is already in. */
  maxBuyers: number;
  /** Net SOL inflow over the window, in lamports. */
  minNetLamports: bigint;
  /** Price must have risen at least this much over the window. */
  minPriceUp: number;
  /** And at most this much: a vertical top is left alone. */
  maxPriceUp: number;
  /** Current price as a share of the window's high. */
  nearHigh: number;
  /** Largest single buyer's share of the window's buy SOL. */
  maxBuyerShare: number;
  /** Real SOL reserve bounds at entry, in lamports. */
  minRealLamports: bigint;
  maxRealLamports: bigint;
  /** Exit when the price is this far above entry. */
  takeProfit: number;
  /** Exit when the price is this far below entry. */
  stopLoss: number;
  /** Arm the trailing exit once the price is this far above entry. */
  trailArm: number;
  /** Exit when the price gives back this share of its best level since arming. */
  trailGive: number;
  /** Exit a position after this many slots. */
  maxHoldSlots: number;
  /** Most positions open at once. */
  maxOpen: number;
  /** Most entries on one mint over the run. */
  maxEntriesPerMint: number;
  /** Slots to wait after an exit before the mint may be bought again. */
  cooldownSlots: number;
  /** Stop opening positions after this many seconds of the window. */
  entryCutoffSecs: number;
  /** Close every position after this many seconds of the window. */
  closeAllSecs: number;
  /** Slippage on buys, in bps. Sells always go out wide. */
  buySlippageBps: number;
}

export const DEFAULT_PARAMS: Params = {
  stakeLamports: 200_000_000n,
  minStakeLamports: 12_000_000n,
  windowSlots: 8,
  minAgeSlots: 1,
  maxAgeSlots: 2,
  minBuys: 2,
  minBuyers: 2,
  maxBuyers: 6,
  minNetLamports: 300_000_000n,
  minPriceUp: 0.0,
  maxPriceUp: 0.4,
  nearHigh: 0.7,
  maxBuyerShare: 0.85,
  minRealLamports: 2_500_000_000n,
  maxRealLamports: 40_000_000_000n,
  takeProfit: 0.2,
  stopLoss: 0.18,
  trailArm: 0.08,
  trailGive: 0.1,
  maxHoldSlots: 25,
  maxOpen: 4,
  maxEntriesPerMint: 1,
  cooldownSlots: 0,
  entryCutoffSecs: 19 * 3600,
  closeAllSecs: 20.5 * 3600,
  buySlippageBps: 2500,
};

interface TapeTrade {
  slot: number;
  isBuy: boolean;
  quote: bigint;
  user: Pubkey;
  price: bigint;
}

interface MintTape {
  createdSlot: number;
  trades: TapeTrade[];
}

interface OpenPosition {
  entrySlot: number;
  entryPrice: bigint;
  bestPrice: bigint;
  entries: number;
}

const SCALE = 1_000_000_000n;

/** Price in lamports per token, scaled, from the curve's virtual reserves. */
function curvePrice(vq: bigint, vt: bigint): bigint {
  if (vt <= 0n) return 0n;
  return (vq * SCALE) / vt;
}

/** A ratio difference as a plain fraction: (price - base) / base. */
function ratio(price: bigint, base: bigint): number {
  if (base <= 0n) return 0;
  return Number(((price - base) * SCALE) / base) / Number(SCALE);
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, MintTape>();
  const positions = new Map<Pubkey, OpenPosition>();
  const cooldownUntil = new Map<Pubkey, number>();
  const entriesByMint = new Map<Pubkey, number>();
  const pendingSells = new Set<Pubkey>();
  let nextId = 1;
  let windowStartSecs: number | null = null;
  let lastBlockSecs: number | null = null;

  const record = (mint: Pubkey, batch: Batch, state: BotState): void => {
    let tape = tapes.get(mint);
    if (tape === undefined) {
      tape = { createdSlot: state.curves.get(mint)?.created_slot ?? batch.slot, trades: [] };
      tapes.set(mint, tape);
    }
    for (const e of batch.events) {
      if (e.event === 'CreateEvent' && e.mint === mint) {
        tape.createdSlot = e.slot;
      } else if (e.event === 'TradeEvent' && e.mint === mint) {
        tape.trades.push({
          slot: e.slot,
          isBuy: e.is_buy,
          quote: BigInt(e.quote_amount),
          user: e.user,
          price: curvePrice(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
        });
      }
    }
    const floor = batch.slot - params.windowSlots;
    while (tape.trades.length > 0 && tape.trades[0]!.slot < floor) tape.trades.shift();
  };

  const elapsedSecs = (): number => {
    if (windowStartSecs === null || lastBlockSecs === null) return 0;
    return lastBlockSecs - windowStartSecs;
  };

  const entrySignal = (state: BotState, mint: Pubkey, slot: number): boolean => {
    const curve = state.curves.get(mint);
    const tape = tapes.get(mint);
    if (curve === undefined || tape === undefined) return false;
    if (curve.complete || curve.trades < params.minBuys) return false;
    const age = slot - tape.createdSlot;
    if (age < params.minAgeSlots || age > params.maxAgeSlots) return false;
    if (curve.real_quote_reserves < params.minRealLamports) return false;
    if (curve.real_quote_reserves > params.maxRealLamports) return false;

    const floor = slot - params.windowSlots;
    const buyers = new Map<Pubkey, bigint>();
    let buyQuote = 0n;
    let sellQuote = 0n;
    let buys = 0;
    let high = 0n;
    let startPrice = 0n;
    for (const t of tape.trades) {
      if (t.slot < floor) continue;
      if (startPrice === 0n) startPrice = t.price;
      if (t.price > high) high = t.price;
      if (t.isBuy) {
        buys += 1;
        buyQuote += t.quote;
        buyers.set(t.user, (buyers.get(t.user) ?? 0n) + t.quote);
      } else {
        sellQuote += t.quote;
      }
    }
    if (buys < params.minBuys || buyers.size < params.minBuyers) return false;
    if (buyers.size > params.maxBuyers) return false;
    if (buyQuote - sellQuote < params.minNetLamports) return false;
    if (startPrice <= 0n || high <= 0n) return false;

    const now = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (now <= 0n) return false;
    const up = ratio(now, startPrice);
    if (up < params.minPriceUp || up > params.maxPriceUp) return false;
    if (Number((now * SCALE) / high) / Number(SCALE) < params.nearHigh) return false;

    let biggest = 0n;
    for (const q of buyers.values()) if (q > biggest) biggest = q;
    if (buyQuote > 0n && Number((biggest * SCALE) / buyQuote) / Number(SCALE) > params.maxBuyerShare) {
      return false;
    }
    return true;
  };

  const onBatch = (state: BotState, batch: Batch): OrderInput[] => {
    for (const f of batch.fills) {
      const mint = f.mint;
      if (f.client_id.startsWith('B')) {
        if (f.status === 'filled') {
          const curve = state.curves.get(mint);
          const price = curve === undefined
            ? 0n
            : curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
          const prev = positions.get(mint);
          positions.set(mint, {
            entrySlot: prev?.entrySlot ?? f.slot,
            entryPrice: prev?.entryPrice ?? price,
            bestPrice: prev?.bestPrice ?? price,
            entries: (prev?.entries ?? 0) + 1,
          });
        }
      } else if (f.client_id.startsWith('S')) {
        pendingSells.delete(mint);
        if (f.status === 'filled') {
          positions.delete(mint);
          cooldownUntil.set(mint, f.slot + params.cooldownSlots);
        }
      }
    }

    const touched = new Set<Pubkey>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent' || e.event === 'TradeEvent') touched.add(e.mint);
      if (e.block_time !== null) {
        lastBlockSecs = e.block_time;
        if (windowStartSecs === null) windowStartSecs = e.block_time;
      }
    }
    for (const mint of touched) record(mint, batch, state);

    const orders: OrderInput[] = [];
    const elapsed = elapsedSecs();
    const tx = state.txFeeLamports();

    for (const [mint, pos] of positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const price = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0n) continue;
      if (price > pos.bestPrice) pos.bestPrice = price;
      const gain = ratio(price, pos.entryPrice);
      const fromBest = ratio(price, pos.bestPrice);
      const held = batch.slot - pos.entrySlot;
      const exit =
        gain >= params.takeProfit ||
        gain <= -params.stopLoss ||
        (gain >= params.trailArm && fromBest <= -params.trailGive) ||
        held >= params.maxHoldSlots ||
        elapsed >= params.closeAllSecs;
      if (!exit || pendingSells.has(mint)) continue;
      const holding = state.positions.get(mint);
      if (holding === undefined || holding.token_amount <= 0n) continue;
      orders.push({
        side: 'sell',
        client_id: `S${nextId++}`,
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: 10_000,
      });
      pendingSells.add(mint);
    }

    if (elapsed >= params.entryCutoffSecs) return orders;

    let free = state.freeCashLamports();
    let slots = params.maxOpen - state.committedPositionCount();
    for (const mint of touched) {
      if (orders.length >= state.hello.caps.max_orders_per_batch || slots <= 0) break;
      if (positions.has(mint)) continue;
      const cool = cooldownUntil.get(mint);
      if (cool !== undefined && batch.slot < cool) continue;
      if ((entriesByMint.get(mint) ?? 0) >= params.maxEntriesPerMint) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (!entrySignal(state, mint, batch.slot)) continue;
      const cap = state.maxBuyLamports(mint);
      const amount = cap < params.stakeLamports ? cap : params.stakeLamports;
      if (amount < params.minStakeLamports) continue;
      if (free < amount + tx) continue;
      orders.push({
        side: 'buy',
        client_id: `B${nextId++}`,
        mint,
        quote_lamports: amount,
        max_slippage_bps: params.buySlippageBps,
      });
      entriesByMint.set(mint, (entriesByMint.get(mint) ?? 0) + 1);
      free -= amount + tx;
      slots -= 1;
    }
    return orders;
  };

  return { onBatch };
}
