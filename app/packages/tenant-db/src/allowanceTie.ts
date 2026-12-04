// A credit union's allowance rolls forward: where it started, plus the credit loss expense on loans, less
// net charge-offs, is where it ends. The demo's provision was set from charge-offs alone, so it didn't.
// These work out the expense (IS0011) that ties each filing to the one before. The allowance stays as
// filed, and compensation takes the other side, so net income and net worth don't move.

export interface AllowanceQuarter {
  /** The quarter end, YYYY-MM-DD, oldest first. */
  end: string;
  allowance: number;
  chargeOffsYtd: number;
  recoveriesYtd: number;
  /** Credit loss expense on loans and leases, year to date (IS0011). */
  loanExpenseYtd: number;
}

/**
 * Each quarter's loan credit loss expense year to date, tied to the allowance. The first quarter on
 * file has nothing before it to roll from, so it keeps what it filed.
 */
export function tiedLoanExpense(quarters: AllowanceQuarter[]): number[] {
  const out: number[] = [];
  for (const [i, q] of quarters.entries()) {
    const p = quarters[i - 1];
    if (!p) {
      out.push(q.loanExpenseYtd);
      continue;
    }
    // A new year starts its year to date again.
    const same = p.end.slice(0, 4) === q.end.slice(0, 4);
    const net = q.chargeOffsYtd - q.recoveriesYtd - (same ? p.chargeOffsYtd - p.recoveriesYtd : 0);
    out.push(Math.round(((same ? out[i - 1]! : 0) + q.allowance - p.allowance + net) * 100) / 100);
  }
  return out;
}
