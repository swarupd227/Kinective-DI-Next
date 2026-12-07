// The ALCO package: what an asset-liability committee reviews each month, built on the same IRR and
// liquidity engines as their pages. Policy compliance first (every board limit with the actual figure
// and whether it is met), then earnings (yields, cost of funds, spread, NIM), capital, funding (the
// deposit mix, rates paid and the certificate maturity ladder) and the loan book (mix, yields, growth
// and concentration). Figures the core data can't give exactly (a bank's regulatory capital, risk
// weights) are DI's estimates and say so.
import type { Pool } from '@dinext/tenant-db';
import { IRR_LIMITS, IrrService } from './irr.ts';
import { LIQUIDITY_POLICY, LiquidityService } from './liquidity.ts';

const rows = async <T>(pool: Pool, sql: string, params: unknown[] = []) => (await pool.query(sql, params))[0] as T[];
const day = (v: unknown) => String(v instanceof Date ? v.toISOString() : v).slice(0, 10);

/** Board policy beyond rate risk and liquidity, for the demo institutions; an ALCO sets its own. */
export const ALCO_POLICY = {
  loanToShareMaxPct: 90,
  borrowingsMaxPct: 15,
  /** Credit union: well capitalized at 7% net worth; the board's floor is higher. */
  netWorthMinPct: 7,
  /** Bank: well capitalized at 5% leverage and 10% total risk-based capital. */
  leverageMinPct: 5,
  totalCapitalMinPct: 10,
  /** Bank: commercial real estate over 300% of capital draws supervisory attention. Credit union: business loans over 1.75 times net worth. */
  creToCapitalMaxPct: 300,
  businessLoansToNetWorthMax: 1.75,
};
/** Standard risk weights by position, for an estimate of risk-based capital. */
const RISK_WEIGHT: [RegExp, number][] = [
  [/cash/i, 0],
  [/investment/i, 0.2],
  [/first mortgage/i, 0.5],
  [/./, 1],
];

export type PolicyStatus = 'Within' | 'Watch' | 'Breach';
export interface PolicyLine {
  area: string;
  measure: string;
  policy: string;
  actual: string;
  status: PolicyStatus;
  /** The limit in a phrase, for the pack's summary: "NEV at +400 bp is −38.2% (limit −30%)". */
  brief: string;
  /** How close to the limit, 0 (far) to 1 (at it), for ordering the closest first. */
  closeness: number;
}

/** At or past the limit is a breach; within a tenth of it (relative) is worth watching. */
const judge = (actual: number, limit: number, kind: 'min' | 'max'): { status: PolicyStatus; closeness: number } => {
  const ok = kind === 'min' ? actual >= limit : actual <= limit;
  const closeness = kind === 'min' ? (limit > 0 ? limit / Math.max(actual, 1e-9) : 0) : actual / limit;
  return { status: !ok ? 'Breach' : closeness >= 0.9 ? 'Watch' : 'Within', closeness: Math.min(closeness, 2) };
};
const p1 = (n: number) => `${n.toFixed(1)}%`;
const signed = (n: number) => `${n >= 0 ? '+' : '−'}${Math.abs(n).toFixed(1)}%`;

export class AlcoService {
  constructor(
    private readonly pool: Pool,
    private readonly institutionType: 'credit_union' | 'bank' = 'credit_union',
  ) {}

