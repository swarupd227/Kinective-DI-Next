// NCUA capital for a complex credit union (12 CFR 702.103 and 702.104): the risk-based capital ratio,
// and the complex credit union leverage ratio (CCULR) with the tests to use it instead.
//
// DI builds both from the 5300 it already holds. Where the 5300 lines DI has don't say what weight
// applies (insured balances, the muni mix, unused commitments, which loans are restructured), DI
// assumes, and shows every assumption. The ratio is DI's estimate, not a filed Schedule I.
import type { Pool } from '@dinext/tenant-db';

const rows = async <T>(pool: Pool, sql: string, params: unknown[] = []) => (await pool.query(sql, params))[0] as T[];

export const RBC_RULES = {
  /** 702.103: complex means quarter-end total assets over $500 million. */
  complexAssets: 500_000_000,
  /** 702.102: the risk-based ratio's levels. */
  well: 10,
  adequate: 8,
  /** 702.104(d): the CCULR's minimum and the qualifying limits, as a share of total assets. */
  cculr: 9,
  offBalanceMax: 25,
  tradingMax: 5,
  intangiblesMax: 2,
  /** 702.104(c)(2): concentration thresholds, as a share of total assets. */
  firstLienAt: 35,
  juniorAt: 20,
  commercialAt: 50,
  /** 702.104(c)(3)(i): equity exposures up to 10% of the capital elements are weighted 100%. */
  equityAt: 10,
} as const;

export const RBC_ASSUMPTIONS = {
  /** Municipal securities: general obligation (20%) and the rest revenue bonds (50%). */
  muniGeneralShare: 0.8,
  /** Unused commitments, as a share of the drawn balance. */
  helocUnused: 0.6,
  commercialUnused: 0.1,
} as const;

export interface RbcLine {
  group: 'Cash and balances' | 'Investments' | 'Loans' | 'Other assets' | 'Off-balance-sheet';
  name: string;
  code: string | null;
  exposure: number;
  weightPct: number;
  rwa: number;
  basis: string;
}

export interface CculrTest {
  name: string;
  value: number;
  /** "at least" for the ratio, "at most" for the limits. */
  rule: 'at least' | 'at most';
  limit: number;
  met: boolean;
  basis: string;
}

const quarterLabel = (end: string) => `Q${Math.ceil(Number(end.slice(5, 7)) / 3)} ${end.slice(0, 4)}`;
const OVERDUE = [' - 90 - 179 days', ' - 180 - 359 days', ' - >=360 days'];

/** Loan amount lines, by the kind 702.104(c) weights them as. */
const LOANS: { code: string; name: string; kind: 'first' | 'junior' | 'secured' | 'unsecured' | 'commercial' | 'other'; delinquency: string | null }[] = [
  { code: '703A', name: 'First-lien residential mortgages', kind: 'first', delinquency: 'Secured by 1st Lien on a single 1- to 4-Family Residential Property' },
  { code: '003', name: 'Mortgages held for sale', kind: 'first', delinquency: null },
  { code: '386A', name: 'Junior-lien residential (home equity)', kind: 'junior', delinquency: 'Secured by Junior Lien on a single 1- to 4-Family Residential Property' },
  { code: '385', name: 'New vehicle loans', kind: 'secured', delinquency: 'New Vehicle Loans' },
  { code: '370', name: 'Used vehicle loans', kind: 'secured', delinquency: 'Used Vehicle Loans' },
  { code: '002', name: 'Leases receivable', kind: 'secured', delinquency: 'Leases Receivable' },
  { code: '698C', name: 'Other secured consumer loans', kind: 'secured', delinquency: 'All Other Secured Non-Real Estate Loans/Lines of Credit' },
  { code: '396', name: 'Credit cards', kind: 'unsecured', delinquency: 'Unsecured Credit Card Loans' },
  { code: '397A', name: 'Payday alternative loans', kind: 'unsecured', delinquency: 'Payday Alternative Loans (PALs loans) (FCU Only)' },
  { code: '698A', name: 'Student loans, not federally guaranteed', kind: 'unsecured', delinquency: 'Non-Federally Guaranteed Student Loans' },
  { code: '397', name: 'Other unsecured loans', kind: 'unsecured', delinquency: 'All Other Unsecured Loans/Lines of Credit' },
  { code: '386B', name: 'Other non-commercial real estate loans', kind: 'other', delinquency: 'All Other Non-Commercial Real Estate Loans/Lines of Credit' },
  { code: '718A5', name: 'Commercial loans secured by real estate', kind: 'commercial', delinquency: 'Secured by Owner Occupied, Non-Farm, Non-Residential Property' },
  { code: '400P', name: 'Commercial loans not secured by real estate', kind: 'commercial', delinquency: 'Commercial and Industrial Loans' },
];

