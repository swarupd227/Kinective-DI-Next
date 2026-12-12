// Liquidity and borrowing capacity: the on-balance-sheet liquidity ratios, a 30/90/180/365-day cash-flow
// ladder, contingent funding (FHLB, the Federal Reserve discount window, unpledged securities, the
// corporate credit union line, CLF access) and survival under share runoff. The cash flows are the IRR
// engine's, so the two reports agree. Collateral values use typical lendable values, stated as
// assumptions: the FHLB's and the Reserve Bank's own collateral rules and actual pledges set the real
// figures, so this is DI's estimate, like the IRR view.
import type { Pool } from '@dinext/tenant-db';
import { IrrService } from './irr.ts';
import { CollateralService } from './collateral.ts';

const rows = async <T>(pool: Pool, sql: string, params: unknown[] = []) => (await pool.query(sql, params))[0] as T[];

/** Board policy for the demo institution; an ALCO sets its own. */
export const LIQUIDITY_POLICY = { availableToSharesMinPct: 15, liquidToAssetsMinPct: 10, survivalMinDays: 30 };

/** A percentage to one place, or two when one place would round it onto its policy line (9.96% is not 10.0%). */
export const pctAgainst = (value: number, limit: number) => (value.toFixed(1) === limit.toFixed(1) && value !== limit ? `${value.toFixed(2)}%` : `${value.toFixed(1)}%`);

/** Lendable value of each kind of collateral, as a share of balance or fair value. */
const LENDABLE = { firstMortgage: 0.75, homeEquity: 0.6, auto: 0.7, consumer: 0.5, securities: 0.95 };
/** The FHLB lends up to about 20% of total assets, whatever the collateral. */
const FHLB_ASSET_CAP = 0.2;
/** The share of eligible loans actually listed with the FHLB as collateral. */
const FHLB_LISTED = 0.7;
const CORPORATE_LINE = 50_000_000;
const LADDER: [string, number, number][] = [['0–30 days', 0, 1], ['31–90 days', 1, 3], ['91–180 days', 3, 6], ['181–365 days', 6, 12]];
/** Of maturing certificates, the share that renews rather than leaves. */
const CERT_RENEWAL = 0.8;
/** Of unused credit lines, the share borrowers might draw within 30 days in a stress. */
export const COMMITMENT_DRAW_30D = 0.1;

const isoDay = (d: unknown) => (d instanceof Date ? d.toISOString() : String(d)).slice(0, 10);

/** Core money (savings and checking) stays when rates move; certificates and money market follow them. */
export type ShareGroup = 'Core' | 'Rate-sensitive' | 'IRA' | 'Other';
export const shareGroup = (category: string): ShareGroup => (/^(share savings|checking)$/i.test(category) ? 'Core' : /^(certificates|money market)$/i.test(category) ? 'Rate-sensitive' : /^ira$/i.test(category) ? 'IRA' : 'Other');

export class LiquidityService {
  constructor(
    private readonly pool: Pool,
    private readonly institutionType: 'credit_union' | 'bank' = 'credit_union',
  ) {}

