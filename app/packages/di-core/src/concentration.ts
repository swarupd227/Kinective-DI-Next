// Concentration risk for a bank: commercial real estate against the 2006 interagency guidance (from the
// Call Report), then what the guidance asks a bank to watch beyond it: property types (office above all
// now), geography, industry and single relationships, each against the board's limits, with the office
// loans that balloon soon and what a fall in property values would leave uncovered. Limits are expressed
// as a share of tier 1 capital plus the allowance, the guidance's own base.
import type { Pool } from '@dinext/tenant-db';
import { IrrService } from './irr.ts';

const rows = async <T>(pool: Pool, sql: string, params: unknown[] = []) => (await pool.query(sql, params))[0] as T[];
const day = (d: unknown) => (d instanceof Date ? d.toISOString() : String(d)).slice(0, 10);

/** The board's concentration limits for the demo bank, percent of tier 1 capital plus the allowance; a bank sets its own. */
export const CONCENTRATION_LIMITS = {
  /** The interagency guidance's thresholds. */
  creGuidancePct: 300,
  constructionGuidancePct: 100,
  growthGuidancePct: 50,
  property: { Office: 50, Retail: 40, Hotel: 20, Multifamily: 75, 'Industrial and warehouse': 40, 'Construction and land': 75 } as Record<string, number>,
  industryPct: 40,
  outOfMarketPctOfLoans: 5,
  largestCountyPctOfLoans: 60,
  /** The legal lending limit to one borrower: 15% of capital and surplus, here tier 1 plus the allowance. */
  legalLendingPct: 15,
  /** The bank's house limit, below the legal one. */
  houseLimitPct: 10,
};
/** A limit is close at this share of it. */
export const CONCENTRATION_WATCH = 0.85;
/** Property value falls in the stress: office has fallen furthest since 2022. */
export const CONCENTRATION_STRESS: Record<string, number> = { Office: 35, Retail: 20, Hotel: 25, Multifamily: 15, 'Industrial and warehouse': 10, 'Construction and land': 25 };
const HOME_STATE = 'WA';

export type ConcentrationStatus = 'Within' | 'Watch' | 'Over';
const status = (value: number, limit: number): ConcentrationStatus => (value > limit ? 'Over' : value >= limit * CONCENTRATION_WATCH ? 'Watch' : 'Within');

/** DI's starting limits for a credit union, until its board sets its own. The business-lending cap is the statute's. */
export const CU_CONCENTRATION_LIMITS = {
  mortgagePctOfLoans: 60,
  indirectAutoPctOfNetWorth: 75,
  autoPctOfNetWorth: 125,
  homeEquityPctOfNetWorth: 100,
  /** The member business lending cap: the lesser of 1.75 times net worth and 12.25% of assets. */
  businessPctOfAssets: 12.25,
  businessTimesNetWorth: 1.75,
  unsecuredPctOfNetWorth: 50,
  employerPctOfLoans: 10,
  employerPctOfShares: 10,
  memberPctOfNetWorth: 5,
  topDepositorsPctOfShares: 5,
};

/** The loan products a concentration is measured by, and how to pick each out of the loans. */
export const CU_PRODUCTS = [
  { key: 'mortgages', name: 'First mortgages', category: 'Mortgage', indirect: null },
  { key: 'indirect', name: 'Indirect auto', category: 'Auto', indirect: 1 },
  { key: 'direct', name: 'Direct auto', category: 'Auto', indirect: 0 },
  { key: 'business', name: 'Business loans', category: 'Business', indirect: null },
  { key: 'homeequity', name: 'Home equity', category: 'HELOC', indirect: null },
  { key: 'cards', name: 'Credit cards', category: 'Credit Card', indirect: null },
  { key: 'personal', name: 'Personal loans', category: 'Personal', indirect: null },
] as const;
export type CuProduct = (typeof CU_PRODUCTS)[number]['key'];
/** The limits that count two products together. */
export const CU_GROUPS = [
  { key: 'auto', name: 'All auto', parts: ['indirect', 'direct'] },
  { key: 'unsecured', name: 'Cards and personal loans', parts: ['cards', 'personal'] },
] as const;
export type CuGroup = (typeof CU_GROUPS)[number]['key'];
export type CuLine = { key: string; status: ConcentrationStatus; area: string; measure: string; value: number; limit: number; room: number; detail: CuProduct | CuGroup | 'employers' | 'depositors' | 'members' };

