// A credit union's net worth is the earnings it has kept: it changes from one quarter to the next by
// that quarter's net income. The demo's earlier quarters are worked back from the one being filed, so
// the 5300's net worth, its income statement and its ratio tell one story. Total assets don't change:
// the difference sits in accounts payable and accrued expenses.

export interface TieQuarter {
  end: string;
  netWorth: number;
  /** Net income, year to date, as account 661A reports it. */
  incomeYtd: number;
}

/** Each quarter's net worth, oldest first, so every change equals that quarter's net income. The last stays. */
export function tiedNetWorth(quarters: TieQuarter[]) {
  const tied = quarters.map((x) => x.netWorth);
  for (let i = quarters.length - 2; i >= 0; i -= 1) {
    const next = quarters[i + 1]!;
    // Year to date starts again each January.
    const sameYear = quarters[i]!.end.slice(0, 4) === next.end.slice(0, 4);
    tied[i] = tied[i + 1]! - (next.incomeYtd - (sameYear ? quarters[i]!.incomeYtd : 0));
  }
  return tied;
}

/** The lines that move with net worth, by how much: undivided earnings follow it, the balancing liability takes the rest. */
export const TIE_LINES: [code: string, sign: 1 | -1][] = [['997', 1], ['940', 1], ['825', -1], ['LI0069', -1]];

export const netWorthRatio = (netWorth: number, assets: number) => Math.round((netWorth / assets) * 10_000) / 100;
