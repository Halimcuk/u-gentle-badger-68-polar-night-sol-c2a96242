// Polar washout reclaim with trend insurance, for hourly Solana bars.
//
// The dev window is a falling tape (buy-and-hold about -863 USDC on 10,000):
// names down more than 5% in 12 hours bounced about +3.7% over the next 24,
// while names up more than 2% in 12 hours fell about -1%. So the core book
// buys washouts, but only on a green reclaim hour, never a falling knife:
// down at least 4% over 24 hours and up at least 0.3% in the last hour,
// deepest first, at most four names. Each name starts at 20% of equity and
// pyramids by 4 points (to about 24%, under the 25% weight cap) once it is
// up 1.5% with a positive 3-hour trend, so runners carry real size instead
// of the defensive sizing that loses these sprints. Exits: +7% take-profit,
// -4% cut, a 2.5% trailing stop armed after +2%, a 30-hour time stop, and a
// 6-hour cooldown before the same name can be bought again.
//
// Trend insurance covers the opposite final window: if the tape rises, a
// pure dip buyer sits in cash and cannot beat buy-and-hold. When a slot is
// free, SOL is up at least 2.5% over 12 hours and at least five of the seven
// names are positive over 12 hours, the strongest 12-hour momentum name
// (at least +3%) is bought at the same size and sold when its 12-hour
// momentum turns negative. In the dev window this sleeve barely fires; it
// is insurance, not the engine.
//
// The washout needs the full 24 hours of history: a shorter early lookback
// bought the opening crash while it was still falling and lost heavily in
// dev grading, so the first day is observation only. An equity drawdown brake
// halves new size past 6% drawdown and stops new entries past 10%, far
// inside the 25% guardrail. If fewer than 8 trades have filled by bar 54,
// a small 4% probe in the strongest 6-hour name keeps the trade floor.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const MAX_NAMES = 4;
const ENTRY_WEIGHT = 0.20;
const PYRAMID_WEIGHT = 0.04;
const PYRAMID_GAIN = 0.015;
const TAKE_PROFIT = 0.07;
const STOP_LOSS = 0.04;
const TRAIL_ARM = 0.02;
const TRAIL = 0.025;
const MAX_HOLD_BARS = 30;
const COOLDOWN_BARS = 6;
const WASHOUT_DROP = 0.04;
const RECLAIM_HOUR = 0.003;
const TREND_SOL_12H = 0.025;
const TREND_MOM_12H = 0.03;
const MAX_SLIPPAGE_BPS = 300;

interface Held {
  entryBar: number;
  entryPrice: number;
  peakPrice: number;
  added: boolean;
  sleeve: 'washout' | 'trend' | 'probe';
}

const closes = new Map<string, number[]>();
const held = new Map<string, Held>();
const pendingSleeve = new Map<string, Held['sleeve']>();
const cooldownUntil = new Map<string, number>();
let peakEquity = 0;
let filledTrades = 0;
let ordersSent = 0;

function ret(symbol: string, bars: number): number | null {
  const h = closes.get(symbol);
  if (!h || h.length <= bars) return null;
  const then = h[h.length - 1 - bars];
  const now = h[h.length - 1];
  if (!then || !now) return null;
  return now / then - 1;
}