export class ConcentrationService {
  constructor(private readonly pool: Pool) {}

  /**
   * A credit union's concentrations, from member accounts: loan products (indirect auto and business
   * lending among them), employer groups, single members and the largest depositors, against limits.
   */
  async creditUnion(pick: { product?: CuProduct | CuGroup; employer?: string } = {}) {
    const { asOf, netWorth, totalAssets, positions } = await new IrrService(this.pool).positions();
    const loans = await rows<{ category: string; indirect: number; branch: string; n: number; balance: number; late: number; weighted: number; score: number | null }>(
      this.pool,
      `SELECT l.loan_category AS category, l.is_indirect AS indirect, b.name AS branch, COUNT(*) AS n, SUM(l.balance) AS balance,
              SUM(CASE WHEN l.days_delinquent >= 60 THEN l.balance ELSE 0 END) AS late, SUM(l.balance * l.rate) AS weighted, AVG(l.credit_score) AS score
         FROM cdm_loan l JOIN cdm_location b ON b.int_id = l.branch_id
        WHERE l.close_date IS NULL AND l.charge_off_date IS NULL AND l.balance > 0
        GROUP BY l.loan_category, l.is_indirect, b.name`,
    );
    if (!loans.length) return null;
    const sum = <T>(list: T[], f: (x: T) => number) => list.reduce((s, x) => s + f(x), 0);
    const totalLoans = sum(loans, (l) => Number(l.balance));
    const shares = sum(positions.filter((p) => p.side === 'liability' && p.name !== 'Borrowings'), (p) => p.balance);
    const assets = totalAssets ?? sum(positions.filter((p) => p.side === 'asset'), (p) => p.balance) * 1.04;
    const nw = netWorth ?? assets * 0.1;
    const history = await rows<{ month_end: unknown; category: string; indirect: number; balance: number }>(this.pool, 'SELECT month_end, loan_category AS category, is_indirect AS indirect, SUM(balance) AS balance FROM hist_loan_month WHERE month_end <= ? GROUP BY month_end, loan_category, is_indirect ORDER BY month_end', [asOf]);
    const months = [...new Set(history.map((h) => day(h.month_end)))];
    const ago = months[months.length - 13] ?? null;
    const agoTotal = sum(history.filter((h) => day(h.month_end) === ago), (h) => Number(h.balance));
    const of = (p: (typeof CU_PRODUCTS)[number]) => (l: { category: string; indirect: number }) => l.category === p.category && (p.indirect === null || Number(l.indirect) === p.indirect);
    const products = CU_PRODUCTS.map((p) => {
      const ls = loans.filter(of(p));
      const balance = sum(ls, (l) => Number(l.balance));
      const before = ago ? sum(history.filter((h) => day(h.month_end) === ago && of(p)(h)), (h) => Number(h.balance)) : null;
      return { key: p.key as CuProduct, name: p.name as string, category: p.category as string, indirect: p.indirect as number | null, loans: sum(ls, (l) => Number(l.n)), balance, pctOfLoans: (balance / totalLoans) * 100, pctOfNetWorth: (balance / nw) * 100, yearAgoPct: before !== null && agoTotal ? (before / agoTotal) * 100 : null, latePct: balance ? (sum(ls, (l) => Number(l.late)) / balance) * 100 : 0 };
    }).filter((p) => p.balance > 0).sort((a, b) => b.balance - a.balance);

    // What each member holds, so an employer group, a single borrower and the largest depositors can be measured.
    const byParty = `SELECT party_id, SUM(loan) AS loans, SUM(share) AS shares FROM (
        SELECT party_id, balance AS loan, 0 AS share FROM cdm_loan WHERE close_date IS NULL AND charge_off_date IS NULL
        UNION ALL SELECT party_id, 0, balance FROM cdm_deposit_account WHERE close_date IS NULL) u GROUP BY party_id`;
    const employers = (
      await rows<{ employer: string; members: number; loans: number; shares: number }>(
        this.pool,
        `SELECT p.employer, COUNT(*) AS members, SUM(x.loans) AS loans, SUM(x.shares) AS shares
           FROM cdm_party_profile p JOIN (${byParty}) x ON x.party_id = p.party_id
          WHERE p.employer IS NOT NULL AND p.employer NOT IN ('Retired', 'Self-employed', 'Student', 'Not employed')
          GROUP BY p.employer ORDER BY SUM(x.loans) + SUM(x.shares) DESC LIMIT 10`,
      ).catch(() => [])
    ).map((e) => ({ employer: e.employer, members: Number(e.members), loans: Number(e.loans), shares: Number(e.shares), pctOfLoans: (Number(e.loans) / totalLoans) * 100, pctOfShares: (Number(e.shares) / shares) * 100 }));
    const [largest] = await rows<{ loans: number }>(this.pool, `SELECT MAX(loans) AS loans FROM (${byParty}) x`);
    const [top] = await rows<{ shares: number }>(this.pool, `SELECT SUM(shares) AS shares FROM (SELECT shares FROM (${byParty}) x ORDER BY shares DESC LIMIT 20) t`);
    const largestLoans = Number(largest?.loans ?? 0);
    const top20 = Number(top?.shares ?? 0);

    const L = CU_CONCENTRATION_LIMITS;
    const bal = (k: CuProduct) => products.find((p) => p.key === k)?.balance ?? 0;
    const line = (key: string, area: string, measure: string, amount: number, base: number, limit: number, detail: CuLine['detail']): CuLine => {
      const value = (amount / base) * 100;
      return { key, area, measure, value, limit, room: (limit / 100) * base - amount, status: status(value, limit), detail };
    };
    const businessCap = Math.min(L.businessTimesNetWorth * nw, (L.businessPctOfAssets / 100) * assets);
    const byLoans = [...employers].sort((a, b) => b.pctOfLoans - a.pctOfLoans)[0];
    const byShares = [...employers].sort((a, b) => b.pctOfShares - a.pctOfShares)[0];
    const lines: CuLine[] = [
      line('mortgages', 'Product', 'First mortgages, of loans', bal('mortgages'), totalLoans, L.mortgagePctOfLoans, 'mortgages'),
      line('indirect', 'Channel', 'Indirect auto, of net worth', bal('indirect'), nw, L.indirectAutoPctOfNetWorth, 'indirect'),
      line('auto', 'Product', 'All auto, of net worth', bal('indirect') + bal('direct'), nw, L.autoPctOfNetWorth, 'auto'),
      line('homeequity', 'Product', 'Home equity, of net worth', bal('homeequity'), nw, L.homeEquityPctOfNetWorth, 'homeequity'),
      line('business', 'Sector', 'Business loans, of assets (statutory cap)', bal('business'), assets, (businessCap / assets) * 100, 'business'),
      line('unsecured', 'Product', 'Cards and personal loans, of net worth', bal('cards') + bal('personal'), nw, L.unsecuredPctOfNetWorth, 'unsecured'),
      ...(byLoans ? [line('employerLoans', 'Employer group', `${byLoans.employer}, of loans`, byLoans.loans, totalLoans, L.employerPctOfLoans, 'employers')] : []),
      ...(byShares ? [line('employerShares', 'Employer group', `${byShares.employer}, of shares`, byShares.shares, shares, L.employerPctOfShares, 'employers')] : []),
      line('member', 'One member', 'Largest member’s loans, of net worth', largestLoans, nw, L.memberPctOfNetWorth, 'members'),
      line('depositors', 'Depositors', '20 largest depositors, of shares', top20, shares, L.topDepositorsPctOfShares, 'depositors'),
    ].sort((a, b) => b.value / b.limit - a.value / a.limit);

    // One product, or the two a combined limit counts.
    const group = CU_GROUPS.find((g) => g.key === pick.product);
    const parts = CU_PRODUCTS.filter((p) => (group ? (group.parts as readonly string[]).includes(p.key) : p.key === pick.product));
    const inPick = (l: { category: string; indirect: number }) => parts.some((p) => of(p)(l));
    const picked = loans.filter(inPick);
    const pickedBalance = sum(picked, (l) => Number(l.balance));
    const pickedAgo = ago ? sum(history.filter((h) => day(h.month_end) === ago && inPick(h)), (h) => Number(h.balance)) : null;
    const product = parts.length && pickedBalance > 0
      ? { key: pick.product!, name: group?.name ?? parts[0]!.name, loans: sum(picked, (l) => Number(l.n)), balance: pickedBalance, pctOfLoans: (pickedBalance / totalLoans) * 100, pctOfNetWorth: (pickedBalance / nw) * 100, yearAgoPct: pickedAgo !== null && agoTotal ? (pickedAgo / agoTotal) * 100 : null, latePct: (sum(picked, (l) => Number(l.late)) / pickedBalance) * 100 }
      : null;
    const branches = [...new Set(picked.map((l) => l.branch))]
      .map((branch) => {
        const ls = picked.filter((l) => l.branch === branch);
        const balance = sum(ls, (l) => Number(l.balance));
        const n = sum(ls, (l) => Number(l.n));
        const scored = ls.filter((l) => l.score !== null);
        const scoredN = sum(scored, (l) => Number(l.n));
        return { branch, loans: n, balance, ofProductPct: (balance / Math.max(pickedBalance, 1)) * 100, ratePct: sum(ls, (l) => Number(l.weighted)) / Math.max(balance, 1), latePct: (sum(ls, (l) => Number(l.late)) / Math.max(balance, 1)) * 100, score: scoredN ? Math.round(sum(scored, (l) => Number(l.score) * Number(l.n)) / scoredN) : null };
      })
      .sort((a, b) => b.balance - a.balance);
    const employer = pick.employer ? employers.find((e) => e.employer === pick.employer) ?? null : null;
    const holdings = employer
      ? await rows<{ kind: string; product: string; members: number; balance: number }>(
          this.pool,
          `SELECT 'Loan' AS kind, l.loan_category AS product, COUNT(DISTINCT l.party_id) AS members, SUM(l.balance) AS balance FROM cdm_loan l JOIN cdm_party_profile p ON p.party_id = l.party_id
            WHERE p.employer = ? AND l.close_date IS NULL AND l.charge_off_date IS NULL GROUP BY l.loan_category
           UNION ALL SELECT 'Shares', d.deposit_category, COUNT(DISTINCT d.party_id), SUM(d.balance) FROM cdm_deposit_account d JOIN cdm_party_profile p ON p.party_id = d.party_id
            WHERE p.employer = ? AND d.close_date IS NULL GROUP BY d.deposit_category ORDER BY kind, balance DESC`,
          [employer.employer, employer.employer],
        )
      : [];
    return { asOf, ago, netWorth: nw, assets, shares, totalLoans, lines, products, employers, top20, largestLoans, product, branches, employer, holdings: holdings.map((h) => ({ kind: h.kind, product: h.product, members: Number(h.members), balance: Number(h.balance) })) };
  }