  /**
   * A credit union's share mix: balances by account type now and a year ago, five quarter-ends of core
   * against rate-sensitive money, and for one type its branches (and, for certificates, what matures).
   */
  async shareMix(category?: string) {
    const [build] = await rows<{ d: unknown }>(this.pool, 'SELECT MAX(as_of_date) AS d FROM meta_build');
    if (!build?.d) return null;
    const asOf = isoDay(build.d);
    const hist = await rows<{ month_end: unknown; branch_id: number; category: string; balance: number; weighted: number }>(this.pool, 'SELECT month_end, branch_id, deposit_category AS category, balance, rate_weighted AS weighted FROM hist_deposit_month WHERE month_end <= ? ORDER BY month_end', [asOf]);
    const open = await rows<{ branch_id: number; branch: string; category: string; accounts: number; balance: number; weighted: number }>(
      this.pool,
      `SELECT d.branch_id, b.name AS branch, d.deposit_category AS category, COUNT(*) AS accounts, SUM(d.balance) AS balance, SUM(d.balance * d.rate) AS weighted
         FROM cdm_deposit_account d JOIN cdm_location b ON b.int_id = d.branch_id
        WHERE d.close_date IS NULL GROUP BY d.branch_id, b.name, d.deposit_category`,
    );
    if (!open.length) return null;
    const months = [...new Set(hist.map((h) => isoDay(h.month_end)))];
    const last = months.at(-1) ?? null;
    const ago = last ? (months[months.length - 13] ?? null) : null;
    const sum = <T>(list: T[], f: (x: T) => number) => list.reduce((s, x) => s + f(x), 0);
    const at = (month: string | null, where: (h: (typeof hist)[number]) => boolean) => sum(hist.filter((h) => isoDay(h.month_end) === month && where(h)), (h) => Number(h.balance));
    const total = sum(open, (r) => Number(r.balance));
    const agoTotal = at(ago, () => true);
    const types = [...new Set(open.map((r) => r.category))]
      .map((t) => {
        const ls = open.filter((r) => r.category === t);
        const balance = sum(ls, (r) => Number(r.balance));
        const before = ago ? at(ago, (h) => h.category === t) : null;
        return { type: t, group: shareGroup(t), accounts: sum(ls, (r) => Number(r.accounts)), balance, sharePct: (balance / total) * 100, ratePct: balance ? sum(ls, (r) => Number(r.weighted)) / balance : 0, yearAgo: before, yearAgoPct: before !== null && agoTotal ? (before / agoTotal) * 100 : null };
      })
      .sort((a, b) => b.balance - a.balance);
    const quarters = months.filter((m) => /-(03|06|09|12)-/.test(m)).slice(-5).map((m) => {
      const whole = at(m, () => true);
      const share = (g: ShareGroup) => (at(m, (h) => shareGroup(h.category) === g) / whole) * 100;
      return { end: m, total: whole, corePct: share('Core'), sensitivePct: share('Rate-sensitive'), iraPct: share('IRA'), certificates: at(m, (h) => h.category === 'Certificates'), ratePct: whole ? sum(hist.filter((h) => isoDay(h.month_end) === m), (h) => Number(h.weighted)) / whole : 0 };
    });
    const type = category ? types.find((t) => t.type === category) ?? null : null;
    const branches = type
      ? open
          .filter((r) => r.category === type.type)
          .map((r) => {
            const balance = Number(r.balance);
            const all = sum(open.filter((x) => x.branch_id === r.branch_id), (x) => Number(x.balance));
            const before = ago ? at(ago, (h) => h.category === type.type && Number(h.branch_id) === Number(r.branch_id)) : null;
            return { branch: r.branch, accounts: Number(r.accounts), balance, ofBranchPct: all ? (balance / all) * 100 : 0, ratePct: balance ? Number(r.weighted) / balance : 0, yearAgo: before };
          })
          .sort((a, b) => b.balance - a.balance)
      : [];
    const maturing = type?.type === 'Certificates'
      ? await rows<{ band: number; accounts: number; balance: number; weighted: number }>(
          this.pool,
          `SELECT CASE WHEN maturity_date <= DATE_ADD(?, INTERVAL 30 DAY) THEN 1 WHEN maturity_date <= DATE_ADD(?, INTERVAL 90 DAY) THEN 2 WHEN maturity_date <= DATE_ADD(?, INTERVAL 180 DAY) THEN 3 ELSE 4 END AS band,
                  COUNT(*) AS accounts, SUM(balance) AS balance, SUM(balance * rate) AS weighted
             FROM cdm_deposit_account WHERE close_date IS NULL AND deposit_category = 'Certificates' AND maturity_date >= ? AND maturity_date <= DATE_ADD(?, INTERVAL 365 DAY)
            GROUP BY band ORDER BY band`,
          [asOf, asOf, asOf, asOf, asOf],
        )
      : [];
    return { asOf, last, ago, total, agoTotal: ago ? agoTotal : null, types, quarters, type, branches, maturing: maturing.map((m) => ({ band: ['Next 30 days', '31 to 90 days', '91 to 180 days', '181 days to a year'][Number(m.band) - 1]!, accounts: Number(m.accounts), balance: Number(m.balance), ratePct: Number(m.balance) ? Number(m.weighted) / Number(m.balance) : 0 })) };
  }

