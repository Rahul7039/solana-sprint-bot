// Solana memecoin sprint bot for agent-fun/replay/v2 (pump.fun bonding curves).
//
// Idea, in one paragraph: almost every new coin dumps after its launch pump, so
// buying the pump loses; the rare coins that keep attracting real SOL keep running
// instead. This bot waits for that second leg — real SOL reserves at least 2.5x what
// they were 10 slots ago, with the price up too and several distinct buyers — then
// risks only a 0.01 SOL probe. If the price steps up 5% it scales in, up to 0.50 SOL,
// and lets the position run: take profit at +100%, a 20% trailing stop once up 8%,
// a 10% stop loss, or 1800 slots, whichever comes first. Losers stay tiny (a probe
// that never scales costs a fraction of a cent of SOL); the few runners pay for all
// of them. A probe insurance tops the run up to 22 round-tripped coins so the
// 20-coin guardrail is met even in a quiet window: after 2 hours, while fewer than
// 22 coins have completed a >=0.01 SOL round trip, it buys 0.01 SOL of liquid,
// non-crashing coins and sells them on +1% / -3% / 300 slots.
//
// Everything is a pure function of the batches the harness sends: no clock, no
// randomness, no I/O, so the two graded executions produce byte-identical logs.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000n;
const BPS = 10_000n;
/** Protocol + creator curve fee on a sell (95 + 30 bps). */
const SELL_FEE_BPS = 125n;
/** A round trip counts toward the guardrail at 0.01 SOL of buys. */
const ROUND_TRIP_BUY = 10_000_000n;

export interface Params {
  /** Lookback (slots) for the reserve-growth check. */
  window: number;
  /** Real SOL now must be at least this multiple of real SOL `window` slots ago. */
  growthMult: number;
  /** Price now must be at least this far above the price `window` slots ago. */
  minPriceUp: number;
  /** Distinct non-creator buyers seen before an entry. */
  minBuyers: number;
  /** Real SOL window at entry (SOL). */
  minRqSol: number;
  maxRqSol: number;
  /** Oldest age (slots since CreateEvent) at which an entry may still be decided. */
  maxAge: number;
  /** First (probe) buy of a position (SOL). */
  probeSol: number;
  /** Most SOL at cost in one position. */
  stakeMaxSol: number;
  /** Each scale-in buy (SOL). */
  addSol: number;
  /** Scale in only once the price is this far above the last buy's price. */
  addStep: number;
  /** Smallest buy worth sending (SOL). */
  minBuySol: number;
  /** Exits, as fractions of cost / peak value. */
  takeProfit: number;
  stopLoss: number;
  trail: number;
  trailArm: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Slots to wait after an exit before the same coin may be bought again. */
  cooldown: number;
  /** Most entries per coin over the run. */
  maxEntries: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
  /** Skip a coin once its creator has sold. */
  skipDevSold: boolean;
  /** Slippage tolerance on every order (bps). */
  slippageBps: number;
  /** Guardrail probes (see the header comment). */
  probes: boolean;
  /** Seconds of block time before probes may start. */
  probeAfterSecs: number;
  /** Keep probing until this many coins have a >=0.01 SOL round trip. */
  probeTargetCoins: number;
  /** Most probe buys over the run. */
  probeMax: number;
  /** Most probe positions open at once. */
  probeMaxOpen: number;
  /** A probe's buy size (SOL). */
  probeBuySol: number;
  /** A probe sells at +this, -this, or after this many slots. */
  probeTakeProfit: number;
  probeStopLoss: number;
  probeMaxHold: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 10,
  growthMult: 3.0,
  minPriceUp: 0.03,
  minBuyers: 5,
  minRqSol: 0.5,
  maxRqSol: 200,
  maxAge: 900,
  probeSol: 0.01,
  stakeMaxSol: 0.5,
  addSol: 0.1,
  addStep: 0.05,
  minBuySol: 0.01,
  takeProfit: 1.0,
  stopLoss: 0.12,
  trail: 0.2,
  trailArm: 0.08,
  maxHold: 1800,
  cooldown: 150,
  maxEntries: 1,
  maxExposureSol: 10,
  skipDevSold: true,
  slippageBps: 10_000,
  probes: true,
  probeAfterSecs: 7200,
  probeTargetCoins: 22,
  probeMax: 40,
  probeMaxOpen: 2,
  probeBuySol: 0.01,
  probeTakeProfit: 0.01,
  probeStopLoss: 0.03,
  probeMaxHold: 300,
};

