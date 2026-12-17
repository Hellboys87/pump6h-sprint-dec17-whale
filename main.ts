// Pump.fun 6H Paper Sprint — original flow/momentum bot.
//
// Idea: broad net-buying flow on pump.fun curves mostly marks exhaustion,
// but a single large buy print (>= ~1 SOL) into a curve that was quiet
// beforehand (small prior run-up, few prior buyers) tends to be followed by
// copycat flow for tens of seconds. We follow only that print, size under
// the 1%-of-real-reserve cap, and leave fast: hard stop, trailing stop off
// peak liquidation value, take-profit, short time stop, creator-sell exit.
// A pace guardrail watches elapsed wall time (block_time, slot fallback)
// and, only if distinct round-tripped coins lag the pace needed for the
// >=20-coin bar, takes tiny probe round trips on the most liquid active
// curves. Deterministic: no clock/random/env/network.

import { runBot, LAMPORTS_PER_SOL, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- tunable parameters (broad, robust values; not dev-point fitted) ----
const P = {
  windowSlots: 280, // ~60s of tape for pre-print context
  whaleMinSol: 1.0, // trigger: a single non-creator buy print at least this
  minRealSol: 20, // younger/thinner curves dump straight after a print
  maxRealSol: 40, // deep/near-complete curves barely react to a print
  minAgeSlots: 8400, // ~30 min survivor, not a fresh launch (null create = old)
  maxPriorGain: 0.2, // curve was quiet before the print, not already running
  maxPriorBuyers: 8, // ditto: print is news, not the tail of a crowd
  initialSol: 0.35, // first tranche cap (also <= 95% of maxBuy)
  addSol: 0.4,
  maxPositionSol: 1.4, // total cost cap per mint
  maxAdds: 3,
  addMinProfit: 1.02, // only add when liquidation value > cost * this
  addMinHoldSlots: 60,
  stopLoss: 0.92, // exit if liquidation value <= cost * this
  trailArm: 1.1, // trailing stop arms once peak >= cost * this
  trailGiveback: 0.92, // exit if value <= peak * this (once armed)
  takeProfit: 1.6,
  timeStopSlots: 700, // ~150s: let the right tail run, then leave
  staleSlots: 300, // no trades this long while underwater -> exit
  cooldownSlots: 900,
  maxEntriesPerMint: 3,
  buySlippageBps: 1000,
  probeSol: 0.02,
  probeHoldSlots: 60,
  probeCooldownSlots: 300, // base spacing; shrinks when far behind pace
  maxProbes: 44, // headroom for rejected/failed probes if whale flow is scarce
  paceTargetCoins: 24, // aim comfortably above the 20-coin bar
  paceDoneByFrac: 0.65, // reach the target by 65% of the window, not at the end
};

interface TapeTrade {
  slot: number;
  sol: number;
  isBuy: boolean;
  user: string;
  creatorSell: boolean;
  price: number; // virtual quote / virtual token, post-trade
}

interface MintInfo {
  tape: TapeTrade[];
  creator: string | null;
  lastTradeSlot: number;
  entries: number;
  cooldownUntil: number;
  // position tracking (reset on each fresh entry)
  entrySlot: number;
  peakValue: number; // peak liquidation value, lamports (float)
  adds: number;
  lastBuySlot: number;
  isProbe: boolean;
  creatorSoldWhileHeld: boolean;
  whaleSlot: number; // slot of the latest large non-creator buy print
  whaleSol: number;
}

const infos = new Map<string, MintInfo>();
const boughtMints = new Set<string>(); // filled buys >= 0.01 SOL
const roundTripped = new Set<string>(); // bought and later sold (filled)
let firstBlockTime: number | null = null;
let firstSlot: number | null = null;
let probesUsed = 0;
let lastProbeSlot = -1e9;
let lastProbeScanSlot = -1e9; // throttles the wider candidate scan below
const recentMints = new Map<string, number>(); // mint -> last trade slot, freshest last

function info(mint: string): MintInfo {
  let m = infos.get(mint);
  if (!m) {
    m = {
      tape: [],
      creator: null,
      lastTradeSlot: -1,
      entries: 0,
      cooldownUntil: -1,
      entrySlot: -1,
      peakValue: 0,
      adds: 0,
      lastBuySlot: -1,
      isProbe: false,
      creatorSoldWhileHeld: false,
      whaleSlot: -1,
      whaleSol: 0,
    };
    infos.set(mint, m);
  }
  return m;
}

// Approximate SOL received for selling `tokens` into the curve, after the
// ~1.25% curve fees. Bonding-curve sell: quote out ~= vq * t / (vt + t).
function liquidationValue(vq: bigint, vt: bigint, tokens: bigint): number {
  if (tokens <= 0n || vt <= 0n) return 0;
  const t = Number(tokens);
  const gross = (Number(vq) * t) / (Number(vt) + t);
  return gross * 0.9875;
}

interface FlowStats {
  trades: number;
  buyers: number;
  buySol: number;
  sellSol: number;
  netSol: number;
  buyCount: number;
  whaleShare: number;
  priceGain: number;
  creatorSell: boolean;
}

function flowStats(m: MintInfo, nowSlot: number, windowSlots: number): FlowStats {
  const cutoff = nowSlot - windowSlots;
  const buyers = new Set<string>();
  let trades = 0;
  let buySol = 0;
  let sellSol = 0;
  let buyCount = 0;
  let biggestBuy = 0;
  let firstPrice = 0;
  let lastPrice = 0;
  let creatorSell = false;
  for (const t of m.tape) {
    if (t.slot < cutoff) continue;
    if (trades === 0) firstPrice = t.price;
    lastPrice = t.price;
    trades++;
    if (t.isBuy) {
      buySol += t.sol;
      buyCount++;
      buyers.add(t.user);
      if (t.sol > biggestBuy) biggestBuy = t.sol;
    } else {
      sellSol += t.sol;
      if (t.creatorSell) creatorSell = true;
    }
  }
  return {
    trades,
    buyers: buyers.size,
    buySol,
    sellSol,
    netSol: buySol - sellSol,
    buyCount,
    whaleShare: buySol > 0 ? biggestBuy / buySol : 1,
    priceGain: firstPrice > 0 ? lastPrice / firstPrice - 1 : 0,
    creatorSell,
  };
}

// Whale-print entry score; -Infinity when any hard filter fails. The print
// itself is in the tape, so prior-context stats are read net of it where it
// matters (gain includes the print's own impact, which is part of the move
// we are following, so the cap is on total window gain).
function whaleScore(
  realSol: number,
  f: FlowStats,
  whaleSol: number,
  ageSlots: number | null,
): number {
  if (whaleSol < P.whaleMinSol) return -Infinity;
  if (ageSlots !== null && ageSlots < P.minAgeSlots) return -Infinity;
  if (realSol < P.minRealSol || realSol > P.maxRealSol) return -Infinity;
  if (f.priceGain > P.maxPriorGain) return -Infinity;
  if (f.buyers > P.maxPriorBuyers) return -Infinity;
  if (f.creatorSell) return -Infinity;
  if (f.netSol < 0) return -Infinity; // print overwhelmed by selling
  // Bigger print relative to curve depth = stronger signal; quieter prior
  // tape (fewer buyers, smaller run-up) = more copycat flow still to come.
  return (
    Math.log1p(whaleSol) * 2 +
    Math.min(whaleSol / Math.max(realSol, 1), 0.3) * 4 -
    f.buyers * 0.08 -
    Math.max(f.priceGain, 0)
  );
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot === null) firstSlot = slot;
    const orders: OrderInput[] = [];
    const touched = new Set<string>();

    // ---- ingest events into per-mint tape ----
    for (const e of batch.events) {
      if (e.block_time !== null && e.block_time !== undefined) {
        if (firstBlockTime === null) firstBlockTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        info(e.mint).creator = e.creator;
      } else if (e.event === 'TradeEvent') {
        const m = info(e.mint);
        if (m.creator === null) m.creator = e.creator;
        const vt = Number(BigInt(e.virtual_token_reserves));
        const vq = Number(BigInt(e.virtual_quote_reserves));
        const creatorSell = !e.is_buy && e.user === e.creator;
        m.tape.push({
          slot: e.slot,
          sol: Number(BigInt(e.quote_amount)) / SOL,
          isBuy: e.is_buy,
          user: e.user,
          creatorSell,
          price: vt > 0 ? vq / vt : 0,
        });
        m.lastTradeSlot = e.slot;
        recentMints.delete(e.mint);
        recentMints.set(e.mint, e.slot);
        const solAmt = Number(BigInt(e.quote_amount)) / SOL;
        if (e.is_buy && e.user !== e.creator && solAmt >= P.whaleMinSol) {
          if (m.whaleSlot !== e.slot || solAmt > m.whaleSol) {
            m.whaleSlot = e.slot;
            m.whaleSol = solAmt;
          }
        }
        if (creatorSell && state.positions.has(e.mint)) {
          m.creatorSoldWhileHeld = true;
        }
        // prune tape older than a few windows; cap length for speed
        const cutoff = slot - P.windowSlots * 3;
        while (m.tape.length > 0 && m.tape[0].slot < cutoff) m.tape.shift();
        if (m.tape.length > 400) m.tape.splice(0, m.tape.length - 400);
        touched.add(e.mint);
      }
    }

    // ---- track fills for the round-trip guardrail ----
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy' && BigInt(f.quote_lamports) >= 10_000_000n) {
        boughtMints.add(f.mint);
      }
      if (f.side === 'sell' && boughtMints.has(f.mint)) {
        roundTripped.add(f.mint);
      }
    }

    const pendingBuy = new Set<string>();
    const pendingSell = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') pendingBuy.add(p.order.mint);
      else pendingSell.add(p.order.mint);
    }

    // ---- exits first (frees position slots for entries below) ----
    let exitsSent = 0;
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      const m = info(mint);
      if (!curve || curve.complete || pendingSell.has(mint)) continue;
      const value = liquidationValue(
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
        pos.token_amount,
      );
      const cost = Number(pos.cost_lamports);
      if (value > m.peakValue) m.peakValue = value;
      const heldSlots = m.entrySlot >= 0 ? slot - m.entrySlot : 0;

      let exit = false;
      if (m.isProbe && heldSlots >= P.probeHoldSlots) exit = true;
      if (value <= cost * P.stopLoss) exit = true;
      if (value >= cost * P.takeProfit) exit = true;
      if (m.peakValue >= cost * P.trailArm && value <= m.peakValue * P.trailGiveback) {
        exit = true;
      }
      if (heldSlots >= P.timeStopSlots) exit = true;
      if (m.creatorSoldWhileHeld) exit = true;
      if (
        slot - m.lastTradeSlot >= P.staleSlots &&
        value < cost &&
        m.lastTradeSlot > 0
      ) {
        exit = true;
      }
      if (!exit && touched.has(mint)) {
        // flow reversal: heavy net selling in the window while not winning
        const f = flowStats(m, slot, P.windowSlots);
        if (f.netSol < -0.5 && value < cost * 1.02) exit = true;
      }
      if (exit && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: 10000,
        });
        m.cooldownUntil = slot + P.cooldownSlots;
        m.isProbe = false;
        m.creatorSoldWhileHeld = false;
        m.peakValue = 0;
        exitsSent++;
      }
    }

    // free position slots after exits we just sent
    let freeSlots =
      state.hello.caps.max_open_positions - state.committedPositionCount() + exitsSent;
    let freeCash = Number(state.freeCashLamports());
    const txFee = Number(state.txFeeLamports());
    for (const o of orders) freeCash -= txFee;

    // ---- adds into strength on held positions ----
    for (const [mint, pos] of state.positions) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      const m = info(mint);
      if (m.isProbe || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
      if (m.adds >= P.maxAdds || slot - m.lastBuySlot < P.addMinHoldSlots) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const cost = Number(pos.cost_lamports);
      if (cost / SOL >= P.maxPositionSol) continue;
      const value = liquidationValue(
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
        pos.token_amount,
      );
      if (value < cost * P.addMinProfit) continue;
      const f = flowStats(m, slot, P.windowSlots);
      const realSol = Number(curve.real_quote_reserves) / SOL;
      if (m.whaleSlot !== slot) continue; // add only on a fresh print
      const age = curve.created_slot === null ? null : slot - curve.created_slot;
      if (whaleScore(realSol, f, m.whaleSol, age) === -Infinity) continue;
      const maxBuy = Number(state.maxBuyLamports(mint));
      const size = Math.min(
        P.addSol * SOL,
        maxBuy * 0.95,
        P.maxPositionSol * SOL - cost,
        freeCash - txFee,
      );
      if (size < 0.02 * SOL) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(size)),
        max_slippage_bps: P.buySlippageBps,
      });
      m.adds++;
      m.lastBuySlot = slot;
      freeCash -= size + txFee;
    }

    // ---- fresh entries from curves touched this batch ----
    if (freeSlots > 0) {
      const candidates: { mint: string; score: number; size: number }[] = [];
      for (const mint of touched) {
        if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
        const m = info(mint);
        if (m.entries >= P.maxEntriesPerMint || slot < m.cooldownUntil) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        if (m.whaleSlot !== slot) continue; // only follow a print this batch
        const realSol = Number(curve.real_quote_reserves) / SOL;
        const f = flowStats(m, slot, P.windowSlots);
        const age = curve.created_slot === null ? null : slot - curve.created_slot;
        const score = whaleScore(realSol, f, m.whaleSol, age);
        if (score === -Infinity) continue;
        const maxBuy = Number(state.maxBuyLamports(mint));
        const size = Math.min(P.initialSol * SOL, maxBuy * 0.95);
        if (size < 0.025 * SOL) continue;
        candidates.push({ mint, score, size });
      }
      candidates.sort((a, b) =>
        b.score !== a.score ? b.score - a.score : a.mint < b.mint ? -1 : 1,
      );
      let newEntries = 0;
      for (const c of candidates) {
        if (freeSlots <= 0 || newEntries >= 2) break;
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (c.size + txFee > freeCash) continue;
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: BigInt(Math.floor(c.size)),
          max_slippage_bps: P.buySlippageBps,
        });
        const m = info(c.mint);
        m.entries++;
        m.entrySlot = slot;
        m.lastBuySlot = slot;
        m.adds = 0;
        m.peakValue = 0;
        m.isProbe = false;
        m.creatorSoldWhileHeld = false;
        freeSlots--;
        newEntries++;
        freeCash -= c.size + txFee;
      }
    }

    // ---- guardrail pace: probe round trips only if truly lagging ----
    // Elapsed fraction of the 6h final window, by block_time when available.
    let frac: number;
    const nowBt = batch.events.find(
      (e) => e.block_time !== null && e.block_time !== undefined,
    )?.block_time;
    if (firstBlockTime !== null && nowBt !== undefined && nowBt !== null) {
      frac = (nowBt - firstBlockTime) / (6 * 3600);
    } else {
      frac = (slot - (firstSlot ?? slot)) / 54000;
    }
    const distinctDone = roundTripped.size;
    let openDistinct = 0;
    for (const mint of state.positions.keys()) {
      if (!roundTripped.has(mint)) openDistinct++;
    }
    // Front-load the pace: in the 6h final the whale trigger is selective,
    // so aim to have the target round-tripped by paceDoneByFrac of the
    // window. That leaves the last third as buffer for rejected/failed
    // probes and quiet tape, instead of discovering a shortfall when a
    // probe bought near the end can no longer sell before flattening.
    const paceNeed =
      P.paceTargetCoins * Math.min(frac / P.paceDoneByFrac, 1);
    const deficit = paceNeed - 1 - (distinctDone + openDistinct);
    const lagging = frac > 0.03 && deficit > 0;
    // The further behind pace, the tighter probes may follow each other:
    // a missed 20-coin bar pays nothing, while a probe round trip costs
    // only ~0.0007 SOL in fees, so catching up fast is cheap insurance.
    const probeCooldown =
      deficit >= 4 ? 60 : deficit >= 2 ? 150 : P.probeCooldownSlots;
    if (
      lagging &&
      freeSlots > 0 &&
      probesUsed < P.maxProbes &&
      slot - lastProbeSlot >= probeCooldown &&
      slot - lastProbeScanSlot >= 25 &&
      orders.length < state.hello.caps.max_orders_per_batch
    ) {
      lastProbeScanSlot = slot;
      // Most liquid recently-active curve we are not already in. Scan every
      // mint seen trading in the last ~600 slots, not just this slot's
      // touched set: a due probe that finds no candidate in one slot's
      // handful of mints slips, and repeated slips are how the bar gets
      // missed. Reserves only move on trades, so a quiet curve's known
      // reserves are current and its probe exits at fee cost only.
      let bestMint: string | null = null;
      let bestReal = 0;
      // Walk freshest-first and cap the work: scanning every mint ever seen
      // on each probe attempt would slow the bot exactly when it is behind
      // pace for most of the window.
      const freshest = [...recentMints.keys()].reverse();
      let scanned = 0;
      let evaluated = 0;
      for (const mint of freshest) {
        if (scanned >= 400 || evaluated >= 50) break;
        const m = info(mint);
        if (slot - m.lastTradeSlot > 600) break; // freshest-first: rest are older
        scanned++;
        if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
        // a probe only helps the bar on a mint not already round-tripped
        if (roundTripped.has(mint) || boughtMints.has(mint)) continue;
        if (slot < m.cooldownUntil) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (realSol < 15 || realSol > 60) continue;
        evaluated++;
        const f = flowStats(m, slot, P.windowSlots);
        if (f.trades < 5 || f.netSol < -0.5 || f.creatorSell) continue;
        if (realSol > bestReal) {
          bestReal = realSol;
          bestMint = mint;
        }
      }
      if (bestMint !== null) {
        const maxBuy = Number(state.maxBuyLamports(bestMint));
        const size = Math.min(P.probeSol * SOL, maxBuy * 0.95);
        if (size >= 0.015 * SOL && size + txFee <= freeCash) {
          orders.push({
            side: 'buy',
            mint: bestMint,
            quote_lamports: BigInt(Math.floor(size)),
            max_slippage_bps: P.buySlippageBps,
          });
          const m = info(bestMint);
          m.entrySlot = slot;
          m.lastBuySlot = slot;
          m.adds = 0;
          m.peakValue = 0;
          m.isProbe = true;
          probesUsed++;
          lastProbeSlot = slot;
        }
      }
    }

    return orders;
  },
});