  /**
   * Deposit pricing through the rate cycle: each product's rate paid at the month before the market
   * first moved and now, against the federal funds rate over the same months, and so its deposit beta
   * (how much of the market's move it passed on). With the yield on the last three months' new loans
   * against the book's, by loan type.
   */
  async pricing() {
    const ff = await rows<{ me: unknown; ff: number }>(this.pool, 'SELECT month_end AS me, fed_funds AS ff FROM mkt_rate_month ORDER BY month_end').catch(() => []);
    if (ff.length < 2) return null;
    const day = (v: unknown) => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
    const path = ff.map((r) => ({ me: day(r.me), ff: Number(r.ff) }));
    const last = path[path.length - 1]!;
    // The cycle starts at the last month-end before the market first moved.
    const firstMove = path.findIndex((p, i) => i > 0 && Math.abs(p.ff - path[i - 1]!.ff) >= 0.1);
    const start = path[Math.max(0, firstMove - 1)]!;
    const dep = await rows<{ me: unknown; category: string; bal: number; rw: number }>(this.pool, 'SELECT month_end AS me, deposit_category AS category, SUM(balance) AS bal, SUM(rate_weighted) AS rw FROM hist_deposit_month WHERE month_end IN (?, ?) GROUP BY month_end, deposit_category', [start.me, last.me]);
    const at = (me: string, cat?: string) => {
      const rs = dep.filter((r) => day(r.me) === me && (!cat || r.category === cat));
      const bal = rs.reduce((s, r) => s + Number(r.bal), 0);
      return { bal, rate: bal ? rs.reduce((s, r) => s + Number(r.rw), 0) / bal : 0 };
    };
    const marketMove = last.ff - start.ff;
    const beta = (then: number, now: number) => (Math.abs(marketMove) >= 0.05 ? (now - then) / marketMove : null);
    const categories = [...new Set(dep.map((r) => r.category))];
    const products = categories
      .map((c) => {
        const then = at(start.me, c);
        const now = at(last.me, c);
        return { category: c, balance: now.bal, balanceThen: then.bal, rateThen: then.rate, rateNow: now.rate, changeBp: Math.round((now.rate - then.rate) * 100), beta: beta(then.rate, now.rate) };
      })
      .sort((a, b) => b.balance - a.balance);
    const t0 = at(start.me);
    const t1 = at(last.me);
    // Repricing holds today's mix: what each product's rate change alone did. The rest is the mix moving.
    const repricing = t1.bal ? products.reduce((x, p) => x + (p.balance / t1.bal) * (p.rateNow - p.rateThen), 0) : 0;
    const total = { rateThen: t0.rate, rateNow: t1.rate, changeBp: Math.round((t1.rate - t0.rate) * 100), beta: beta(t0.rate, t1.rate), repricingBp: Math.round(repricing * 100), repricingBeta: Math.abs(marketMove) >= 0.05 ? repricing / marketMove : null, mixBp: Math.round((t1.rate - t0.rate - repricing) * 100) };
    // New production: the last three complete months, against the open book.
    const fresh = await rows<{ category: string; amt: number; rw: number }>(this.pool, 'SELECT loan_category AS category, SUM(new_loan_amount) AS amt, SUM(new_rate_weighted) AS rw FROM hist_loan_month WHERE month_end > DATE_SUB(?, INTERVAL 3 MONTH) GROUP BY loan_category', [last.me]);
    const book = await rows<{ category: string; bal: number; rw: number }>(this.pool, 'SELECT loan_category AS category, SUM(balance) AS bal, SUM(rate * balance) AS rw FROM cdm_loan WHERE close_date IS NULL AND charge_off_date IS NULL GROUP BY loan_category');
    const loans = book
      .map((b) => {
        const f = fresh.find((x) => x.category === b.category);
        const newYield = f && Number(f.amt) ? Number(f.rw) / Number(f.amt) : null;
        const bookYield = Number(b.bal) ? Number(b.rw) / Number(b.bal) : 0;
        return { category: b.category, newAmount: f ? Number(f.amt) : 0, newYield, bookYield, spreadBp: newYield === null ? null : Math.round((newYield - bookYield) * 100) };
      })
      .sort((a, b) => b.newAmount - a.newAmount);
    const newAmt = loans.reduce((s, l) => s + l.newAmount, 0);
    const newAll = newAmt ? loans.reduce((s, l) => s + (l.newYield ?? 0) * l.newAmount, 0) / newAmt : null;
    const bookBal = book.reduce((s, b) => s + Number(b.bal), 0);
    const bookAll = bookBal ? book.reduce((s, b) => s + Number(b.rw), 0) / bookBal : 0;
    // Like for like: each type's new loans against its own book, weighted by what was made.
    const likeForLikeBp = newAmt ? Math.round(loans.reduce((x, l) => x + (l.spreadBp ?? 0) * l.newAmount, 0) / newAmt) : null;
    return { start: start.me, end: last.me, fedFundsThen: start.ff, fedFundsNow: last.ff, marketMoveBp: Math.round(marketMove * 100), products, total, loans, newYield: newAll, bookYield: bookAll, newAmount: newAmt, likeForLikeBp };
  }

