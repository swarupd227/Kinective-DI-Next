// What a move would do to the net worth ratio a year ahead: lower certificate renewal rates, letting
// costly money leave, selling loans, pricing new loans higher, spending less. Each is DI's estimate on
// stated assumptions; the board or ALCO decides.
import { projectNetWorth, type CapitalQuarter, type Pace } from './netWorth.ts';

export interface MoveEffect {
  /** Change to the ratio a year ahead, in basis points. */
  bp: number;
  /** Income gained (or given up) in that year, one-off gains and losses included. */
  income: number;
  /** How much smaller total assets would be. */
  assetsOff: number;
  ratio: number;
}

/** The ratio a year ahead at the recent pace, with an income and balance sheet change laid on it. */
export function moveEffect(q: CapitalQuarter[], pace: Pace, income: number, assetsOff: number): MoveEffect {
  const ahead = projectNetWorth(q.at(-1)!, pace).at(-1)!;
  const base = ahead.netWorth / ahead.assets;
  const after = (ahead.netWorth + income) / (ahead.assets - assetsOff);
  return { bp: Math.round((after - base) * 10_000), income, assetsOff, ratio: Math.round(after * 10_000) / 100 };
}

/**
 * Lower rates on certificates as they renew. Money maturing in a quarter earns the saving from the middle
 * of that quarter to the year's end; the share that leaves instead stops costing its rate and is paid out
 * of cash, which stops earning.
 */
export function certificateMove(maturing: number[], opts: { cutBp: number; leavePct: number; ratePct: number; cashYieldPct: number }) {
  const left = maturing.map((_, i) => (4 - i - 0.5) / 4);
  const stay = 1 - opts.leavePct / 100;
  const saved = maturing.reduce((s, m, i) => s + m * stay * (opts.cutBp / 10_000) * left[i]!, 0);
  const gone = maturing.reduce((s, m) => s + m * (opts.leavePct / 100), 0);
  const spread = maturing.reduce((s, m, i) => s + m * (opts.leavePct / 100) * ((opts.ratePct - opts.cashYieldPct) / 100) * left[i]!, 0);
  return { saved, spread, gone, income: saved + spread };
}

/**
 * Selling loans. The income they would have earned is given up; the proceeds either stay as cash, or
 * repay borrowings first and then let certificates go, which shrinks the balance sheet.
 */
export function loanSale(amount: number, opts: { pricePct: number; loanYieldPct: number; cashYieldPct: number; borrowings: number; borrowingRatePct: number; depositRatePct: number }) {
  const proceeds = (amount * opts.pricePct) / 100;
  const gain = proceeds - amount;
  const lost = (amount * opts.loanYieldPct) / 100;
  const repaid = Math.min(proceeds, opts.borrowings);
  const rest = proceeds - repaid;
  return {
    proceeds,
    gain,
    repaid,
    rest,
    // Kept as cash: assets change only by the gain or loss.
    kept: { income: gain - lost + (proceeds * opts.cashYieldPct) / 100, assetsOff: -gain },
    // Paid out: borrowings first, then certificates at their rate.
    paidOut: { income: gain - lost + (repaid * opts.borrowingRatePct + rest * opts.depositRatePct) / 100, assetsOff: proceeds - gain },
  };
}

/** New loans priced higher, volume unchanged: written evenly through the year, so half a year's income. */
export const loanRepricing = (newLoans: number, bp: number) => (newLoans * (bp / 10_000)) / 2;