function lastClose(symbol: string): number | null {
  const h = closes.get(symbol);
  return h && h.length > 0 ? h[h.length - 1] : null;
}

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      filledTrades++;
      if (fill.side === 'buy' && !held.has(fill.symbol)) {
        const price = Number(fill.price);
        held.set(fill.symbol, {
          entryBar: batch.seq,
          entryPrice: price,
          peakPrice: price,
          added: false,
          sleeve: pendingSleeve.get(fill.symbol) ?? 'washout',
        });
      }
    }
    for (const { symbol } of state.hello.symbols) {
      const c = state.close(symbol);
      const h = closes.get(symbol) ?? [];
      h.push(c === null ? (h[h.length - 1] ?? 0) : Number(c));
      closes.set(symbol, h);
    }
    // Drop bookkeeping for positions the account no longer holds.
    for (const symbol of [...held.keys()]) {
      if (!state.positions.has(symbol)) held.delete(symbol);
    }
    if (state.warmingUp) return [];

    const equity = Number(state.equity) / 1e6;
    const cash = Number(state.cash) / 1e6;
    peakEquity = Math.max(peakEquity, equity);
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
    const sizeScale = drawdown > 0.1 ? 0 : drawdown > 0.06 ? 0.5 : 1;

    const orders: OrderInput[] = [];
    const selling = new Set<string>();

    // Exits and pyramids on held names.
    for (const [symbol, pos] of state.positions) {
      const info = held.get(symbol);
      const price = lastClose(symbol);
      if (!info || price === null) continue;
      info.peakPrice = Math.max(info.peakPrice, price);
      const gain = price / info.entryPrice - 1;
      const age = batch.seq - info.entryBar;
      const mom12 = ret(symbol, 12);
      const exit =
        gain >= TAKE_PROFIT ||
        gain <= -STOP_LOSS ||
        age >= MAX_HOLD_BARS ||
        (gain > TRAIL_ARM && price < info.peakPrice * (1 - TRAIL)) ||
        (info.sleeve === 'trend' && mom12 !== null && mom12 < 0 && age >= 3) ||
        (info.sleeve === 'probe' && age >= 6);
      if (exit) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        selling.add(symbol);
        cooldownUntil.set(symbol, batch.seq + COOLDOWN_BARS);
        held.delete(symbol);
      } else if (!info.added && gain >= PYRAMID_GAIN && (ret(symbol, 3) ?? 0) > 0 && sizeScale > 0) {
        const room = Number(state.weightRoom(symbol)) / 1e6;
        const amt = Math.min(PYRAMID_WEIGHT * equity * sizeScale, room, cash);
        if (amt > 50) {
          orders.push({
            side: 'buy',
            symbol,
            notional_quote_units: BigInt(Math.floor(amt * 1e6)),
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          info.added = true;
        }
      }
    }

    const openCount = [...state.positions.keys()].filter((s) => !selling.has(s)).length;
    let slots = MAX_NAMES - openCount;
    if (slots <= 0 || sizeScale === 0) {
      ordersSent += orders.length;
      return orders;
    }

    const symbols = state.hello.symbols.map((s) => s.symbol);
    const available = (s: string) =>
      !state.positions.has(s) && batch.seq >= (cooldownUntil.get(s) ?? -1);
    let cashLeft = cash - orders.reduce(
      (sum, o) => sum + (o.side === 'buy' ? Number(o.notional_quote_units) / 1e6 : 0),
      0,
    );
    const buy = (symbol: string, weight: number, sleeve: Held['sleeve']) => {
      const amt = Math.min(weight * equity * sizeScale, cashLeft);
      if (amt <= 50) return false;
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: BigInt(Math.floor(amt * 1e6)),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      pendingSleeve.set(symbol, sleeve);
      cashLeft -= amt;
      slots--;
      return true;
    };

    // Washout candidates: deep 24h drop, green reclaim hour, deepest first.
    const lookback = 24;
    if ((closes.get(symbols[0])?.length ?? 0) > lookback) {
      const dropNeeded = WASHOUT_DROP;
      const candidates: { symbol: string; drop: number }[] = [];
      for (const symbol of symbols) {
        if (!available(symbol)) continue;
        const drop = ret(symbol, lookback);
        const hour = ret(symbol, 1);
        if (drop !== null && hour !== null && drop <= -dropNeeded && hour >= RECLAIM_HOUR) {
          candidates.push({ symbol, drop });
        }
      }
      candidates.sort((a, b) => a.drop - b.drop);
      for (const c of candidates) {
        if (slots <= 0) break;
        buy(c.symbol, ENTRY_WEIGHT, 'washout');
      }
    }

    // Trend insurance fills any slot the washout book left empty. It needs a
    // full day of history and a positive SOL day behind it: without that it
    // bought the top of the dev window's opening crash.
    if (slots > 0 && batch.seq >= 24) {
      const sol12 = ret('SOL', 12);
      const sol24 = ret('SOL', 24);
      const breadth = symbols.filter((s) => (ret(s, 12) ?? -1) > 0).length;
      if (sol12 !== null && sol24 !== null && sol24 > 0 && sol12 >= TREND_SOL_12H && breadth >= 5) {
        const momentum = symbols
          .filter(available)
          .map((s) => ({ symbol: s, mom: ret(s, 12) ?? -1 }))
          .filter((x) => x.mom >= TREND_MOM_12H)
          .sort((a, b) => b.mom - a.mom);
        for (const m of momentum) {
          if (slots <= 0) break;
          if (orders.some((o) => o.side === 'buy' && o.symbol === m.symbol)) continue;
          buy(m.symbol, ENTRY_WEIGHT, 'trend');
        }
      }
    }

    // Trade-floor probe: only late, only small, only if the floor is at risk.
    if (batch.seq >= 54 && filledTrades + ordersSent < 8 && slots > 0) {
      const strongest = symbols
        .filter(available)
        .map((s) => ({ symbol: s, mom: ret(s, 6) ?? -1 }))
        .sort((a, b) => b.mom - a.mom)[0];
      if (strongest && !orders.some((o) => o.side === 'buy' && o.symbol === strongest.symbol)) {
        buy(strongest.symbol, 0.04, 'probe');
      }
    }

    ordersSent += orders.length;
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