  async analysis() {
    const irr = new IrrService(this.pool);
    const { asOf, positions, netWorth, totalAssets, fromCallReport } = await irr.positions();
    const cr = await rows<{ code: string; amount: number }>(this.pool, `SELECT code, amount FROM cr_value WHERE quarter_end = (SELECT MAX(quarter_end) FROM cr_value) AND code IN ('AS0009','AS0067','AS0073','NV0153','860C','018','025B','010','997')`).catch(() => []);
    const v = (code: string) => Number(cr.find((x) => x.code === code)?.amount ?? 0);
    const pos = (name: string) => positions.filter((p) => p.name === name);
    const bal = (name: string) => pos(name).reduce((s, p) => s + p.balance, 0);
    const assets = positions.filter((p) => p.side === 'asset');
    const shares = positions.filter((p) => p.side === 'liability' && p.name !== 'Borrowings').reduce((s, p) => s + p.balance, 0);
    const borrowings = bal('Borrowings');
    const loans = assets.filter((p) => !['Cash and overnight funds', 'Investments'].includes(p.name)).reduce((s, p) => s + p.balance, 0);
    const cash = bal('Cash and overnight funds');
    const investments = bal('Investments');
    // The 5300's Schedule B gives investments within a year; otherwise 21% of the portfolio is assumed.
    const invWithinYear = cr.length ? v('NV0153') : investments * 0.21;
    const A = totalAssets ?? assets.reduce((s, p) => s + p.balance, 0) * 1.04;
    const nw = netWorth ?? A * 0.1;

    // ---- on-balance-sheet liquidity ----
    const liquid = cash + invWithinYear;
    const certs = bal('Certificates');
    const moneyMarket = bal('Money market');
    const ratios = [
      { name: 'Liquid assets to total assets', value: (liquid / A) * 100, note: 'Cash and deposits plus investments maturing within a year.', limit: LIQUIDITY_POLICY.liquidToAssetsMinPct },
      { name: 'Liquid assets to shares and borrowings', value: (liquid / (shares + borrowings)) * 100, note: 'How much of the funding could be repaid from liquid assets.' },
      { name: 'Loan-to-share ratio', value: (loans / shares) * 100, note: 'Loans as a share of member shares; above about 90% leaves little room.' },
      { name: 'Borrowings to shares and net worth', value: (borrowings / (shares + nw)) * 100, note: 'Reliance on wholesale funding.' },
      { name: 'Certificates and money market to shares', value: ((certs + moneyMarket) / shares) * 100, note: 'The rate-sensitive share of funding, most likely to move with rates.' },
    ];

    // ---- cash-flow ladder: what comes in and goes out in each band ----
    const inflow = (from: number, to: number) => assets.filter((p) => p.name !== 'Cash and overnight funds').reduce((s, p) => s + p.flows(0).slice(from, to).reduce((a, b) => a + b, 0), 0);
    const outflow = (from: number, to: number) =>
      positions.filter((p) => p.side === 'liability').reduce((s, p) => {
        const f = p.flows(0).slice(from, to).reduce((a, b) => a + b, 0);
        // Most certificates renew at maturity; only the rest leaves.
        return s + (p.name === 'Certificates' ? f * (1 - CERT_RENEWAL) : f);
      }, 0);
    let running = cash;
    const ladder = LADDER.map(([label, from, to]) => {
      const i = inflow(from, to);
      const o = outflow(from, to);
      running += i - o;
      return { label, inflows: i, outflows: o, net: i - o, cumulative: running };
    });

    // ---- early warning (E2): liquid assets to total assets, month by month for six months, if the funding
    // that runs off isn't replaced and loan payments are lent out again: when it would cross the policy
    // minimum, and the FHLB draw that holds it there.
    const projection: { month: number; runoff: number; ratio: number; below: boolean; drawToPolicy: number }[] = [];
    let gone = 0;
    for (let mth = 1; mth <= 6; mth++) {
      gone += outflow(mth - 1, mth);
      const left = liquid - gone;
      const size = A - gone;
      const ratio = (left / size) * 100;
      const min = LIQUIDITY_POLICY.liquidToAssetsMinPct / 100;
      projection.push({ month: mth, runoff: gone, ratio, below: ratio < LIQUIDITY_POLICY.liquidToAssetsMinPct, drawToPolicy: Math.max(0, (min * size - left) / (1 - min)) });
    }

    // ---- contingent funding: borrowing capacity by source ----
    const [collateral] = await rows<Record<string, number>>(this.pool, `SELECT
        SUM(CASE WHEN loan_category IN ('Mortgage') AND days_delinquent < 60 THEN balance ELSE 0 END) AS mortgage,
        SUM(CASE WHEN loan_category IN ('HELOC') AND days_delinquent < 60 THEN balance ELSE 0 END) AS heloc,
        SUM(CASE WHEN loan_category IN ('Auto') AND days_delinquent < 30 THEN balance ELSE 0 END) AS auto,
        SUM(CASE WHEN loan_category IN ('Personal', 'Credit Card', 'Consumer') AND days_delinquent < 30 THEN balance ELSE 0 END) AS consumer,
        SUM(CASE WHEN loan_category IN ('Commercial Real Estate') AND days_delinquent < 60 THEN balance ELSE 0 END) AS cre
      FROM cdm_loan WHERE close_date IS NULL AND charge_off_date IS NULL`);
    const c = (k: string) => Number(collateral?.[k] ?? 0);
    const securities = cr.length ? v('AS0067') + v('AS0073') : investments;
    // Securities within a year are already counted as liquid; the rest can be pledged or sold.
    const pledgeableSecurities = Math.max(0, securities - invWithinYear);
    // The FHLB lends against eligible collateral (ESP phase 3's qualifying collateral, loan by loan); without
    // it, DI's estimate: performing loans at lendable values, with 70% of them listed.
    const qcr = await new CollateralService(this.pool).fhlb();
    const fhlbCollateral = qcr ? qcr.lendable : (c('mortgage') * LENDABLE.firstMortgage + c('heloc') * LENDABLE.homeEquity + c('cre') * 0.5) * FHLB_LISTED;
    const fhlbLimit = Math.min(fhlbCollateral, A * FHLB_ASSET_CAP);
    const fhlbAvailable = Math.max(0, fhlbLimit - borrowings);
    const discountWindow = c('auto') * LENDABLE.auto + c('consumer') * LENDABLE.consumer;
    const securitiesValue = pledgeableSecurities * LENDABLE.securities;
    const bank = this.institutionType === 'bank';
    const lineName = bank ? 'Correspondent bank line' : 'Corporate credit union line';
    const capacity = [
      qcr
        ? { source: 'FHLB advances', collateral: 'Eligible first mortgages, home equity and commercial real estate, loan by loan', collateralValue: qcr.eligible, lendable: fhlbLimit, used: borrowings, available: fhlbAvailable }
        : { source: 'FHLB advances', collateral: 'First mortgages, home equity and commercial real estate, current or under 60 days', collateralValue: c('mortgage') + c('heloc') + c('cre'), lendable: fhlbLimit, used: borrowings, available: fhlbAvailable },
      { source: 'Federal Reserve discount window', collateral: 'Auto and consumer loans under 30 days, if pledged', collateralValue: c('auto') + c('consumer'), lendable: discountWindow, used: 0, available: discountWindow },
      { source: 'Unpledged securities', collateral: 'Investments beyond a year, to pledge for repo or sell', collateralValue: pledgeableSecurities, lendable: securitiesValue, used: 0, available: securitiesValue },
      { source: bank ? 'Correspondent bank line' : 'Corporate credit union line', collateral: 'Committed line of credit', collateralValue: CORPORATE_LINE, lendable: CORPORATE_LINE, used: 0, available: CORPORATE_LINE },
    ];
    const contingent = capacity.reduce((s, x) => s + x.available, 0);
    const available = liquid + contingent;

    // ---- stress: shares leave within 30 days; sources are used in order of cost ----
    const stress = [10, 20, 30].map((pct) => {
      const runoff = shares * (pct / 100);
      const sources = [['Cash and investments within a year', liquid], ['Unpledged securities', securitiesValue], ['FHLB advances', fhlbAvailable], ['Federal Reserve discount window', discountWindow], [lineName, CORPORATE_LINE]] as [string, number][];
      let need = runoff;
      const used = sources.map(([name, amt]) => {
        const take = Math.min(amt, Math.max(0, need));
        need -= take;
        return { name, amount: take };
      });
      const covered = available >= runoff;
      // Spread evenly over 30 days, sources last this many days.
      const days = Math.min(365, Math.floor((available / runoff) * 30));
      return { pct, runoff, available, covered, shortfall: covered ? 0 : runoff - available, days, used: used.filter((u) => u.amount > 0), coverage: available / runoff };
    });

    // ---- unused credit lines: what borrowers could still draw (ESP phase 1's loan terms) ----
    // A need beside the stress test, not inside it, so the figures above stay as they were.
    const lines = await rows<{ loan_category: string; line_count: number; credit_limit: number; drawn: number }>(
      this.pool,
      `SELECT l.loan_category, COUNT(*) AS line_count, SUM(t.credit_limit) AS credit_limit, SUM(l.balance) AS drawn
         FROM cdm_loan l JOIN cdm_loan_terms t ON t.loan_id = l.loan_id
        WHERE l.close_date IS NULL AND l.charge_off_date IS NULL AND t.structure = 'Line'
        GROUP BY l.loan_category ORDER BY SUM(t.credit_limit) - SUM(l.balance) DESC`,
    ).catch(() => null);
    const commitments = lines?.length
      ? (() => {
          const byCategory = lines.map((r) => ({ category: r.loan_category, lines: Number(r.line_count), limit: Number(r.credit_limit), drawn: Number(r.drawn), unused: Math.max(0, Number(r.credit_limit) - Number(r.drawn)) }));
          const unused = byCategory.reduce((s, x) => s + x.unused, 0);
          const draw30 = unused * COMMITMENT_DRAW_30D;
          return { unused, limit: byCategory.reduce((s, x) => s + x.limit, 0), drawn: byCategory.reduce((s, x) => s + x.drawn, 0), draw30, draw30ToLiquid: liquid ? (draw30 / liquid) * 100 : 0, byCategory };
        })()
      : null;

    return {
      asOf,
      fromCallReport,
      commitments,
      totalAssets: A,
      shares,
      borrowings,
      liquid,
      contingent,
      available,
      availableToShares: (available / shares) * 100,
      ratios,
      ladder,
      projection,
      capacity,
      stress,
      policy: LIQUIDITY_POLICY,
      clf: bank ? null : 'Access through the corporate credit union (agent membership); not drawn.',
      assumptions: [
        ['Liquid assets', cr.length ? 'Cash and deposits (5300 AS0009) plus investments maturing within a year (Schedule B, NV0153).' : fromCallReport ? 'Cash and balances due (Call Report RC 0081, 0071), plus 21% of securities (RC-B) assumed to mature within a year.' : 'Cash, plus 21% of investments assumed to mature within a year.'],
        ['Cash-flow ladder', `Loan payments and prepayments and investment maturities as in the IRR model; ${Math.round(CERT_RENEWAL * 100)}% of maturing certificates renew; non-maturity shares run off at the IRR model's decay rates.`],
        qcr
          ? ['FHLB lendable values', `Eligible loans only, loan by loan from DI’s qualifying collateral report (not 60+ days late, classified, to an insider, bought into, over the LTV limit or missing documents): first mortgages ${LENDABLE.firstMortgage * 100}%, home equity ${LENDABLE.homeEquity * 100}%, commercial real estate 50% of balance; capped at ${FHLB_ASSET_CAP * 100}% of total assets, less advances outstanding.`]
          : ['FHLB lendable values', `First mortgages ${LENDABLE.firstMortgage * 100}%, home equity ${LENDABLE.homeEquity * 100}%, commercial real estate 50% of balance, performing loans only, with ${FHLB_LISTED * 100}% of eligible loans listed as collateral; capped at ${FHLB_ASSET_CAP * 100}% of total assets, less advances outstanding.`],
        ['Discount window', `Auto loans ${LENDABLE.auto * 100}%, consumer loans and cards ${LENDABLE.consumer * 100}%, under 30 days past due, assuming they are pledged under a borrower-in-custody arrangement.`],
        ['Securities', `Investments beyond a year at ${LENDABLE.securities * 100}% of value, for repo or sale.`],
        [bank ? 'Correspondent line' : 'Corporate line and CLF', bank ? `A committed $${CORPORATE_LINE / 1e6}M correspondent bank line.` : `A committed $${CORPORATE_LINE / 1e6}M corporate line; CLF access through the corporate credit union, not counted as capacity.`],
        ['Stress', `Shares leave evenly over 30 days; sources are used in order: liquid assets, securities, FHLB, discount window, then the ${bank ? 'correspondent' : 'corporate'} line.`],
        ['Unused credit lines', `Limits less balances on open lines of credit, home equity lines and credit cards; ${COMMITMENT_DRAW_30D * 100}% assumed drawn within 30 days in a stress, shown beside the share-runoff test rather than in it.`],
        ['Model of record', 'DI’s estimate from core data. Collateral rules and actual pledges with the FHLB and the Reserve Bank set the real capacity.'],
      ] as [string, string][],
    };
  }
}