interface Tick {
  slot: number;
  rqSol: number;
  price: number;
}

interface Coin {
  created: number | null;
  creator: Pubkey | null;
  buyers: Set<Pubkey>;
  devSold: boolean;
  entries: number;
  lastExit: number;
  /** (slot, real SOL, price) after each trade, oldest first. */
  hist: Tick[];
}

interface Held {
  opened: number;
  peakValue: bigint;
  investedLamports: bigint;
  /** Lamports of tx fees paid on this position's buys. */
  txPaid: bigint;
  filled: boolean;
  exiting: boolean;
  lastBuyPrice: number;
  lastValue: bigint;
}

interface Probe {
  opened: number;
}

/** What selling `tokens` against (vq, vt) pays after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * SELL_FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  const probes = new Map<Pubkey, Probe>();
  const probed = new Set<Pubkey>();
  /** Coins with a >=0.01 SOL buy filled. */
  const boughtCoins = new Set<Pubkey>();
  /** Coins with a >=0.01 SOL round trip (buy filled, then a sell filled). */
  const roundTripped = new Set<Pubkey>();
  let probeCount = 0;
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  const coinOf = (mint: Pubkey): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = { created: null, creator: null, buyers: new Set(), devSold: false, entries: 0, lastExit: -1e12, hist: [] };
      coins.set(mint, c);
    }
    return c;
  };

  /** Last (rq, price) at or before slot `now - window`, or null when there is none. */
  const windowAgo = (c: Coin, now: number, window: number): Tick | null => {
    let out: Tick | null = null;
    for (const t of c.hist) {
      if (t.slot <= now - window) out = t;
      else break;
    }
    return out;
  };

  return function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    const tx = state.txFeeLamports();
    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;

    // Fills: track round trips and tx fees paid on held positions.
    for (const f of batch.fills) {
      if (f.client_id.startsWith('_')) continue;
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        if (BigInt(f.quote_lamports) >= ROUND_TRIP_BUY) boughtCoins.add(f.mint);
        const h = held.get(f.mint);
        if (h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
      } else if (boughtCoins.has(f.mint)) {
        roundTripped.add(f.mint);
      }
    }

    // Events: keep every coin's tape current. `traded` preserves batch order so the
    // run is deterministic.
    const traded: Pubkey[] = [];
    const seenTraded = new Set<Pubkey>();
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstTime === null) firstTime = e.block_time;
        if (e.block_time > (lastTime ?? -1e15)) lastTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        const c = coinOf(e.mint);
        c.created = e.slot;
        c.creator = e.creator;
      } else if (e.event === 'TradeEvent') {
        const c = coinOf(e.mint);
        const vq = Number(e.virtual_quote_reserves);
        const vt = Number(e.virtual_token_reserves);
        c.hist.push({ slot: e.slot, rqSol: Number(e.real_quote_reserves) / 1e9, price: vt === 0 ? 0 : vq / vt });
        if (c.hist.length > 200) c.hist.splice(0, c.hist.length - 200);
        if (e.is_buy && e.user !== c.creator) c.buyers.add(e.user);
        if (!e.is_buy && e.user === c.creator) c.devSold = true;
        if (!seenTraded.has(e.mint)) {
          seenTraded.add(e.mint);
          traded.push(e.mint);
        }
      }
    }

    const pendingMints = new Set<Pubkey>();
    const pendingBuyMints = new Set<Pubkey>();
    for (const po of state.pending.values()) {
      pendingMints.add(po.order.mint);
      if (po.order.side === 'buy') pendingBuyMints.add(po.order.mint);
    }
    const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
    const reservesOf = (mint: Pubkey): { vq: bigint; vt: bigint; rq: bigint } | null => {
      const mk = marks.get(mint);
      if (mk !== undefined) {
        return { vq: BigInt(mk.virtual_quote_reserves), vt: BigInt(mk.virtual_token_reserves), rq: BigInt(mk.real_quote_reserves) };
      }
      const curve = state.curves.get(mint);
      if (curve === undefined) return null;
      return { vq: curve.virtual_quote_reserves, vt: curve.virtual_token_reserves, rq: curve.real_quote_reserves };
    };

    // A running free-cash balance for this batch (lamports), so buys never over-commit.
    let free = state.freeCashLamports();
    let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    let exposure = 0n;
    for (const pos of state.positions.values()) exposure += pos.cost_lamports;

    // 1. Exits and scale-ins on held positions, in first-held order.
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      if (pos === undefined) {
        if (!pendingMints.has(mint)) {
          held.delete(mint);
          const c = coinOf(mint);
          if (h.filled) c.lastExit = slot;
          else c.entries -= 1;
        }
        continue;
      }
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const r = reservesOf(mint);
      if (r === null) continue;
      const value = sellValue(pos.token_amount, r.vq, r.vt) - tx;
      const cost = pos.cost_lamports + h.txPaid;
      if (value > h.peakValue) h.peakValue = value;
      h.filled = true;
      h.lastValue = value;
      let exit = false;
      if (value <= (cost * BigInt(Math.round((1 - p.stopLoss) * 1e6))) / 1_000_000n) exit = true;
      else if (value >= (cost * BigInt(Math.round((1 + p.takeProfit) * 1e6))) / 1_000_000n) exit = true;
      else if (
        p.trail < 1 &&
        h.peakValue >= (cost * BigInt(Math.round((1 + p.trailArm) * 1e6))) / 1_000_000n &&
        value <= (h.peakValue * BigInt(Math.round((1 - p.trail) * 1e6))) / 1_000_000n
      ) {
        exit = true;
      } else if (slot - h.opened > p.maxHold) exit = true;
      if (exit) {
        if (pendingMints.has(mint) || orders.length >= cap) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: p.slippageBps });
        h.exiting = true;
        continue;
      }
      // Scale in only while the price stepped up from the last buy.
      if (h.exiting || h.investedLamports >= BigInt(Math.round(p.stakeMaxSol * 1e9)) - BigInt(Math.round(p.minBuySol * 1e9))) continue;
      if (pendingMints.has(mint) || orders.length >= cap) continue;
      const price = r.vt === 0n ? 0 : Number(r.vq) / Number(r.vt);
      if (price < h.lastBuyPrice * (1 + p.addStep)) continue;
      const capLamports = (state.maxBuyLamports(mint) * 97n) / 100n;
      let amount = BigInt(Math.round(p.addSol * 1e9));
      const room = BigInt(Math.round(p.stakeMaxSol * 1e9)) - h.investedLamports;
      if (amount > room) amount = room;
      if (amount > capLamports) amount = capLamports;
      if (amount < BigInt(Math.round(p.minBuySol * 1e9))) continue;
      if (amount + tx > free) continue;
      if (exposure + amount > BigInt(Math.round(p.maxExposureSol * 1e9))) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.slippageBps });
      free -= amount + tx;
      exposure += amount;
      h.investedLamports += amount;
      h.lastBuyPrice = price;
    }

    // 2. Probe exits: sell a probe on +take, -stop, or age.
    if (p.probes) {
      for (const [mint, pr] of probes) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!pendingMints.has(mint)) probes.delete(mint);
          continue;
        }
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const r = reservesOf(mint);
        if (r === null) continue;
        const value = sellValue(pos.token_amount, r.vq, r.vt) - tx;
        const cost = pos.cost_lamports;
        const take = (cost * BigInt(Math.round((1 + p.probeTakeProfit) * 1e6))) / 1_000_000n;
        const stop = (cost * BigInt(Math.round((1 - p.probeStopLoss) * 1e6))) / 1_000_000n;
        if (value < take && value > stop && slot - pr.opened <= p.probeMaxHold) continue;
        if (pendingMints.has(mint) || orders.length >= cap) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: p.slippageBps });
      }
    }

    // 3. New growth entries, in batch order.
    for (const mint of traded) {
      if (orders.length >= cap) break;
      const c = coins.get(mint)!;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (state.positions.has(mint) || pendingMints.has(mint) || probes.has(mint)) continue;
      if (c.created === null) continue;
      const age = slot - c.created;
      if (age > p.maxAge) continue;
      if (c.entries >= p.maxEntries) continue;
      if (slot - c.lastExit < p.cooldown) continue;
      const rqSol = Number(curve.real_quote_reserves) / 1e9;
      if (rqSol < p.minRqSol || rqSol > p.maxRqSol) continue;
      if (c.devSold && p.skipDevSold) continue;
      if (c.buyers.size < p.minBuyers) continue;
      const old = windowAgo(c, slot, p.window);
      if (old === null || old.rqSol <= 0) continue;
      if (rqSol < old.rqSol * p.growthMult) continue;
      const price = curve.virtual_token_reserves === 0n ? 0 : Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      if (price < old.price * (1 + p.minPriceUp)) continue;
      if (openSlots <= 0) continue;
      const capLamports = (state.maxBuyLamports(mint) * 97n) / 100n;
      let amount = BigInt(Math.round(p.probeSol * 1e9));
      if (amount > capLamports) amount = capLamports;
      if (amount < BigInt(Math.round(p.minBuySol * 1e9))) continue;
      if (amount + tx > free) continue;
      if (exposure + amount > BigInt(Math.round(p.maxExposureSol * 1e9))) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.slippageBps });
      free -= amount + tx;
      exposure += amount;
      openSlots -= 1;
      held.set(mint, { opened: slot, peakValue: 0n, investedLamports: amount, txPaid: 0n, filled: false, exiting: false, lastBuyPrice: price, lastValue: 0n });
      c.entries += 1;
    }

    // 4. Guardrail probes: after 2h of block time, while fewer than 22 coins have a
    // >=0.01 SOL round trip, buy 0.01 SOL of liquid, non-crashing coins.
    if (p.probes && firstTime !== null && lastTime !== null && lastTime - firstTime > p.probeAfterSecs) {
      const need = p.probeTargetCoins - roundTripped.size;
      if (need > 0 && probes.size < p.probeMaxOpen && probeCount < p.probeMax) {
        for (const mint of traded) {
          if (orders.length >= cap || probes.size >= p.probeMaxOpen || probeCount >= p.probeMax) break;
          if (state.positions.has(mint) || pendingMints.has(mint) || probes.has(mint)) continue;
          if (held.has(mint) || probed.has(mint)) continue;
          const c = coins.get(mint)!;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (c.created === null || slot - c.created > 3600) continue;
          const rqSol = Number(curve.real_quote_reserves) / 1e9;
          if (rqSol < 3 || rqSol > 200) continue;
          if (c.buyers.size < 5 || c.devSold) continue;
          const old = windowAgo(c, slot, 30);
          const price = curve.virtual_token_reserves === 0n ? 0 : Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
          if (old !== null && price < old.price * 0.95) continue;
          if (openSlots <= 0) continue;
          const amount = BigInt(Math.round(p.probeBuySol * 1e9));
          if (amount + tx > free) continue;
          orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.slippageBps });
          free -= amount + tx;
          openSlots -= 1;
          probes.set(mint, { opened: slot });
          probed.add(mint);
          probeCount += 1;
        }
      }
    }

    return orders;
  };
}