  async analysis() {
    const bank = this.institutionType === 'bank';
    const irrSvc = new IrrService(this.pool);
    const [irr, liq, pos] = await Promise.all([irrSvc.analysis(), new LiquidityService(this.pool, this.institutionType).analysis(), irrSvc.positions()]);
    const assets = pos.positions.filter((p) => p.side === 'asset');
    const liabilities = pos.positions.filter((p) => p.side === 'liability');
    const sum = (ps: typeof assets) => ps.reduce((s, p) => s + p.balance, 0);
    const income = (ps: typeof assets) => ps.reduce((s, p) => s + p.balance * p.rate, 0);
    const earning = sum(assets);
    const funding = sum(liabilities);
    const totalAssets = irr.totalAssets;

    // ---- earnings, annualized on today's balances and rates ----
    const yieldPct = (income(assets) / earning) * 100;
    const costPct = (income(liabilities) / funding) * 100;
    const nimPct = ((income(assets) - income(liabilities)) / earning) * 100;
    const earnings = {
      yieldPct,
      costPct,
      spreadPct: yieldPct - costPct,
      nimPct,
      nii: irr.base.nii,
      lines: [...assets, ...liabilities].map((p) => ({ name: p.name, side: p.side, balance: p.balance, ratePct: p.rate * 100, annual: p.balance * p.rate })),
    };

    // ---- capital ----
    const equity = pos.netWorth ?? totalAssets - funding;
    // A bank's reported capital, from the latest FFIEC Call Report (RC-R Part I) when one is on file.
    const ff = bank ? await rows<{ code: string; amount: number }>(this.pool, `SELECT code, amount FROM cr_value WHERE quarter_end = (SELECT MAX(quarter_end) FROM cr_value) AND code IN ('RCON8274', 'RCONA224', 'RCON7204', 'RCON3123', 'RCONF159', 'RCON1460', 'RCONF161')`).catch(() => []) : [];
    const fv = (code: string) => Number(ff.find((x) => x.code === code)?.amount ?? 0);
    const reported = ff.length > 0;
    const rwa = assets.reduce((s, p) => s + p.balance * (RISK_WEIGHT.find(([re]) => re.test(p.name))![1]), 0) + Math.max(0, totalAssets - earning);
    const capital = bank && reported
      ? {
          basis: 'From the latest FFIEC 051 Call Report: RC-R Part I, with the community bank leverage ratio elected (8% required from July 1, 2026).',
          equity,
          lines: [{ name: 'Tier 1 leverage ratio (CBLR)', value: fv('RCON7204'), limit: 8 }],
        }
      : bank
      ? {
          basis: 'Estimated from the balance sheet DI holds: equity is assets less deposits and borrowings, with standard risk weights. The FFIEC Call Report (RC-R) gives the reported ratios.',
          equity,
          lines: [
            { name: 'Tier 1 leverage ratio (estimate)', value: (equity / totalAssets) * 100, limit: ALCO_POLICY.leverageMinPct },
            { name: 'Total risk-based capital ratio (estimate)', value: ((equity * 1.08) / rwa) * 100, limit: ALCO_POLICY.totalCapitalMinPct },
          ],
        }
      : {
          basis: 'Net worth from the 5300 (account 997) over total assets (010); the risk-based ratio is DI’s estimate at standard risk weights.',
          equity,
          lines: [
            { name: 'Net worth ratio', value: (equity / totalAssets) * 100, limit: ALCO_POLICY.netWorthMinPct },
            { name: 'Risk-based net worth (estimate)', value: (equity / rwa) * 100, limit: 10 },
          ],
        };

    // ---- funding: the deposit mix, rates paid, and certificates by when they mature ----
    const [build] = await rows<{ d: unknown }>(this.pool, 'SELECT MAX(as_of_date) AS d FROM meta_build');
    const asOf = day(build?.d ?? pos.asOf);
    const mix = await rows<{ c: string; b: number; r: number; n: number }>(this.pool, 'SELECT deposit_category AS c, SUM(balance) AS b, SUM(balance * rate) / NULLIF(SUM(balance), 0) AS r, COUNT(*) AS n FROM cdm_deposit_account WHERE close_date IS NULL GROUP BY deposit_category ORDER BY b DESC');
    const deposits = mix.reduce((s, m) => s + Number(m.b), 0);
    const ladder = await rows<{ band: string; b: number; r: number; n: number }>(
      this.pool,
      `SELECT CASE WHEN maturity_date < DATE_ADD(?, INTERVAL 90 DAY) THEN '0–89 days' WHEN maturity_date < DATE_ADD(?, INTERVAL 180 DAY) THEN '90–179 days' WHEN maturity_date < DATE_ADD(?, INTERVAL 365 DAY) THEN '180–364 days' ELSE 'Over a year' END AS band,
         SUM(balance) AS b, SUM(balance * rate) / NULLIF(SUM(balance), 0) AS r, COUNT(*) AS n
       FROM cdm_deposit_account WHERE close_date IS NULL AND deposit_category LIKE 'Certificate%' AND maturity_date >= ? GROUP BY band`,
      [asOf, asOf, asOf, asOf],
    );
    const BANDS = ['0–89 days', '90–179 days', '180–364 days', 'Over a year'];
    const certs = ladder.reduce((s, l) => s + Number(l.b), 0);
    const fundingView = {
      deposits,
      costOfDepositsPct: mix.reduce((s, m) => s + Number(m.b) * Number(m.r), 0) / deposits,
      mix: mix.map((m) => ({ category: m.c, balance: Number(m.b), sharePct: (Number(m.b) / deposits) * 100, ratePct: Number(m.r), accounts: Number(m.n) })),
      ladder: BANDS.map((band) => ladder.find((l) => l.band === band)).filter((l): l is NonNullable<typeof l> => !!l).map((l) => ({ band: l.band, balance: Number(l.b), sharePct: certs ? (Number(l.b) / certs) * 100 : 0, ratePct: Number(l.r), count: Number(l.n) })),
      rateSensitivePct: (mix.filter((m) => /certif|money market/i.test(m.c)).reduce((s, m) => s + Number(m.b), 0) / deposits) * 100,
    };

    // ---- loans: mix, yields, growth over 12 months and 60+ delinquency ----
    const book = await rows<{ c: string; b: number; r: number; n: number; d60: number }>(this.pool, 'SELECT loan_category AS c, SUM(balance) AS b, SUM(balance * rate) / NULLIF(SUM(balance), 0) AS r, COUNT(*) AS n, SUM(CASE WHEN days_delinquent >= 60 THEN balance ELSE 0 END) AS d60 FROM cdm_loan WHERE close_date IS NULL AND charge_off_date IS NULL GROUP BY loan_category ORDER BY b DESC');
    const growth = await rows<{ c: string; now_b: number; then_b: number | null }>(
      this.pool,
      `SELECT loan_category AS c, SUM(CASE WHEN month_end = (SELECT MAX(month_end) FROM hist_loan_month) THEN balance ELSE 0 END) AS now_b,
         SUM(CASE WHEN month_end = LAST_DAY(DATE_SUB((SELECT MAX(month_end) FROM hist_loan_month), INTERVAL 12 MONTH)) THEN balance ELSE 0 END) AS then_b
       FROM hist_loan_month GROUP BY loan_category`,
    );
    const loanTotal = book.reduce((s, l) => s + Number(l.b), 0);
    const cre = book.filter((l) => /commercial real estate/i.test(l.c)).reduce((s, l) => s + Number(l.b), 0);
    const business = book.filter((l) => /commercial|business/i.test(l.c)).reduce((s, l) => s + Number(l.b), 0);
    const loans = {
      total: loanTotal,
      yieldPct: book.reduce((s, l) => s + Number(l.b) * Number(l.r), 0) / loanTotal,
      lines: book.map((l) => {
        const g = growth.find((x) => x.c === l.c);
        return { category: l.c, balance: Number(l.b), sharePct: (Number(l.b) / loanTotal) * 100, ratePct: Number(l.r), growthPct: g && Number(g.then_b) ? ((Number(g.now_b) - Number(g.then_b)) / Number(g.then_b)) * 100 : null, dq60Pct: Number(l.b) ? (Number(l.d60) / Number(l.b)) * 100 : 0 };
      }),
      // The interagency guidance: non-owner-occupied CRE over Tier 1 capital plus the allowance, from the Call Report.
      concentration: bank && reported
        ? { name: 'Non-owner-occupied CRE to capital', value: ((fv('RCONF159') + fv('RCON1460') + fv('RCONF161')) / (fv('RCON8274') + fv('RCON3123'))) * 100, limit: ALCO_POLICY.creToCapitalMaxPct, unit: '%' as const }
        : bank
        ? { name: 'Commercial real estate to capital', value: (cre / (equity * 1.08)) * 100, limit: ALCO_POLICY.creToCapitalMaxPct, unit: '%' as const }
        : { name: 'Business loans to net worth', value: business / equity, limit: ALCO_POLICY.businessLoansToNetWorthMax, unit: '×' as const },
    };

    // ---- policy compliance: every limit, actual and status ----
    const worst = <K extends 'niiPct' | 'nevPct' | 'nevRatio'>(k: K) => [...irr.scenarios].filter((s) => s.shockBp !== 0).sort((a, b) => a[k] - b[k])[0]!;
    const niiWorst = worst('niiPct');
    const nevWorst = worst('nevPct');
    const ratioWorst = worst('nevRatio');
    const shock = (bp: number) => `${bp > 0 ? '+' : ''}${bp} bp`;
    const la = liq.ratios[0]!.value;
    const lts = liq.ratios[2]!.value;
    const borrow = liq.ratios[3]!.value;
    const s20 = liq.stress.find((s) => s.pct === 20)!;
    const word = bank ? 'deposits' : 'shares';
    const line = (area: string, measure: string, policy: string, actual: string, j: { status: PolicyStatus; closeness: number }, brief: string): PolicyLine => ({ area, measure, policy, actual, brief, ...j });
    // A bank sets a limit for each shock: the line is the shock that uses most of its limit.
    const closest = (k: 'niiPct' | 'nevPct', lim: 'niiLimitPct' | 'nevLimitPct') => [...irr.scenarios].filter((s) => s.shockBp !== 0).sort((a, b) => b[k] / b[lim] - a[k] / a[lim]).at(-1)!;
    const irrLines: PolicyLine[] = bank
      ? (() => {
          const n = closest('niiPct', 'niiLimitPct');
          const e = closest('nevPct', 'nevLimitPct');
          return [
            line('Interest rate risk', `Net interest income, closest to its limit (${shock(n.shockBp)})`, `No worse than −${n.niiLimitPct}% at ±${Math.abs(n.shockBp)} bp`, signed(n.niiPct), judge(-n.niiPct, n.niiLimitPct, 'max'), `net interest income at ${shock(n.shockBp)} is ${signed(n.niiPct)} (limit −${n.niiLimitPct}%)`),
            line('Interest rate risk', `EVE, closest to its limit (${shock(e.shockBp)})`, `No worse than −${e.nevLimitPct}% at ±${Math.abs(e.shockBp)} bp`, signed(e.nevPct), judge(-e.nevPct, e.nevLimitPct, 'max'), `EVE at ${shock(e.shockBp)} is ${signed(e.nevPct)} (limit −${e.nevLimitPct}%)`),
          ];
        })()
      : [
          line('Interest rate risk', `Net interest income, worst shock (${shock(niiWorst.shockBp)})`, `No worse than −${IRR_LIMITS.niiDeclinePct}%`, signed(niiWorst.niiPct), judge(-niiWorst.niiPct, IRR_LIMITS.niiDeclinePct, 'max'), `net interest income at ${shock(niiWorst.shockBp)} is ${signed(niiWorst.niiPct)} (limit −${IRR_LIMITS.niiDeclinePct}%)`),
          line('Interest rate risk', `NEV, worst shock (${shock(nevWorst.shockBp)})`, `No worse than −${IRR_LIMITS.nevDeclinePct}%`, signed(nevWorst.nevPct), judge(-nevWorst.nevPct, IRR_LIMITS.nevDeclinePct, 'max'), `NEV at ${shock(nevWorst.shockBp)} is ${signed(nevWorst.nevPct)} (limit −${IRR_LIMITS.nevDeclinePct}%)`),
          line('Interest rate risk', `NEV ratio, lowest (${shock(ratioWorst.shockBp)})`, `At least ${IRR_LIMITS.nevRatioMinPct}%`, p1(ratioWorst.nevRatio), judge(ratioWorst.nevRatio, IRR_LIMITS.nevRatioMinPct, 'min'), `the NEV ratio at ${shock(ratioWorst.shockBp)} is ${p1(ratioWorst.nevRatio)} (minimum ${IRR_LIMITS.nevRatioMinPct}%)`),
        ];
    const policy: PolicyLine[] = [
      ...irrLines,
      line('Liquidity', 'Liquid assets to total assets', `At least ${LIQUIDITY_POLICY.liquidToAssetsMinPct}%`, la.toFixed(1) === LIQUIDITY_POLICY.liquidToAssetsMinPct.toFixed(1) ? `${la.toFixed(2)}%` : p1(la), judge(la, LIQUIDITY_POLICY.liquidToAssetsMinPct, 'min'), `liquid assets are ${la.toFixed(1) === LIQUIDITY_POLICY.liquidToAssetsMinPct.toFixed(1) ? la.toFixed(2) : la.toFixed(1)}% of total assets (minimum ${LIQUIDITY_POLICY.liquidToAssetsMinPct}%)`),
      line('Liquidity', `Available liquidity to ${word}`, `At least ${LIQUIDITY_POLICY.availableToSharesMinPct}%`, p1(liq.availableToShares), judge(liq.availableToShares, LIQUIDITY_POLICY.availableToSharesMinPct, 'min'), `available liquidity is ${p1(liq.availableToShares)} of ${word} (minimum ${LIQUIDITY_POLICY.availableToSharesMinPct}%)`),
      line('Liquidity', `Days covered if 20% of ${word} leave in 30 days`, `At least ${LIQUIDITY_POLICY.survivalMinDays} days`, `${s20.days} days`, judge(s20.days, LIQUIDITY_POLICY.survivalMinDays, 'min'), `a 20% run is covered for ${s20.days} days (minimum ${LIQUIDITY_POLICY.survivalMinDays})`),
      line('Liquidity', bank ? 'Loan-to-deposit ratio' : 'Loan-to-share ratio', `No more than ${ALCO_POLICY.loanToShareMaxPct}%`, p1(lts), judge(lts, ALCO_POLICY.loanToShareMaxPct, 'max'), `${bank ? 'loan-to-deposit' : 'loan-to-share'} is ${p1(lts)} (maximum ${ALCO_POLICY.loanToShareMaxPct}%)`),
      line('Liquidity', `Borrowings to ${word} and ${bank ? 'equity' : 'net worth'}`, `No more than ${ALCO_POLICY.borrowingsMaxPct}%`, p1(borrow), judge(borrow, ALCO_POLICY.borrowingsMaxPct, 'max'), `borrowings are ${p1(borrow)} of ${word} and ${bank ? 'equity' : 'net worth'} (maximum ${ALCO_POLICY.borrowingsMaxPct}%)`),
      ...capital.lines.map((c) => line('Capital', c.name, `At least ${c.limit}%`, p1(c.value), judge(c.value, c.limit, 'min'), `the ${c.name.replace(/ \(estimate\)$/, '').toLowerCase()} is ${p1(c.value)} (minimum ${c.limit}%)`)),
      line('Concentration', loans.concentration.name, loans.concentration.unit === '%' ? `No more than ${loans.concentration.limit}%` : `No more than ${loans.concentration.limit}×`, loans.concentration.unit === '%' ? `${Math.round(loans.concentration.value)}%` : `${loans.concentration.value.toFixed(2)}×`, judge(loans.concentration.value, loans.concentration.limit, 'max'), bank ? `commercial real estate is ${Math.round(loans.concentration.value)}% of capital (limit ${loans.concentration.limit}%)` : `business loans are ${loans.concentration.value.toFixed(2)} times net worth (limit ${loans.concentration.limit}×)`),
    ];
    const breaches = policy.filter((p) => p.status === 'Breach');
    const watch = policy.filter((p) => p.status === 'Watch');
    const irrBreach = irr.scenarios.filter((s) => !s.withinLimits);
    const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);
    const headline = breaches.length
      ? `${breaches.length} of ${policy.length} policy limits ${breaches.length === 1 ? 'is' : 'are'} breached. ${cap(breaches.map((b) => b.brief).join('; '))}.${watch.length ? ` Close to a limit: ${watch.map((w) => w.brief).join('; ')}.` : ''}`
      : `All ${policy.length} policy limits are met.${watch.length ? ` Closest: ${watch.map((w) => w.brief).join('; ')}.` : ''}`;