export class RbcService {
  constructor(private readonly pool: Pool) {}

  /** One quarter: values by account code, and 90+ days delinquent by Schedule A row. */
  compute(end: string, v: Map<string, number>, overdue: Map<string, number>) {
    const g = (c: string) => v.get(c) ?? 0;
    const A = RBC_ASSUMPTIONS;
    const R = RBC_RULES;
    const assets = g('010');

    // ---- the numerator, 702.104(b) ----
    const elements: [string, string, number][] = [
      ['Undivided earnings', '940', g('940')],
      ['Appropriation for non-conforming investments', '668', g('668')],
      ['Other reserves', '658', g('658')],
      ['Equity acquired in merger', '658A', g('658A')],
      ['Net income not already in undivided earnings', '602', g('602')],
      ['Allowance for credit losses on loans', 'AS0048, 719', g('AS0048') + g('719')],
    ];
    const gross = elements.reduce((s, x) => s + x[2], 0);
    const deductions: [string, string, number][] = [
      ['NCUSIF capitalization deposit', '794', g('794')],
      ['Goodwill', '009D2', g('009D2')],
      ['Other intangible assets', 'AS0032', g('AS0032')],
    ];
    const servicingCap = 0.25 * (gross - deductions.reduce((s, x) => s + x[2], 0));
    const servicingOver = Math.max(0, g('779') - servicingCap);
    deductions.push(['Mortgage servicing assets over 25% of capital', '779', servicingOver]);
    const deducted = deductions.reduce((s, x) => s + x[2], 0);
    const numerator = gross - deducted;

    // ---- risk-weighted assets, 702.104(c) ----
    const lines: RbcLine[] = [];
    const add = (group: RbcLine['group'], name: string, code: string | null, exposure: number, weightPct: number, basis: string, rwa?: number) => {
      if (Math.abs(exposure) >= 0.5) lines.push({ group, name, code, exposure, weightPct, rwa: rwa ?? (exposure * weightPct) / 100, basis });
    };
    add('Cash and balances', 'Currency and coin', 'AS0004', g('AS0004'), 0, 'Cash: 0%.');
    add('Cash and balances', 'Cash items in process', 'AS0005', g('AS0005'), 100, 'Not listed in a lower category: 100%.');
    add('Cash and balances', 'Balances at the Federal Reserve', 'AS0003', g('AS0003'), 0, 'Central bank balances: 0%.');
    add('Cash and balances', 'Balances at other institutions', '730B1, 730B2, AS0007, AS0008', g('730B1') + g('730B2') + g('AS0007') + g('AS0008'), 20, 'Assumed uninsured: 20% (insured balances would be 0%).');

    // Investments count at amortized cost: available-for-sale fair values are scaled back up by the unrealized loss.
    const afsFair = g('AS0067');
    const afsCost = g('NV0083') || afsFair;
    const scale = afsFair ? afsCost / afsFair : 1;
    const usGov = g('NV0004') * scale;
    const guaranteed = g('NV0024') * scale;
    const gse = g('NV0036') * scale;
    const muni = g('NV0072') * scale;
    add('Investments', 'US government obligations', 'NV0004', usGov, 0, 'Assumed directly and unconditionally guaranteed: 0%.');
    add('Investments', 'Federal agency securities, guaranteed', 'NV0024', guaranteed, 0, 'Assumed directly and unconditionally guaranteed: 0%.');
    add('Investments', 'Federal agency securities, not guaranteed', 'NV0036', gse, 20, 'Government-sponsored enterprise obligations: 20%.');
    add('Investments', 'Municipal general obligation bonds', 'NV0072', muni * A.muniGeneralShare, 20, `Assumed ${A.muniGeneralShare * 100}% of municipal securities: 20%.`);
    add('Investments', 'Municipal revenue bonds', 'NV0072', muni * (1 - A.muniGeneralShare), 50, 'The rest of municipal securities: 50%.');
    add('Investments', 'Other available-for-sale securities', 'AS0067', Math.max(0, afsCost - usGov - guaranteed - gse - muni), 100, 'Not identified: 100%.');
    add('Investments', 'Held-to-maturity securities', 'AS0073', g('AS0073') - g('AS0041'), 20, 'Assumed government-sponsored enterprise obligations: 20%.');
    add('Investments', 'Trading debt securities', 'AS0061', g('AS0061'), 100, 'Not identified: 100%.');
    const equities: [string, string, number, number][] = [
      ['Equity securities', 'AS0055', g('AS0055'), 300],
      ['Nonperpetual capital at corporate credit unions', '769A', g('769A'), 100],
      ['Perpetual capital at corporate credit unions', '769B', g('769B'), 150],
      ['Other investments, including CUSOs', 'AS0016', g('AS0016'), 150],
    ];
    const equity = equities.reduce((s, x) => s + x[2], 0);
    const minor = equity <= (R.equityAt / 100) * gross;
    for (const [name, code, amount, weight] of equities) add('Investments', name, code, amount, minor ? 100 : weight, minor ? `Equity exposures are within ${R.equityAt}% of capital elements, so 100%.` : `${weight}%.`);

    // Loans: current balances by kind, 90+ days delinquent apart, then the concentration thresholds.
    const modified = g('1001F');
    const loan = LOANS.map((l) => {
      const balance = g(l.code);
      const late = Math.min(balance, (l.delinquency ? (overdue.get(l.delinquency) ?? 0) : 0) + (l.code === '718A5' ? modified : 0));
      return { ...l, balance, late, current: balance - late };
    });
    const concentrated = (kind: 'first' | 'junior' | 'commercial', name: string, at: number, low: number, high: number) => {
      const current = loan.filter((l) => l.kind === kind).reduce((s, l) => s + l.current, 0);
      const within = Math.min(current, (at / 100) * assets);
      add('Loans', `${name}, current`, loan.filter((l) => l.kind === kind && l.balance).map((l) => l.code).join(', '), within, low, `Up to ${at}% of total assets: ${low}%.`);
      add('Loans', `${name} over ${at}% of assets`, null, current - within, high, `The part over ${at}% of total assets: ${high}%.`);
    };
    concentrated('first', 'First-lien residential', R.firstLienAt, 50, 75);
    concentrated('junior', 'Junior-lien residential', R.juniorAt, 100, 150);
    concentrated('commercial', 'Commercial loans', R.commercialAt, 100, 150);
    for (const l of loan.filter((x) => x.kind === 'secured')) add('Loans', `${l.name}, current`, l.code, l.current, 75, 'Current secured consumer loans: 75%.');
    for (const l of loan.filter((x) => x.kind === 'unsecured' || x.kind === 'other')) add('Loans', `${l.name}, current`, l.code, l.current, 100, '100%.');
    for (const l of loan) add('Loans', `${l.name}, not current`, l.code, l.late, l.kind === 'first' ? 100 : 150, `90 days or more past due${l.code === '718A5' && modified ? ' or modified for financial difficulty' : ''}: ${l.kind === 'first' ? 100 : 150}%.`);

    add('Other assets', 'Land, buildings and equipment', '007, 008', g('007') + g('008'), 100, '100%.');
    add('Other assets', 'Foreclosed and repossessed assets', '798A', g('798A'), 100, '100%.');
    add('Other assets', 'Mortgage servicing assets', '779', g('779') - servicingOver, 250, 'The part not deducted from capital: 250%.');
    add('Other assets', 'Accrued interest and other assets', '009A, 009B, 009C', g('009A') + g('009B') + g('009C'), 100, '100%.');

    // Off-balance-sheet: unused commitments × conversion factor × weight. Cards are unconditionally cancelable.
    const heloc = g('386A') * A.helocUnused;
    const commercialLines = (g('718A5') + g('400P')) * A.commercialUnused;
    add('Off-balance-sheet', 'Unused home equity lines', '386A', heloc, 10, `Assumed ${A.helocUnused * 100}% of drawn balances; 10% conversion factor at 100%.`, heloc * 0.1);
    add('Off-balance-sheet', 'Unused commercial commitments', '718A5, 400P', commercialLines, 50, `Assumed ${A.commercialUnused * 100}% of drawn balances; 50% conversion factor at 100%.`, commercialLines * 0.5);

    const rwa = lines.reduce((s, l) => s + l.rwa, 0);
    const ratio = rwa ? (numerator / rwa) * 100 : 0;

    // ---- the CCULR and its qualifying tests, 702.104(d) ----
    const netWorthRatio = g('998');
    const share = (n: number) => (assets ? (n / assets) * 100 : 0);
    const test = (name: string, value: number, rule: CculrTest['rule'], limit: number, basis: string): CculrTest => ({ name, value, rule, limit, met: rule === 'at least' ? value >= limit : value <= limit, basis });
    const tests = [
      test('CCULR (net worth ratio)', netWorthRatio, 'at least', R.cculr, 'Account 998.'),
      test('Off-balance-sheet exposures', share(heloc + commercialLines), 'at most', R.offBalanceMax, 'Estimated from the assumed unused commitments.'),
      test('Trading assets and liabilities', share(g('AS0061')), 'at most', R.tradingMax, 'Account AS0061; no trading liabilities on file.'),
      test('Goodwill and other intangibles', share(g('009D2') + g('AS0032')), 'at most', R.intangiblesMax, 'Accounts 009D2 and AS0032.'),
    ];

    return {
      end,
      quarter: quarterLabel(end),
      assets,
      complex: assets > R.complexAssets,
      elements: elements.map(([name, code, amount]) => ({ name, code, amount })),
      deductions: deductions.map(([name, code, amount]) => ({ name, code, amount })),
      numerator,
      lines,
      rwa,
      ratio,
      density: assets ? (rwa / assets) * 100 : 0,
      /** Capital above the 10% well-capitalized level. */
      aboveWell: numerator - (R.well / 100) * rwa,
      netWorth: g('997'),
      netWorthRatio,
      /** Net worth above the CCULR's 9%. */
      aboveCculr: g('997') - (R.cculr / 100) * g('NW0010'),
      tests,
      qualifies: tests.every((t) => t.met),
    };
  }

