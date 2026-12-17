// Core-satellite hourly Solana strategy for the bars-replay/v1 harness.
//
// One causal rule set, decided only from bars already seen:
//   * Start invested: on the first tradable bar (with no usable history yet)
//     buy an equal slice of every priced symbol, 80% of equity in total, so
//     the entry tracks the universe instead of sitting in cash while a move
//     happens. With warm-up history the first decision goes straight to the
//     target weights below.
//   * Every 12 bars after an initial 6-bar observation window, rebalance to
//     target weights = 60% equal-weight core over the whole universe plus a
//     40% satellite concentrated in the three symbols with the strongest
//     blended 6h/12h/24h log-return score (rank weights 1, 1/sqrt(2),
//     1/sqrt(3)), each position capped at 24% of equity.
//   * Gross exposure follows the market regime, the median symbol's blended
//     12h/24h return: 98% in a clear uptrend, 90% mildly positive, 48%
//     mildly negative, 27% in a downtrend, 14% in a steep fall. The core
//     keeps upside participation close to buy-and-hold; the regime gate is
//     what can beat it when the window falls.
//   * A 4%-of-equity no-trade band keeps turnover (and the 10bp fee plus
//     5bp slippage plus pool impact on every fill) low: rebalancing only
//     moves positions that are materially off target.
//   * Per-position guardrails checked every bar: exit a position that is
//     down 5.5% from its average cost or 7% from its peak close since entry.
//     A stopped symbol is not re-bought until a later rebalance.
//   * Buys in one reply are scaled to the cash on hand (sell proceeds do not
//     fund buys in the same reply) and capped by the harness weight room.
//     No clock, environment or randomness is read: two runs on the same bars
//     produce byte-identical replies.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const INIT_GROSS = 0.8;
const CORE_SHARE = 0.6;
const SATELLITE_PICKS = 3;
const REBALANCE_EVERY = 12;
const FIRST_REBALANCE_AT = 6;
const BAND = 0.04;
const MAX_WEIGHT = 0.24;
const MIN_SCORE = -0.004;
const HARD_STOP = 0.055;
const TRAILING_STOP = 0.07;
const BUY_SLIPPAGE_BPS = 300;
const SELL_SLIPPAGE_BPS = 800;

const closes = new Map<string, number[]>();
const peakClose = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
let started = false;