    return { asOf, bank, policy, breaches, watch, headline, irrBreachShocks: irrBreach.map((s) => s.shockBp), earnings, capital, funding: fundingView, loans, irr, liq, totalAssets };
  }
}

/** What replacing a lost deposit costs: wholesale funding at the federal funds rate plus this spread, in percent. DI's assumption, stated wherever it is used. */
export const REPLACEMENT_SPREAD_PCT = 0.25;

/**
 * Which deposit rates to change (E6), or what a given cut would do (D5): each product against the rate
 * the institution's own deposit beta says it would pay now, the NII a cut gains in a year, and the
 * break-even runoff, the share of the balance that could leave (replaced at wholesale cost) before the
 * cut stops paying. A cut of 0 means the product already pays at or under its beta.
 */
export function depositRateMoves(pr: NonNullable<Awaited<ReturnType<AlcoService['pricing']>>>, opts: { category?: string; cutBp?: number } = {}) {
  const beta = pr.total.repricingBeta ?? pr.total.beta;
  const replacement = pr.fedFundsNow + REPLACEMENT_SPREAD_PCT;
  const want = opts.category?.toLowerCase().replace(/s$/, '');
  const moves = pr.products
    .filter((p) => p.balance > 0 && (!want || p.category.toLowerCase().includes(want)))
    .map((p) => {
      // A rate is never below zero, whatever the beta says.
      const implied = beta === null ? null : Math.max(0, p.rateThen + beta * (pr.marketMoveBp / 100));
      const excessBp = implied === null ? 0 : Math.round((p.rateNow - implied) * 100);
      const cutBp = Math.max(0, Math.min(opts.cutBp ?? excessBp, Math.round(p.rateNow * 100)));
      const newRate = p.rateNow - cutBp / 100;
      const gain = (p.balance * cutBp) / 10_000;
      const perLeaver = Math.max(0.01, replacement - newRate);
      const breakEven = cutBp ? cutBp / 100 / (cutBp / 100 + perLeaver) : 0;
      return { category: p.category, balance: p.balance, rateNow: p.rateNow, implied, excessBp, cutBp, newRate, niiGain: Math.round(gain), breakEvenPct: Math.round(breakEven * 1000) / 10, breakEvenDollars: Math.round(p.balance * breakEven) };
    })
    .sort((a, b) => b.niiGain - a.niiGain);
  return { beta, marketMoveBp: pr.marketMoveBp, replacementPct: replacement, moves };
}