  /** The latest quarter and every quarter on file; null when there's no 5300. */
  async analysis() {
    const values = await rows<{ q: unknown; code: string; amount: unknown; text_value: string | null }>(this.pool, 'SELECT quarter_end AS q, code, amount, text_value FROM cr_value');
    const names = new Map((await rows<{ code: string; name: string }>(this.pool, "SELECT code, name FROM cr_line WHERE schedule = 'A'")).map((l) => [l.code, l.name]));
    const day = (q: unknown) => (q instanceof Date ? q.toISOString().slice(0, 10) : String(q).slice(0, 10));
    const by = new Map<string, { v: Map<string, number>; overdue: Map<string, number>; elected: boolean }>();
    for (const r of values) {
      const end = day(r.q);
      if (!by.has(end)) by.set(end, { v: new Map(), overdue: new Map(), elected: false });
      const x = by.get(end)!;
      if (r.code === 'LR0001') x.elected = r.text_value === 'Yes';
      if (r.amount === null) continue;
      x.v.set(r.code, Number(r.amount));
      const name = names.get(r.code);
      const suffix = name ? OVERDUE.find((s) => name.endsWith(s)) : undefined;
      if (suffix) {
        const row = name!.slice(0, -suffix.length);
        x.overdue.set(row, (x.overdue.get(row) ?? 0) + Number(r.amount));
      }
    }
    const ends = [...by.keys()].filter((e) => by.get(e)!.v.get('010')).sort();
    if (!ends.length) return null;
    const quarters = ends.map((e) => ({ ...this.compute(e, by.get(e)!.v, by.get(e)!.overdue), elected: by.get(e)!.elected }));
    return { now: quarters.at(-1)!, quarters, assumptions: this.assumptions() };
  }

