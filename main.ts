// Whale-print follower for the pump.fun 6-hour paper sprint.
//
// Working hypothesis: one outsized non-creator buy landing on a curve that
// has been quiet (little run-up, few distinct buyers) and has already
// survived a while tends to attract follow-on flow for a short burst.
// So the bot waits for that print, joins small, scales only into strength
// on further prints, and leaves quickly via stop / trailing / take-profit
// / time / creator-sell rules. Separately, a pace guardrail tracks how
// many distinct coins have been round-tripped against elapsed window
// time; if that pace would miss the distinct-coin bar, tiny probe round
// trips on liquid active curves close the gap. Fully deterministic.

import { runBot, LAMPORTS_PER_SOL, type OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = Number(LAMPORTS_PER_SOL);
const sol = (lamports: number) => lamports / LAMPORTS;

// Signal shape
const TAPE_SLOTS = 280;
const WHALE_SOL = 1.0;
const DEPTH_MIN_SOL = 20;
const DEPTH_MAX_SOL = 40;
const SURVIVOR_SLOTS = 8400;
const QUIET_GAIN_MAX = 0.2;
const QUIET_BUYERS_MAX = 8;

// Sizing
const FIRST_TRANCHE_SOL = 0.35;
const ADD_TRANCHE_SOL = 0.4;
const POSITION_CAP_SOL = 1.4;
const ADD_LIMIT = 3;
const ADD_PROFIT_GATE = 1.02;
const ADD_SPACING_SLOTS = 60;
const BUY_SLIPPAGE_BPS = 1000;

// Exits
const STOP_MULT = 0.92;
const TRAIL_ARM_MULT = 1.1;
const TRAIL_KEEP_MULT = 0.92;
const TAKE_PROFIT_MULT = 1.6;
const HOLD_LIMIT_SLOTS = 700;
const STALE_SLOTS = 300;
const REENTRY_COOLDOWN_SLOTS = 900;
const ENTRIES_PER_MINT = 3;

// Guardrail probes
const PROBE_SOL = 0.02;
const PROBE_HOLD_SLOTS = 60;
const PROBE_SPACING_SLOTS = 300;
const PROBE_BUDGET = 44;
const DISTINCT_TARGET = 24;
const TARGET_BY_FRACTION = 0.65;
const WINDOW_SECONDS = 6 * 3600;
const WINDOW_SLOTS_FALLBACK = 54000;

type Print = {
  at: number;
  amountSol: number;
  buy: boolean;
  actor: string;
  creatorDump: boolean;
  px: number;
};

type Coin = {
  prints: Print[];
  creator: string | null;
  lastPrintAt: number;
  attempts: number;
  blockedUntil: number;
  openedAt: number;
  bestValue: number;
  addCount: number;
  lastBuyAt: number;
  probe: boolean;
  creatorDumped: boolean;
  whaleAt: number;
  whaleSize: number;
};

const coins = new Map<string, Coin>();
const everBought = new Set<string>();
const completed = new Set<string>();
const freshness = new Map<string, number>();
let windowStartTime: number | null = null;
let windowStartSlot: number | null = null;
let probesSpent = 0;
let lastProbeAt = -1e9;
let lastProbeScanAt = -1e9;
let lastPruneAt = -1e9;

// The freshness index only feeds the probe scan, which ignores anything
// quiet for over 600 slots, so stale entries are dropped periodically
// instead of letting the map grow for the whole window. Pruning cannot
// change probe picks: the scan walks freshest-first and already stops
// at the first stale entry, with everything behind it staler still.
function pruneFreshness(now: number): void {
  if (now - lastPruneAt < 500) return;
  lastPruneAt = now;
  for (const [mint, seenAt] of freshness) {
    if (now - seenAt > 600) freshness.delete(mint);
  }
}

function coin(mint: string): Coin {
  const found = coins.get(mint);
  if (found) return found;
  const fresh: Coin = {
    prints: [],
    creator: null,
    lastPrintAt: -1,
    attempts: 0,
    blockedUntil: -1,
    openedAt: -1,
    bestValue: 0,
    addCount: 0,
    lastBuyAt: -1,
    probe: false,
    creatorDumped: false,
    whaleAt: -1,
    whaleSize: 0,
  };
  coins.set(mint, fresh);
  return fresh;
}

// What selling the whole bag back into the curve would roughly return,
// after the curve's percentage fees.
function exitValue(virtualQuote: bigint, virtualToken: bigint, tokens: bigint): number {
  if (tokens <= 0n || virtualToken <= 0n) return 0;
  const t = Number(tokens);
  return ((Number(virtualQuote) * t) / (Number(virtualToken) + t)) * 0.9875;
}

type TapeSummary = {
  count: number;
  distinctBuyers: number;
  netSol: number;
  gain: number;
  creatorDumped: boolean;
};

function summarize(c: Coin, now: number): TapeSummary {
  const buyers = new Set<string>();
  let count = 0;
  let bought = 0;
  let sold = 0;
  let firstPx = 0;
  let lastPx = 0;
  let dumped = false;
  for (const p of c.prints) {
    if (p.at < now - TAPE_SLOTS) continue;
    if (count === 0) firstPx = p.px;
    lastPx = p.px;
    count += 1;
    if (p.buy) {
      bought += p.amountSol;
      buyers.add(p.actor);
    } else {
      sold += p.amountSol;
      if (p.creatorDump) dumped = true;
    }
  }
  return {
    count,
    distinctBuyers: buyers.size,
    netSol: bought - sold,
    gain: firstPx > 0 ? lastPx / firstPx - 1 : 0,
    creatorDumped: dumped,
  };
}

// Null when any hard filter rejects the print; otherwise a ranking score
// favouring big prints on shallow-but-not-thin curves with quiet tape.
function printScore(
  depthSol: number,
  tape: TapeSummary,
  whaleSol: number,
  ageSlots: number | null,
): number | null {
  const tooYoung = ageSlots !== null && ageSlots < SURVIVOR_SLOTS;
  const depthWrong = depthSol < DEPTH_MIN_SOL || depthSol > DEPTH_MAX_SOL;
  const tapeLoud = tape.gain > QUIET_GAIN_MAX || tape.distinctBuyers > QUIET_BUYERS_MAX;
  if (whaleSol < WHALE_SOL || tooYoung || depthWrong || tapeLoud) return null;
  if (tape.creatorDumped || tape.netSol < 0) return null;
  const relativeSize = Math.min(whaleSol / Math.max(depthSol, 1), 0.3);
  return (
    2 * Math.log1p(whaleSol) +
    4 * relativeSize -
    0.08 * tape.distinctBuyers -
    Math.max(tape.gain, 0)
  );
}

await runBot({
  onBatch(state, batch) {
    const now = batch.slot;
    if (windowStartSlot === null) windowStartSlot = now;
    pruneFreshness(now);
    const orders: OrderInput[] = [];
    const touched = new Set<string>();

    for (const e of batch.events) {
      if (e.block_time != null && windowStartTime === null) {
        windowStartTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        coin(e.mint).creator = e.creator;
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      const c = coin(e.mint);
      if (c.creator === null) c.creator = e.creator;
      const vToken = Number(BigInt(e.virtual_token_reserves));
      const vQuote = Number(BigInt(e.virtual_quote_reserves));
      const amountSol = sol(Number(BigInt(e.quote_amount)));
      const creatorDump = !e.is_buy && e.user === e.creator;
      c.prints.push({
        at: e.slot,
        amountSol,
        buy: e.is_buy,
        actor: e.user,
        creatorDump,
        px: vToken > 0 ? vQuote / vToken : 0,
      });
      c.lastPrintAt = e.slot;
      freshness.delete(e.mint);
      freshness.set(e.mint, e.slot);
      if (e.is_buy && e.user !== e.creator && amountSol >= WHALE_SOL) {
        if (c.whaleAt !== e.slot || amountSol > c.whaleSize) {
          c.whaleAt = e.slot;
          c.whaleSize = amountSol;
        }
      }
      if (creatorDump && state.positions.has(e.mint)) c.creatorDumped = true;
      const pruneBefore = now - TAPE_SLOTS * 3;
      while (c.prints.length > 0 && c.prints[0].at < pruneBefore) c.prints.shift();
      if (c.prints.length > 400) c.prints.splice(0, c.prints.length - 400);
      touched.add(e.mint);
    }

    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy' && BigInt(fill.quote_lamports) >= 10_000_000n) {
        everBought.add(fill.mint);
      } else if (fill.side === 'sell' && everBought.has(fill.mint)) {
        completed.add(fill.mint);
      }
    }

    const pendingBuys = new Set<string>();
    const pendingSells = new Set<string>();
    for (const p of state.pending.values()) {
      (p.order.side === 'buy' ? pendingBuys : pendingSells).add(p.order.mint);
    }

    const orderCap = state.hello.caps.max_orders_per_batch;
    const fee = Number(state.txFeeLamports());
    let cash = Number(state.freeCashLamports());
    let exitsQueued = 0;

    // Exits before anything else, so freed slots can be reused this batch.
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      const c = coin(mint);
      if (!curve || curve.complete || pendingSells.has(mint)) continue;
      const value = exitValue(
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
        pos.token_amount,
      );
      const cost = Number(pos.cost_lamports);
      c.bestValue = Math.max(c.bestValue, value);
      const held = c.openedAt >= 0 ? now - c.openedAt : 0;
      const trailing =
        c.bestValue >= cost * TRAIL_ARM_MULT && value <= c.bestValue * TRAIL_KEEP_MULT;
      const staleUnderwater =
        c.lastPrintAt > 0 && now - c.lastPrintAt >= STALE_SLOTS && value < cost;
      let leave =
        (c.probe && held >= PROBE_HOLD_SLOTS) ||
        value <= cost * STOP_MULT ||
        value >= cost * TAKE_PROFIT_MULT ||
        trailing ||
        held >= HOLD_LIMIT_SLOTS ||
        c.creatorDumped ||
        staleUnderwater;
      if (!leave && touched.has(mint)) {
        const tape = summarize(c, now);
        if (tape.netSol < -0.5 && value < cost * 1.02) leave = true;
      }
      if (!leave || orders.length >= orderCap) continue;
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: 10000,
      });
      c.blockedUntil = now + REENTRY_COOLDOWN_SLOTS;
      c.probe = false;
      c.creatorDumped = false;
      c.bestValue = 0;
      exitsQueued += 1;
      cash -= fee;
    }

    let openSlots =
      state.hello.caps.max_open_positions - state.committedPositionCount() + exitsQueued;

    // Scale-ins: only on a fresh whale print, only while already winning.
    for (const [mint, pos] of state.positions) {
      if (orders.length >= orderCap) break;
      const c = coin(mint);
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      if (c.probe || pendingBuys.has(mint) || pendingSells.has(mint)) continue;
      if (c.addCount >= ADD_LIMIT || now - c.lastBuyAt < ADD_SPACING_SLOTS) continue;
      if (c.whaleAt !== now) continue;
      const cost = Number(pos.cost_lamports);
      if (sol(cost) >= POSITION_CAP_SOL) continue;
      const value = exitValue(
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
        pos.token_amount,
      );
      if (value < cost * ADD_PROFIT_GATE) continue;
      const age = curve.created_slot === null ? null : now - curve.created_slot;
      const score = printScore(
        sol(Number(curve.real_quote_reserves)),
        summarize(c, now),
        c.whaleSize,
        age,
      );
      if (score === null) continue;
      const size = Math.min(
        ADD_TRANCHE_SOL * LAMPORTS,
        Number(state.maxBuyLamports(mint)) * 0.95,
        POSITION_CAP_SOL * LAMPORTS - cost,
        cash - fee,
      );
      if (size < 0.02 * LAMPORTS) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(size)),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      c.addCount += 1;
      c.lastBuyAt = now;
      cash -= size + fee;
    }

    // Fresh entries: follow prints that landed in this very batch.
    if (openSlots > 0) {
      const ranked: Array<{ mint: string; score: number; size: number }> = [];
      for (const mint of touched) {
        if (state.positions.has(mint) || pendingBuys.has(mint)) continue;
        const c = coin(mint);
        const curve = state.curves.get(mint);
        if (!curve || curve.complete || c.whaleAt !== now) continue;
        if (c.attempts >= ENTRIES_PER_MINT || now < c.blockedUntil) continue;
        const age = curve.created_slot === null ? null : now - curve.created_slot;
        const score = printScore(
          sol(Number(curve.real_quote_reserves)),
          summarize(c, now),
          c.whaleSize,
          age,
        );
        if (score === null) continue;
        const size = Math.min(
          FIRST_TRANCHE_SOL * LAMPORTS,
          Number(state.maxBuyLamports(mint)) * 0.95,
        );
        if (size >= 0.025 * LAMPORTS) ranked.push({ mint, score, size });
      }
      ranked.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      let opened = 0;
      for (const candidate of ranked) {
        if (openSlots <= 0 || opened >= 2 || orders.length >= orderCap) break;
        if (candidate.size + fee > cash) continue;
        orders.push({
          side: 'buy',
          mint: candidate.mint,
          quote_lamports: BigInt(Math.floor(candidate.size)),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        const c = coin(candidate.mint);
        c.attempts += 1;
        c.openedAt = now;
        c.lastBuyAt = now;
        c.addCount = 0;
        c.bestValue = 0;
        c.probe = false;
        c.creatorDumped = false;
        openSlots -= 1;
        opened += 1;
        cash -= candidate.size + fee;
      }
    }

    // Pace guardrail. Elapsed fraction prefers block_time, slot fallback.
    const stamped = batch.events.find((e) => e.block_time != null)?.block_time;
    const elapsed =
      windowStartTime !== null && stamped != null
        ? (stamped - windowStartTime) / WINDOW_SECONDS
        : (now - (windowStartSlot ?? now)) / WINDOW_SLOTS_FALLBACK;
    let openUncounted = 0;
    for (const mint of state.positions.keys()) {
      if (!completed.has(mint)) openUncounted += 1;
    }
    // Aim to bank the distinct target well before the window ends, so the
    // final stretch is buffer for failed probes rather than a scramble.
    const expectedByNow =
      DISTINCT_TARGET * Math.min(elapsed / TARGET_BY_FRACTION, 1);
    const shortfall = expectedByNow - 1 - (completed.size + openUncounted);
    const spacing =
      shortfall >= 4 ? 60 : shortfall >= 2 ? 150 : PROBE_SPACING_SLOTS;
    const probeDue =
      elapsed > 0.03 &&
      shortfall > 0 &&
      openSlots > 0 &&
      probesSpent < PROBE_BUDGET &&
      now - lastProbeAt >= spacing &&
      now - lastProbeScanAt >= 25 &&
      orders.length < orderCap;
    if (probeDue) {
      lastProbeScanAt = now;
      // Deepest recently-active curve we are not in and have not counted.
      // Freshest-first with a work cap keeps the scan cheap when behind.
      let pick: string | null = null;
      let pickDepth = 0;
      let scanned = 0;
      let evaluated = 0;
      for (const mint of [...freshness.keys()].reverse()) {
        if (scanned >= 400 || evaluated >= 50) break;
        const c = coin(mint);
        if (now - c.lastPrintAt > 600) break;
        scanned += 1;
        if (state.positions.has(mint) || pendingBuys.has(mint)) continue;
        if (completed.has(mint) || everBought.has(mint)) continue;
        if (now < c.blockedUntil) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const depth = sol(Number(curve.real_quote_reserves));
        if (depth < 15 || depth > 60) continue;
        evaluated += 1;
        const tape = summarize(c, now);
        if (tape.count < 5 || tape.netSol < -0.5 || tape.creatorDumped) continue;
        if (depth > pickDepth) {
          pickDepth = depth;
          pick = mint;
        }
      }
      if (pick !== null) {
        const size = Math.min(
          PROBE_SOL * LAMPORTS,
          Number(state.maxBuyLamports(pick)) * 0.95,
        );
        if (size >= 0.015 * LAMPORTS && size + fee <= cash) {
          orders.push({
            side: 'buy',
            mint: pick,
            quote_lamports: BigInt(Math.floor(size)),
            max_slippage_bps: BUY_SLIPPAGE_BPS,
          });
          const c = coin(pick);
          c.openedAt = now;
          c.lastBuyAt = now;
          c.addCount = 0;
          c.bestValue = 0;
          c.probe = true;
          probesSpent += 1;
          lastProbeAt = now;
        }
      }
    }

    return orders;
  },
});