  async analysis() {
    const codes = ['RCONF158', 'RCONF159', 'RCON1460', 'RCONF160', 'RCONF161', 'RCON8274', 'RCON3123', 'RCON2122'];
    const cr = await rows<{ code: string; q: unknown; amount: number }>(this.pool, `SELECT code, quarter_end AS q, amount FROM cr_value WHERE code IN (${codes.map(() => '?').join(', ')}) ORDER BY quarter_end`, codes).catch(() => []);
    if (!cr.length) return null;
    const quarters = [...new Set(cr.map((r) => day(r.q)))];
    const at = (q: string, c: string) => Number(cr.find((r) => day(r.q) === q && r.code === c)?.amount ?? 0);
    const now = quarters.at(-1)!;
    const capital = at(now, 'RCON8274') + at(now, 'RCON3123');
    const nonOwner = (q: string) => at(q, 'RCONF158') + at(q, 'RCONF159') + at(q, 'RCON1460') + at(q, 'RCONF161');
    const construction = (q: string) => at(q, 'RCONF158') + at(q, 'RCONF159');
    const first = quarters[0]!;
    const regulatory = {
      asOf: now,
      capital,
      nonOwnerCre: nonOwner(now),
      ownerOccupied: at(now, 'RCONF160'),
      multifamily: at(now, 'RCON1460'),
      otherNonres: at(now, 'RCONF161'),
      construction: construction(now),
      crePct: (nonOwner(now) / capital) * 100,
      constructionPct: (construction(now) / capital) * 100,
      /** Growth over the history on file (a year): the guidance's test is 36 months. */
      growthPct: nonOwner(first) ? ((nonOwner(now) - nonOwner(first)) / nonOwner(first)) * 100 : null,
      growthMonths: Math.round((Date.parse(now) - Date.parse(first)) / (30.44 * 86_400_000)),
      trend: quarters.map((q) => ({ quarter: q, crePct: (nonOwner(q) / (at(q, 'RCON8274') + at(q, 'RCON3123'))) * 100, constructionPct: (construction(q) / (at(q, 'RCON8274') + at(q, 'RCON3123'))) * 100 })),
    };

    const [build] = await rows<{ d: unknown }>(this.pool, 'SELECT MAX(as_of_date) AS d FROM meta_build');
    const asOf = day(build?.d ?? now);
    const loans = await rows<{ loan_id: number; party_id: number; category: string; balance: number; branch: string; property_type: string | null; owner_occupied: number | null; county: string | null; state: string | null; industry: string | null; naics_sector: string | null; maturity_date: unknown; dscr: number | null; appraised_value: number | null; relationship_id: number | null }>(
      this.pool,
      `SELECT l.loan_id, l.party_id, l.loan_category AS category, l.balance, b.name AS branch, d.property_type, d.owner_occupied, d.county, d.state, d.industry, d.naics_sector, d.maturity_date, d.dscr, d.appraised_value, d.relationship_id
         FROM cdm_loan l JOIN cdm_location b ON b.int_id = l.branch_id LEFT JOIN cdm_loan_detail d ON d.loan_id = l.loan_id
        WHERE l.close_date IS NULL AND l.charge_off_date IS NULL AND l.balance > 0`,
    );
    const hasDetail = loans.some((l) => l.property_type !== null || l.industry !== null);
    const totalLoans = loans.reduce((t, l) => t + Number(l.balance), 0);
    const pctCap = (n: number) => (n / capital) * 100;
    const in24 = new Date(`${asOf}T00:00:00Z`);
    in24.setUTCMonth(in24.getUTCMonth() + 24);
    const soon = in24.toISOString().slice(0, 10);

    // Property types: balance, share of capital against the board's limit, loan-to-value on the latest appraisal, coverage, and what balloons in two years.
    const cre = loans.filter((l) => l.category === 'Commercial Real Estate' && l.property_type);
    const types = [...new Set(cre.map((l) => l.property_type!))];
    const property = types
      .map((t) => {
        const ls = cre.filter((l) => l.property_type === t);
        const balance = ls.reduce((s, l) => s + Number(l.balance), 0);
        const valued = ls.filter((l) => l.appraised_value);
        const value = valued.reduce((s, l) => s + Number(l.appraised_value), 0);
        const withDscr = ls.filter((l) => l.dscr !== null);
        const dscr = withDscr.length ? withDscr.reduce((s, l) => s + Number(l.dscr) * Number(l.balance), 0) / withDscr.reduce((s, l) => s + Number(l.balance), 0) : null;
        const maturing = ls.filter((l) => l.maturity_date && day(l.maturity_date) <= soon);
        const limit = CONCENTRATION_LIMITS.property[t] ?? null;
        const pct = pctCap(balance);
        // The stress: values fall by the type's shock; a loan above 100% of the stressed value is short by the difference.
        const fall = (CONCENTRATION_STRESS[t] ?? 10) / 100;
        const short = valued.reduce((s, l) => s + Math.max(0, Number(l.balance) - Number(l.appraised_value) * (1 - fall)), 0);
        const underwater = valued.filter((l) => Number(l.balance) > Number(l.appraised_value) * (1 - fall));
        return {
          type: t,
          ownerOccupied: Boolean(ls[0]?.owner_occupied),
          loans: ls.length,
          balance,
          pctOfCre: 0,
          pctOfCapital: pct,
          limit,
          status: limit === null ? ('Within' as ConcentrationStatus) : status(pct, limit),
          ltvPct: value ? (valued.reduce((s, l) => s + Number(l.balance), 0) / value) * 100 : null,
          dscr,
          thinDscr: withDscr.filter((l) => Number(l.dscr) < 1.15).reduce((s, l) => s + Number(l.balance), 0),
          maturing24: maturing.reduce((s, l) => s + Number(l.balance), 0),
          maturingLoans: maturing.length,
          stressFallPct: fall * 100,
          stressShortfall: short,
          stressLoans: underwater.length,
        };
      })
      .sort((a, b) => b.balance - a.balance);
    const creTotal = property.reduce((s, p) => s + p.balance, 0);
    for (const p of property) p.pctOfCre = creTotal ? (p.balance / creTotal) * 100 : 0;
    const office = property.filter((p) => /office/i.test(p.type));
    const officeLoans = cre.filter((l) => /office/i.test(l.property_type ?? ''));
    const officeMaturities = [0, 1, 2, 3].map((y) => {
      const from = new Date(`${asOf}T00:00:00Z`);
      from.setUTCFullYear(from.getUTCFullYear() + y);
      const to = new Date(from);
      to.setUTCFullYear(to.getUTCFullYear() + 1);
      const ls = officeLoans.filter((l) => l.maturity_date && day(l.maturity_date) > from.toISOString().slice(0, 10) && day(l.maturity_date) <= to.toISOString().slice(0, 10));
      return { year: y + 1, from: from.toISOString().slice(0, 10), loans: ls.length, balance: ls.reduce((s, l) => s + Number(l.balance), 0), thinDscr: ls.filter((l) => l.dscr !== null && Number(l.dscr) < 1.15).reduce((s, l) => s + Number(l.balance), 0) };
    });

    // Geography: every loan's county (the branch's for consumer loans), and loans outside the bank's state.
    const countyOf = (l: (typeof loans)[number]) => (l.county ? `${l.county}, ${l.state}` : l.branch === 'Midtown' || l.branch === 'Westfield' ? `Metro County, ${HOME_STATE}` : l.branch === 'Pinecrest' ? `Pine County, ${HOME_STATE}` : `Harbor County, ${HOME_STATE}`);
    const byCounty = new Map<string, { balance: number; commercial: number }>();
    for (const l of loans) {
      const k = countyOf(l);
      const v = byCounty.get(k) ?? { balance: 0, commercial: 0 };
      v.balance += Number(l.balance);
      if (l.category === 'Commercial Real Estate' || l.category === 'Commercial & Industrial') v.commercial += Number(l.balance);
      byCounty.set(k, v);
    }
    const geography = [...byCounty]
      .map(([county, v]) => ({ county, inMarket: county.endsWith(`, ${HOME_STATE}`), balance: v.balance, commercial: v.commercial, pctOfLoans: (v.balance / totalLoans) * 100, pctOfCapital: pctCap(v.commercial) }))
      .sort((a, b) => b.balance - a.balance);
    const outOfMarket = geography.filter((g) => !g.inMarket).reduce((s, g) => s + g.balance, 0);

    // Industry: commercial loans to businesses (C&I and owner-occupied real estate) by NAICS sector.
    const biz = loans.filter((l) => l.industry);
    const sectors = [...new Set(biz.map((l) => l.industry!))];
    const industry = sectors
      .map((s) => {
        const ls = biz.filter((l) => l.industry === s);
        const balance = ls.reduce((t, l) => t + Number(l.balance), 0);
        const pct = pctCap(balance);
        return { industry: s, naics: ls[0]!.naics_sector, loans: ls.length, balance, pctOfCapital: pct, limit: CONCENTRATION_LIMITS.industryPct, status: status(pct, CONCENTRATION_LIMITS.industryPct) };
      })
      .sort((a, b) => b.balance - a.balance);

    // Relationships: a borrower and the loans tied to it, against the house and legal lending limits.
    const rel = new Map<number, { balance: number; loans: number; types: Set<string> }>();
    for (const l of loans.filter((x) => x.relationship_id !== null)) {
      const r = rel.get(l.relationship_id!) ?? { balance: 0, loans: 0, types: new Set<string>() };
      r.balance += Number(l.balance);
      r.loans += 1;
      r.types.add(l.property_type ?? l.industry ?? l.category);
      rel.set(l.relationship_id!, r);
    }
    const legal = (capital * CONCENTRATION_LIMITS.legalLendingPct) / 100;
    const house = (capital * CONCENTRATION_LIMITS.houseLimitPct) / 100;
    const relationships = [...rel]
      .map(([id, r]) => ({ id, balance: r.balance, loans: r.loans, what: [...r.types].slice(0, 2).join(', '), pctOfCapital: pctCap(r.balance), pctOfLegal: (r.balance / legal) * 100, status: status(r.balance, house) }))
      .sort((a, b) => b.balance - a.balance)
      .slice(0, 15);
    const top20 = [...rel.values()].map((r) => r.balance).sort((a, b) => b - a).slice(0, 20).reduce((s, b) => s + b, 0);

    // Policy: every limit, actual and status.
    const lines: { area: string; measure: string; actual: string; limit: string; status: ConcentrationStatus; closeness: number }[] = [];
    const line = (area: string, measure: string, value: number, limit: number, unit = '%') => lines.push({ area, measure, actual: `${value.toFixed(value >= 100 ? 0 : 1)}${unit}`, limit: `${limit}${unit}`, status: status(value, limit), closeness: value / limit });
    line('Guidance', 'Non-owner-occupied CRE to capital', regulatory.crePct, CONCENTRATION_LIMITS.creGuidancePct);
    line('Guidance', 'Construction and land to capital', regulatory.constructionPct, CONCENTRATION_LIMITS.constructionGuidancePct);
    for (const p of property.filter((x) => x.limit !== null)) line('Property type', `${p.type} to capital`, p.pctOfCapital, p.limit!);
    if (industry[0]) line('Industry', `${industry[0].industry} (largest) to capital`, industry[0].pctOfCapital, CONCENTRATION_LIMITS.industryPct);
    if (geography[0]) line('Geography', `${geography[0].county} (largest) share of loans`, geography[0].pctOfLoans, CONCENTRATION_LIMITS.largestCountyPctOfLoans);
    line('Geography', 'Loans outside Washington, share of loans', (outOfMarket / totalLoans) * 100, CONCENTRATION_LIMITS.outOfMarketPctOfLoans);
    if (relationships[0]) line('Relationship', 'Largest relationship to capital', relationships[0].pctOfCapital, CONCENTRATION_LIMITS.houseLimitPct);
    const order = { Over: 0, Watch: 1, Within: 2 } as const;
    lines.sort((a, b) => order[a.status] - order[b.status] || b.closeness - a.closeness);

    return { asOf, regulatory, hasDetail, totalLoans, creTotal, property, office, officeMaturities, geography, outOfMarket, industry, relationships, top20, legal, house, lines, limits: CONCENTRATION_LIMITS };
  }