  assumptions(): [string, string][] {
    const A = RBC_ASSUMPTIONS;
    return [
      ['Basis', 'NCUA’s risk-based capital ratio (12 CFR 702.104(a) to (c)) and CCULR (702.104(d)), from the 5300 on file. Well capitalized also needs a net worth ratio of at least 7%.'],
      ['Balances elsewhere', 'Assumed uninsured, so 20%; insured balances would be 0%. Federal Reserve balances are read as an obligation of the central bank, so 0%; the rule does not name them.'],
      ['Securities', `US government and guaranteed agency securities weighted 0%, other agency 20%. Municipal bonds: ${A.muniGeneralShare * 100}% assumed general obligation (weighted 20%), ${Math.round((1 - A.muniGeneralShare) * 100)}% revenue (weighted 50%). Held-to-maturity weighted 20%; available-for-sale at amortized cost.`],
      ['Loans not current', '90 days or more past due from Schedule A. Loans modified for financial difficulty (1001F) are taken as commercial real estate. DI has no nonaccrual figure for the 5300.'],
      ['Government guarantees', 'None assumed; guaranteed portions would weigh 20%.'],
      ['Unused commitments', `Unused home equity lines are assumed to be ${A.helocUnused * 100}% of drawn balances; unused commercial lines ${A.commercialUnused * 100}%. Card and other consumer lines are assumed cancelable at any time, so they count nothing. DI’s 5300 has no commitment lines.`],
      ['Share-secured loans', 'DI cannot tell them apart, so they are weighted with other loans, not at 0%.'],
      ['Not included', 'Subordinated debt, Section 208 assistance and identified losses (none on file), derivatives, securitizations and loans sold with recourse.'],
      ['Rule text', 'Weights and limits checked against 12 CFR 702.102 to 702.104 in the eCFR as of September 30, 2026.'],
    ];
  }
}