function logReturn(symbol: string, hours: number): number {
  const h = closes.get(symbol) ?? [];
  if (h.length < 2) return 0;
  const back = Math.min(hours, h.length - 1);
  return Math.log(h[h.length - 1]! / h[h.length - 1 - back]!);
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function grossForRegime(symbols: string[]): number {
  const m12 = median(symbols.map((s) => logReturn(s, 12)));
  const m24 = median(symbols.map((s) => logReturn(s, 24)));
  const regime = 0.6 * m12 + 0.4 * m24;
  if (regime > 0.01) return 0.98;
  if (regime > 0) return 0.9;
  if (regime > -0.01) return 0.48;
  if (regime > -0.025) return 0.27;
  return 0.14;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const h = closes.get(bar.symbol) ?? [];
      h.push(Number(BigInt(bar.c)));
      closes.set(bar.symbol, h);
    }
    const symbols = state.hello.symbols
      .map((s) => s.symbol)
      .filter((s) => state.close(s) !== null);
    if (state.warmingUp || symbols.length === 0) return [];

    const equity = Number(state.equity);
    const cash = Number(state.cash);
    if (equity <= 0) return [];
    const tradeBar = state.seq - state.warmupBars;
    const orders: OrderInput[] = [];
    const stopped = new Set<string>();

    // Guardrail exits, checked on every bar.
    for (const symbol of symbols) {
      const held = state.positions.get(symbol);
      const close = Number(state.close(symbol)!);
      if (!held || held.qty === 0n) {
        peakClose.delete(symbol);
        continue;
      }
      const peak = Math.max(peakClose.get(symbol) ?? close, close);
      peakClose.set(symbol, peak);
      const value = Number(state.value(symbol, held.qty));
      const cost = Number(held.cost);
      const fromCost = cost > 0 ? value / cost - 1 : 0;
      const fromPeak = close / peak - 1;
      if (fromCost < -HARD_STOP || fromPeak < -TRAILING_STOP) {
        orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        stopped.add(symbol);
        peakClose.delete(symbol);
        cooldownUntil.set(symbol, tradeBar + REBALANCE_EVERY);
      }
    }

    const historyBars = Math.max(...symbols.map((s) => (closes.get(s) ?? []).length));
    const isRebalance =
      tradeBar >= FIRST_REBALANCE_AT && (tradeBar - FIRST_REBALANCE_AT) % REBALANCE_EVERY === 0;

    if (!started) {
      started = true;
      if (historyBars <= FIRST_REBALANCE_AT) {
        // No usable history: equal-weight start, revisited at the first rebalance.
        const slice = Math.floor((equity * INIT_GROSS) / symbols.length);
        for (const symbol of symbols) {
          if (stopped.has(symbol)) continue;
          const room = Number(state.weightRoom(symbol));
          const amount = Math.min(slice, room);
          if (amount >= 1_000_000) {
            orders.push({ side: 'buy', symbol, notional_quote_units: BigInt(amount), max_slippage_bps: BUY_SLIPPAGE_BPS });
          }
        }
        return orders;
      }
      // Warm-up history exists: fall through to target weights immediately.
    } else if (!isRebalance) {
      return orders;
    }

    // Target weights: equal core plus momentum satellite, scaled by regime.
    const gross = grossForRegime(symbols);
    const score = new Map<string, number>();
    for (const symbol of symbols) {
      score.set(
        symbol,
        0.35 * logReturn(symbol, 6) + 0.35 * logReturn(symbol, 12) + 0.3 * logReturn(symbol, 24),
      );
    }
    const ranked = [...symbols].sort((a, b) => score.get(b)! - score.get(a)! || (a < b ? -1 : 1));
    const eligible = ranked.filter((s) => (cooldownUntil.get(s) ?? -1) <= tradeBar);
    let picks = eligible.slice(0, SATELLITE_PICKS).filter((s) => score.get(s)! > MIN_SCORE);
    if (picks.length < 2) picks = eligible.slice(0, 2);

    const target = new Map<string, number>();
    for (const symbol of symbols) target.set(symbol, (CORE_SHARE * gross) / symbols.length);
    const rankWeights = picks.map((_, i) => 1 / Math.sqrt(i + 1));
    const rankTotal = rankWeights.reduce((a, b) => a + b, 0);
    picks.forEach((symbol, i) => {
      const satellite = ((1 - CORE_SHARE) * gross * rankWeights[i]!) / rankTotal;
      target.set(symbol, Math.min(MAX_WEIGHT, target.get(symbol)! + satellite));
    });

    const currentWeight = (symbol: string): number => {
      const held = state.positions.get(symbol);
      return held ? Number(state.value(symbol, held.qty)) / equity : 0;
    };

    // Trim positions materially above target first.
    for (const symbol of symbols) {
      if (stopped.has(symbol)) continue;
      const held = state.positions.get(symbol);
      if (!held || held.qty === 0n) continue;
      const excess = currentWeight(symbol) - target.get(symbol)!;
      if (excess > BAND) {
        const close = Number(state.close(symbol)!);
        const heldValue = Number(state.value(symbol, held.qty));
        const sellValue = excess * equity;
        const qty = sellValue >= heldValue ? held.qty : (held.qty * BigInt(Math.floor(sellValue))) / BigInt(Math.max(1, Math.floor(heldValue)));
        if (qty > 0n && close > 0) {
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        }
      }
    }

    // Then add to positions materially below target, within cash and weight room.
    const buys: { symbol: string; amount: number }[] = [];
    for (const symbol of symbols) {
      if (stopped.has(symbol) || (cooldownUntil.get(symbol) ?? -1) > tradeBar) continue;
      const deficit = target.get(symbol)! - currentWeight(symbol);
      if (deficit > BAND) {
        const room = Number(state.weightRoom(symbol));
        const amount = Math.min(deficit * equity, room);
        if (amount >= 50_000_000) buys.push({ symbol, amount });
      }
    }
    const buyTotal = buys.reduce((a, b) => a + b.amount, 0);
    const cashBudget = cash * 0.995;
    const scale = buyTotal > cashBudget && buyTotal > 0 ? cashBudget / buyTotal : 1;
    for (const buy of buys) {
      const amount = Math.floor(buy.amount * scale);
      if (amount >= 1_000_000) {
        orders.push({ side: 'buy', symbol: buy.symbol, notional_quote_units: BigInt(amount), max_slippage_bps: BUY_SLIPPAGE_BPS });
      }
    }
    return orders;
  },
});