  assumptions(): [string, string][] {
    return [
      ['Regulatory ratios', 'From the FFIEC 051 Call Report (RC-C): construction and land (RCONF158, RCONF159), multifamily (RCON1460) and other nonfarm nonresidential (RCONF161) over tier 1 capital (RCON8274) plus the allowance (RCON3123), against the 2006 interagency guidance’s 300%, and construction against 100%. Owner-occupied CRE (RCONF160) is left out, as the guidance does. Its other test, growth of 50% or more over 36 months, needs three years of Call Reports; DI shows growth over the history on file.'],
      ['Property type, county, industry', 'From the commercial loan detail beside each loan: the property type and whether the owner occupies it, the county, the borrower’s NAICS sector, the balloon maturity, the debt service coverage and the latest appraisal. Consumer and residential loans take their branch’s county.'],
      ['Board limits', `Percent of tier 1 capital plus the allowance: office ${CONCENTRATION_LIMITS.property.Office}%, retail ${CONCENTRATION_LIMITS.property.Retail}%, hotels ${CONCENTRATION_LIMITS.property.Hotel}%, multifamily ${CONCENTRATION_LIMITS.property.Multifamily}%, industrial ${CONCENTRATION_LIMITS.property['Industrial and warehouse']}%, construction ${CONCENTRATION_LIMITS.property['Construction and land']}%; any one industry ${CONCENTRATION_LIMITS.industryPct}%; one relationship ${CONCENTRATION_LIMITS.houseLimitPct}% (the house limit; the legal lending limit is ${CONCENTRATION_LIMITS.legalLendingPct}%). The largest county may hold ${CONCENTRATION_LIMITS.largestCountyPctOfLoans}% of loans and out-of-state lending ${CONCENTRATION_LIMITS.outOfMarketPctOfLoans}%. A measure is watched at ${CONCENTRATION_WATCH * 100}% of its limit. These are the demo bank’s; a bank sets its own in its credit policy.`],
      ['Stress', `Property values fall from the latest appraisal: office ${CONCENTRATION_STRESS.Office}%, hotels ${CONCENTRATION_STRESS.Hotel}%, construction ${CONCENTRATION_STRESS['Construction and land']}%, retail ${CONCENTRATION_STRESS.Retail}%, multifamily ${CONCENTRATION_STRESS.Multifamily}% and industrial ${CONCENTRATION_STRESS['Industrial and warehouse']}%. The shortfall is the balance above the stressed value, before any guarantor or other collateral.`],
      ['Thin coverage', 'Debt service coverage under 1.15 times: the property’s income barely covers the payment, and a refinance at today’s rates may not.'],
    ];
  }
}
