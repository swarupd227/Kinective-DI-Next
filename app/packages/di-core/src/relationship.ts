// Relationship Manager (spec 8.24, 17.2): party search, the member 360 profile, score explanations,
// the next best conversation and "Member declined". Purview is applied here, in SQL, so the same
// rule holds for classic screens, APIs and agents (BE-RM-001, AI-TRG-020).
import { CREDIT_PRODUCTS, PAST_DUE_HOLD_DAYS, scoreHold } from './creditHold.ts';
import { scoreAYearBefore } from './modules2.ts';
import { createCipheriv, createDecipheriv, createHash } from 'node:crypto';
import { SCORE_MODELS, type Pool, type ScoreFactor } from '@dinext/tenant-db';
import { ontology, showProperty } from '@dinext/ontology';
import { CLOSED_STAGES, CoreError, type CoreContext, type PartyHit } from './referrals.ts';

// ---- opaque member tokens ----------------------------------------------------------------------

/**
 * Links and context chips carry an opaque token, never a member number (FE-ARCH-011). The token is
 * one AES block holding a marker, the tenant and the party, so it decodes without a lookup table,
 * is the same on every restart, and a token from one tenant means nothing in another.
 */
const tokenKey = () => createHash('sha256').update(process.env.DI_TOKEN_SECRET ?? 'dinext-local-member-tokens').digest().subarray(0, 16);
const tenantTag = (tenant: string) => createHash('sha256').update(tenant).digest().readUInt32BE(0);
const MARK = 0x44496d31; // "DIm1"

export function memberToken(tenant: string, partyId: number): string {
  const block = Buffer.alloc(16);
  block.writeUInt32BE(MARK, 0);
  block.writeUInt32BE(tenantTag(tenant), 4);
  block.writeUInt32BE(partyId, 8);
  block.writeUInt32BE((partyId * 2654435761) >>> 0, 12);
  const c = createCipheriv('aes-128-ecb', tokenKey(), null).setAutoPadding(false);
  return `mbr_${Buffer.concat([c.update(block), c.final()]).toString('base64url')}`;
}

export function partyFromToken(tenant: string, token: string): number | null {
  const m = /^mbr_([A-Za-z0-9_-]{22})$/.exec(token);
  if (!m) return null;
  try {
    const d = createDecipheriv('aes-128-ecb', tokenKey(), null).setAutoPadding(false);
    const b = Buffer.concat([d.update(Buffer.from(m[1]!, 'base64url')), d.final()]);
    const partyId = b.readUInt32BE(8);
    if (b.readUInt32BE(0) !== MARK || b.readUInt32BE(4) !== tenantTag(tenant) || b.readUInt32BE(12) !== (partyId * 2654435761) >>> 0) return null;
    return partyId;
  } catch {
    return null;
  }
}

// ---- types --------------------------------------------------------------------------------------

export const memberNumber = (partyId: number) => String(10_004_520 + partyId);
const last4Of = (partyId: number) => memberNumber(partyId).slice(-4);

export type Tone = 'neutral' | 'info' | 'success' | 'warning' | 'danger';

export interface PartyMatch extends PartyHit {
  /** What the query matched: a name, the member number's last digits, a phone number or an email. */
  matchedOn: 'name' | 'number' | 'phone' | 'email';
}

export interface AccountLine {
  kind: 'deposit' | 'loan';
  name: string;
  /** Last four digits of the account (AI-AGT-151). */
  suffix: string;
  relationship: 'Primary' | 'Joint' | 'Authorized';
  balance: number;
  /** Balance 30 days earlier [CA-29]. */
  balance30d: number;
  fees30d: number;
  rate: number;
  opened: string;
  maturity?: string;
  daysPastDue?: number;
  /** A loan's terms (ESP phase 1), where loaded: what's due and when, APR, fixed or variable, and a line's limit. */
  terms?: { payment: number; due: string | null; apr: number; rateType: string; structure: string; creditLimit: number | null };
  /** Services on the share or loan (ESP phase 5), where loaded: courtesy pay, direct deposit, a debit card, GAP, debt protection. */
  services?: string[];
}

export interface Opportunity {
  suggestionId: number;
  product: string;
  likelihood: number;
  reason: string;
  referralTypeId: string | null;
}

export interface AttritionScore {
  score: number;
  band: 'Low' | 'Medium' | 'High';
  factors: ScoreFactor[];
  model: string;
  runDate: string;
}

export interface MemberProfile {
  partyId: number;
  token: string;
  person: 'member' | 'customer';
  name: string;
  firstName: string;
  last4: string;
  branch: string;
  joined: string;
  segment: string;
  isMember: boolean;
  asOf: { buildId: string; completedAt: string; date: string };
  alerts: { code: string; label: string; tone: Tone }[];
  deposits: AccountLine[];
  loans: AccountLine[];
  totals: { deposits: number; loans: number; accounts: number; products: number };
  digital: { id: string; label: string; enrolled: boolean; since: string | null }[];
  directDeposit: { status: 'active' | 'stopped' | 'none'; changed: string | null };
  lastLogin: string | null;
  growth: { days: 30 | 60 | 90; total: number; services: number; loan: number; deposit: number }[];
  crossSell: number;
  attrition: AttritionScore;
  opportunities: Opportunity[];
  /** Why loan and card offers are left out of the opportunities, if they are. */
  creditHold: string | null;
  /** Suggestions the member declined that are still suppressed (spec 17.2). */
  declined: { product: string; until: string; by: string }[];
  applications: { approved: number; denied: number; pending: number; items: { product: string; amount: number; status: 'Approved' | 'Denied' | 'Pending'; detail: string; applied: string; decided: string | null }[] };
  interactions: { total: number; items: { at: string; channel: string; kind: string; summary: string; by: string | null }[] };
  contact: { email: string; phone: string; preferred: string };
  household: { name: string | null; branch: string | null; last4: string | null; inPurview: boolean }[];
  /** Birth date, age and generation, from the member file. */
  /** Born: the birth date as its privacy class allows (the year), with the age and generation worked out from the full date. */
  identity: { born: string; age: number; generation: string };
  /** DI's header flags: the segment's group, where the first account was opened, whether any loan came through a dealer, and whether nothing is open any more. */
  standing: { segmentGroup: 'Consumer' | 'Business'; openingBranch: string | null; openedOn: string | null; indirectLoans: number; closed: boolean };
  /** The latest credit score on file, from the person's most recent loan. */
  creditScore: { score: number; asOf: string; from: string } | null;
  /** Loans charged off, with when and the amount lent. */
  chargeOffs: { count: number; original: number; items: { product: string; chargedOff: string; original: number; amount: number | null; recovered: number }[] };
  /** Deposits and loans at each month-end on file (ESP phase 4), oldest first; empty where the snapshots aren't loaded. */
  balanceHistory: { monthEnd: string; deposits: number; loans: number }[];
  /** The latest online and mobile logins (ESP phase 5), newest first; empty where not loaded. */
  logins: { at: string; kind: string }[];
  /** When the person signed up for phone banking (ESP phase 5); null where they haven't or it isn't loaded. */
  phoneBanking: string | null;
  /** Profit over the month-ends on file, before overhead (ESP phase 6); null where it isn't loaded. */
  profit: { months: number; total: number; loans: number; deposits: number } | null;
  cards: { kind: 'Debit' | 'Credit'; last4: string; status: string; opened: string; activated: string | null; closed: string | null; account: string }[];
  /** Checking transactions in the last 90 days: how many, and the latest. Null where the core's transactions aren't loaded. */
  transactions: { total90d: number; items: { date: string; description: string; amount: number; type: string; account: string }[] } | null;
  /** Digital use and fees over 90 days, and how many deposit accounts get e-statements. Null where not loaded. */
  usage: { logins90d: number; mobileLogins90d: number; billPayments90d: number; mobileDeposits90d: number; fees90d: number; estatementAccounts: number; depositAccounts: number } | null;
  /** Survey answers, latest first (0 to 10). */
  surveys: { date: string; kind: string; score: number; comment: string | null }[];
  /** The core's comments and warning codes on the person or their accounts. */
  notes: { kind: 'Comment' | 'Warning'; code: string | null; text: string; account: string | null; created: string; by: string }[];
  /** The rewards program: tier, points and the latest entries. Null when not enrolled; undefined where there's no program. */
  rewards: { tier: string; points: number; enrolled: string; ledger: { date: string; description: string; points: number }[] } | null | undefined;
  /** Open work about the person: referrals, tasks and onboarding touch points. */
  workflows: { kind: 'Referral' | 'Task' | 'Onboarding' | 'Meeting'; title: string; status: string; owner: string | null; due: string | null; opened: string }[];
  /** Employment, leisure, and life events and goals the person shared (DI's member tabs). */
  about: { employer: string | null; occupation: string | null; incomeBand: string | null; yearsEmployed: number | null; interests: string[]; lifeEvents: { event: string; date: string }[]; goals: string[] } | null;
  /** Accounts the person is on but doesn't own as primary: joint owner, co-borrower or authorized signer. Not in the totals. */
  sharedAccounts: { kind: 'deposit' | 'loan'; name: string; suffix: string; role: string; primary: string; balance: number }[];
  /** Co-owners and beneficiaries on the person's own accounts, by account suffix. */
  coOwners: { suffix: string; name: string; role: string }[];
  /**
   * The person's details from the core (ESP phase 1), where loaded: preferred name, language, whether they
   * have died or opted out of marketing, and where they live (city, state and ZIP; the street stays in
   * the data, as email and phone are masked). Undefined where the tables aren't there.
   */
  details?: { preferredName: string | null; language: string; deceased: string | null; marketingOptOut: boolean; place: string; householdName: string | null };
  /** Credit score pulls on file (ESP's credit score history), newest first: empty where none are loaded. */
  creditHistory: { date: string; type: string; score: number; source: string }[];
  /** The latest identity verification recorded in DI. */
  lastVerification: { at: string; channel: string; result: string; by: string } | null;
}

/** The generation a birth year falls in (Pew Research Center's ranges). */
export function generationOf(birthDate: string) {
  const y = Number(birthDate.slice(0, 4));
  return y >= 2013 ? 'Generation Alpha' : y >= 1997 ? 'Generation Z' : y >= 1981 ? 'Millennial' : y >= 1965 ? 'Generation X' : y >= 1946 ? 'Baby Boomer' : 'Silent Generation';
}

export interface Topic {
  id: string;
  kind: 'open_issue' | 'pending_application' | 'retention_risk' | 'product_opportunity' | 'digital_gap';
  /** A short, code-written headline. */
  headline: string;
  /** The data behind it, cited in the talking point (AI-AGT-152). */
  reason: string;
  refer?: { product: string; referralTypeId: string };
}

/** Opportunities show at a likelihood of 6 or more (configurable per tenant, spec 17.2). */
export const OPPORTUNITY_THRESHOLD = 6;
/** "Member declined" suppresses a suggestion for 90 days by default [Assumption AS-091]. */
export const DECLINE_DAYS = 90;

/** A score at or above this reads as High (see attritionBand). */
export const HIGH_ATTRITION = 7;

export interface AtRiskMember {
  partyId: number;
  name: string;
  firstName: string;
  branch: string;
  last4: string;
  score: number;
  reasons: string[];
}

export const attritionBand = (score: number): AttritionScore['band'] => (score >= 7 ? 'High' : score >= 4 ? 'Medium' : 'Low');

const DAY = 86_400_000;
const addDays = (iso: string, n: number) => new Date(new Date(`${iso}T00:00:00Z`).getTime() + n * DAY).toISOString().slice(0, 10);
const sqlTime = (d: Date) => d.toISOString().slice(0, 23).replace('T', ' ');
const json = <T>(v: unknown): T => (typeof v === 'string' ? JSON.parse(v) : v) as T;
const longDate = (iso: string) => new Date(`${iso.slice(0, 10)}T00:00:00Z`).toLocaleDateString('en-US', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const usd = (n: number) => `$${Math.round(n).toLocaleString('en-US')}`;
const LOAN_LABEL: Record<string, string> = { Auto: 'Auto loan', Personal: 'Personal loan', Business: 'Business loan', Consumer: 'Consumer loan', Mortgage: 'First mortgage', 'Home Equity': 'Home equity' };

const STOPWORDS = new Set(['at', 'the', 'member', 'customer', 'number', 'ending', 'in', 'with', 'from', 'branch', 'mr', 'mrs', 'ms', 'dr']);

// ---- service ------------------------------------------------------------------------------------

export class RelationshipService {
  private branches: string[] | null = null;
  private build: MemberProfile['asOf'] | null = null;
  private staff: Map<number, string> | null = null;

  constructor(
    private readonly pool: Pool,
    readonly tenant: string,
    readonly institutionType: 'credit_union' | 'bank',
  ) {}

  get person(): 'member' | 'customer' {
    return this.institutionType === 'bank' ? 'customer' : 'member';
  }

  token(partyId: number) {
    return memberToken(this.tenant, partyId);
  }

  /**
   * relationship.attrition.list: people with a high attrition score, highest first, limited to the
   * purview. Names, masked numbers and the model's reasons only; balances stay in the record.
   */
  async atRisk(ctx: CoreContext, limit = 25): Promise<{ total: number; items: AtRiskMember[] }> {
    const scope = ctx.purviewBranches ? 'AND b.name IN (?)' : '';
    const params = ctx.purviewBranches ? [ctx.purviewBranches] : [];
    // Nobody who has died is a retention call: their accounts wait for the estate.
    const from = `FROM cdm_attrition_score s JOIN cdm_party p ON p.party_id = s.party_id JOIN cdm_location b ON b.int_id = p.primary_branch_id WHERE s.score >= ${HIGH_ATTRITION} AND NOT EXISTS (SELECT 1 FROM cdm_party_detail pd WHERE pd.party_id = s.party_id AND pd.deceased_date IS NOT NULL) ${scope}`;
    const [count] = await this.pool.query(`SELECT COUNT(*) AS n ${from}`, params);
    const [rows] = await this.pool.query(`SELECT s.party_id, s.score, s.factors, p.first_name, p.last_name, b.name AS branch ${from} ORDER BY s.score DESC, s.party_id LIMIT ?`, [...params, limit]);
    return {
      total: Number((count as { n: number }[])[0]!.n),
      items: (rows as { party_id: number; score: number; factors: unknown; first_name: string; last_name: string; branch: string }[]).map((m) => ({
        partyId: m.party_id,
        name: `${m.first_name} ${m.last_name}`,
        firstName: m.first_name,
        branch: m.branch,
        last4: last4Of(m.party_id),
        score: m.score,
        reasons: json<ScoreFactor[]>(m.factors)
          .filter((f) => f.weight > 0)
          .map((f) => f.label),
      })),
    };
  }

  /** The party behind a token, within purview. A token outside the purview reads as not found. */
  async resolve(token: string, ctx: CoreContext): Promise<PartyHit & { branchId: number }> {
    const partyId = partyFromToken(this.tenant, token);
    if (partyId === null) throw new CoreError('NOT_FOUND', `That ${this.person} record was not found.`);
    return this.party(partyId, ctx);
  }

  async party(partyId: number, ctx: CoreContext): Promise<PartyHit & { branchId: number }> {
    const [rows] = await this.pool.query('SELECT p.party_id, p.first_name, p.last_name, p.join_date, p.primary_branch_id, b.name AS branch FROM cdm_party p JOIN cdm_location b ON b.int_id = p.primary_branch_id WHERE p.party_id = ?', [partyId]);
    const p = (rows as { party_id: number; first_name: string; last_name: string; join_date: string; primary_branch_id: number; branch: string }[])[0];
    // The same answer for "does not exist" and "outside your purview" (spec 20.7).
    if (!p || (ctx.purviewBranches && !ctx.purviewBranches.includes(p.branch))) throw new CoreError('NO_ACCESS', `That ${this.person} is outside your purview.`);
    return { partyId: p.party_id, name: `${p.first_name} ${p.last_name}`, firstName: p.first_name, branch: p.branch, branchId: p.primary_branch_id, memberSince: p.join_date.slice(0, 4), last4: last4Of(p.party_id), products: [] };
  }

  private async branchNames() {
    if (!this.branches) {
      const [rows] = await this.pool.query('SELECT name FROM cdm_location');
      this.branches = (rows as { name: string }[]).map((r) => r.name);
    }
    return this.branches;
  }

  /**
   * relationship.party.search (BE-RM-002): a name (optionally "at <branch>"), the member number or
   * its last four digits, a phone number or an email. Results are masked and limited to the purview,
   * so a miss looks the same whether or not the person exists.
   */
  async search(query: string, ctx: CoreContext, limit = 5): Promise<PartyMatch[]> {
    const q = query.normalize('NFKD').trim();
    if (!q) return [];
    const conds: string[] = [];
    const params: unknown[] = [];
    let matchedOn: PartyMatch['matchedOn'] = 'name';
    const email = /[^\s@]+@[^\s@]+\.[a-z]{2,}/i.exec(q)?.[0];
    const rest = email ? q.replace(email, ' ') : q;
    // Digit runs, allowing the separators people type or say: "(555) 123-4567", "…4521".
    const digits = (rest.match(/\d[\d\s().-]*\d|\d/g) ?? []).map((d) => d.replace(/\D/g, '')).filter(Boolean);
    const number = digits.find((d) => d.length >= 4);
    if (email) {
      conds.push('c.email = ?');
      params.push(email.toLowerCase());
      matchedOn = 'email';
    } else if (number && number.length >= 10) {
      conds.push('c.phone = ?');
      params.push(number.slice(-10));
      matchedOn = 'phone';
    } else if (number && number.length === 8) {
      conds.push('p.party_id = ?');
      params.push(Number(number) - 10_004_520);
      matchedOn = 'number';
    } else if (number && number.length === 7) {
      conds.push('c.phone LIKE ?');
      params.push(`%${number}`);
      matchedOn = 'phone';
    } else if (number && number.length === 4) {
      // Member numbers are 10004520 + party id, so the last four digits fix the party id modulo 10000.
      conds.push('MOD(p.party_id, 10000) = ?');
      params.push((Number(number) - 4520 + 10_000) % 10_000);
      matchedOn = 'number';
    }
    const branches = await this.branchNames();
    let branch: string | undefined;
    const words = rest
      .replace(/[^A-Za-z' -]/g, ' ')
      .split(/\s+/)
      .filter((w) => {
        const known = branches.find((b) => b.toLowerCase() === w.toLowerCase());
        if (known) branch = known;
        return w.length >= 2 && !known && !STOPWORDS.has(w.toLowerCase());
      })
      .slice(0, 4);
    for (const w of words) {
      conds.push('(p.first_name LIKE ? OR p.last_name LIKE ?)');
      params.push(`${w}%`, `${w}%`);
    }
    if (!conds.length) return [];
    if (matchedOn === 'number' && words.length) matchedOn = 'name';
    if (branch) {
      conds.push('b.name = ?');
      params.push(branch);
    }
    if (ctx.purviewBranches) {
      conds.push('b.name IN (?)');
      params.push(ctx.purviewBranches.length ? ctx.purviewBranches : ['']);
    }
    params.push(limit);
    const [rows] = await this.pool.query(
      `SELECT p.party_id, p.first_name, p.last_name, p.join_date, b.name AS branch
         FROM cdm_party p JOIN cdm_location b ON b.int_id = p.primary_branch_id
         ${email || matchedOn === 'phone' ? 'JOIN cdm_party_contact c ON c.party_id = p.party_id' : ''}
        WHERE ${conds.join(' AND ')}
        ORDER BY p.join_date ASC, p.party_id ASC LIMIT ?`,
      params,
    );
    const hits = rows as { party_id: number; first_name: string; last_name: string; join_date: string; branch: string }[];
    if (!hits.length) return [];
    const ids = hits.map((h) => h.party_id);
    const [prod] = await this.pool.query(
      `SELECT party_id, loan_category AS c FROM cdm_loan WHERE party_id IN (?) AND close_date IS NULL AND charge_off_date IS NULL
        UNION SELECT party_id, deposit_category AS c FROM cdm_deposit_account WHERE party_id IN (?) AND close_date IS NULL`,
      [ids, ids],
    );
    const products = new Map<number, Set<string>>();
    for (const r of prod as { party_id: number; c: string }[]) (products.get(r.party_id) ?? products.set(r.party_id, new Set()).get(r.party_id)!).add(LOAN_LABEL[r.c] ?? r.c);
    return hits.map((h) => ({
      partyId: h.party_id,
      name: `${h.first_name} ${h.last_name}`,
      firstName: h.first_name,
      branch: h.branch,
      memberSince: h.join_date.slice(0, 4),
      last4: last4Of(h.party_id),
      products: [...(products.get(h.party_id) ?? [])].sort(),
      matchedOn,
    }));
  }

  private async buildInfo() {
    if (!this.build) {
      const [rows] = await this.pool.query("SELECT build_id, as_of_date, completed_at FROM meta_build WHERE state = 'completed' ORDER BY completed_at DESC LIMIT 1");
      const b = (rows as { build_id: string; as_of_date: string; completed_at: string }[])[0]!;
      this.build = { buildId: b.build_id, completedAt: b.completed_at, date: b.as_of_date };
    }
    return this.build;
  }

  private async staffNames() {
    if (!this.staff) {
      const [rows] = await this.pool.query('SELECT employee_id, display_name FROM cdm_employee');
      this.staff = new Map((rows as { employee_id: number; display_name: string }[]).map((r) => [r.employee_id, r.display_name]));
    }
    return this.staff;
  }

  /**
   * relationship.profile.get: every section of the Relationship Dashboard in its order [BK p11],
   * assembled in one call (spec 17.2). Throws NO_ACCESS outside the purview (BE-RM-001).
   */
  async profile(partyId: number, ctx: CoreContext): Promise<MemberProfile> {
    const party = await this.party(partyId, ctx);
    const build = await this.buildInfo();
    const asOf = build.date;
    const q = async <T>(sql: string, params: unknown[]) => (await this.pool.query(sql, params))[0] as T[];

    type Base = {
      join_date: string;
      birth_date: unknown;
      segment_code: string;
      is_member: number;
      household_id: number;
      email: string;
      phone: string;
      preferred_channel: string;
      score: number;
      factors: unknown;
      model_version: string;
      run_date: string;
      online_banking_since: string | null;
      mobile_since: string | null;
      mobile_deposit_since: string | null;
      estatements_since: string | null;
      bill_pay_since: string | null;
      direct_deposit_status: 'active' | 'stopped' | 'none';
      direct_deposit_changed: string | null;
      last_login: string | null;
    };
    const [base] = await q<Base>(
      `SELECT p.join_date, p.birth_date, p.segment_code, p.is_member, p.household_id, c.email, c.phone, c.preferred_channel,
              s.score, s.factors, s.model_version, s.run_date,
              d.online_banking_since, d.mobile_since, d.mobile_deposit_since, d.estatements_since, d.bill_pay_since, d.direct_deposit_status, d.direct_deposit_changed, d.last_login
         FROM cdm_party p JOIN cdm_party_contact c ON c.party_id = p.party_id JOIN cdm_attrition_score s ON s.party_id = p.party_id JOIN cdm_digital_usage d ON d.party_id = p.party_id
        WHERE p.party_id = ?`,
      [partyId],
    );
    if (!base) throw new CoreError('NOT_FOUND', `That ${this.person} has no relationship data in this build.`);
    // Where the relationship began: the branch of the earliest account, open or closed.
    const [opening] = await q<{ branch: string; open_date: unknown }>(
      `SELECT b.name AS branch, x.open_date FROM (SELECT branch_id, open_date FROM cdm_deposit_account WHERE party_id = ? UNION ALL SELECT branch_id, open_date FROM cdm_loan WHERE party_id = ?) x JOIN cdm_location b ON b.int_id = x.branch_id ORDER BY x.open_date, x.branch_id LIMIT 1`,
      [partyId, partyId],
    );
    const [flags] = await q<{ indirect: number; open_accounts: number }>(
      `SELECT (SELECT COUNT(*) FROM cdm_loan WHERE party_id = ? AND is_indirect = 1) AS indirect,
              (SELECT COUNT(*) FROM cdm_deposit_account WHERE party_id = ? AND close_date IS NULL) + (SELECT COUNT(*) FROM cdm_loan WHERE party_id = ? AND close_date IS NULL AND charge_off_date IS NULL) AS open_accounts`,
      [partyId, partyId, partyId],
    );

    const deps = await q<{ account_id: number; deposit_category: string; open_date: string; maturity_date: string | null; balance: number; rate: number; balance_30d: number; fees_30d: number }>(
      `SELECT a.account_id, a.deposit_category, a.open_date, a.maturity_date, a.balance, a.rate, COALESCE(x.balance_30d, a.balance) AS balance_30d, COALESCE(x.fees_30d, 0) AS fees_30d
         FROM cdm_deposit_account a LEFT JOIN cdm_account_activity x ON x.account_kind = 'deposit' AND x.account_id = a.account_id
        WHERE a.party_id = ? AND a.close_date IS NULL ORDER BY a.balance DESC`,
      [partyId],
    );
    const loans = await q<{ loan_id: number; loan_category: string; open_date: string; balance: number; rate: number; days_delinquent: number; balance_30d: number; fees_30d: number }>(
      `SELECT l.loan_id, l.loan_category, l.open_date, l.balance, l.rate, l.days_delinquent, COALESCE(x.balance_30d, l.balance) AS balance_30d, COALESCE(x.fees_30d, 0) AS fees_30d
         FROM cdm_loan l LEFT JOIN cdm_account_activity x ON x.account_kind = 'loan' AND x.account_id = l.loan_id
        WHERE l.party_id = ? AND l.close_date IS NULL AND l.charge_off_date IS NULL AND l.balance > 0 ORDER BY l.balance DESC`,
      [partyId],
    );
    const [closed] = await q<{ n: number }>(
      `SELECT (SELECT COUNT(*) FROM cdm_deposit_account WHERE party_id = ? AND close_date BETWEEN ? AND ?) + (SELECT COUNT(*) FROM cdm_loan WHERE party_id = ? AND close_date BETWEEN ? AND ?) AS n`,
      [partyId, addDays(asOf, -90), asOf, partyId, addDays(asOf, -90), asOf],
    );
    const suggestions = await q<{ suggestion_id: number; product: string; referral_type_id: string | null; likelihood: number; reason: string }>('SELECT suggestion_id, product, referral_type_id, likelihood, reason FROM cdm_suggestion WHERE party_id = ? ORDER BY likelihood DESC, suggestion_id', [partyId]);
    const declines = await q<{ suggestion_id: number; product: string; suppressed_until: string; declined_by_name: string; declined_at: string }>(
      'SELECT suggestion_id, product, suppressed_until, declined_by_name, declined_at FROM mod_suggestion_decline WHERE party_id = ? AND reversed_at IS NULL AND suppressed_until >= ? ORDER BY declined_at DESC',
      [partyId, asOf],
    );
    const apps = await q<{ product: string; amount: number; status_group: 'Approved' | 'Denied' | 'Pending'; status_detail: string; applied_date: string; decided_date: string | null }>(
      // What the loan system says now: the pipeline's status and hold, so the profile and the pipeline agree.
      `SELECT a.product, a.amount, a.status_group, CASE WHEN a.status_group = 'Pending' AND (hr.label IS NOT NULL OR s.label IS NOT NULL) THEN CONCAT(COALESCE(s.label, a.status_detail), CASE WHEN hr.label IS NOT NULL THEN CONCAT(': ', LOWER(hr.label)) ELSE '' END) ELSE a.status_detail END AS status_detail, a.applied_date, a.decided_date
         FROM cdm_loan_application a LEFT JOIN mod_lap_status_map s ON s.status_code = a.status_code LEFT JOIN cdm_loan_app_hold ah ON ah.application_id = a.application_id LEFT JOIN mod_lap_hold_reason hr ON hr.hold_code = ah.hold_code
         WHERE a.party_id = ? AND a.applied_date >= ? ORDER BY a.applied_date DESC`,
      [partyId, addDays(asOf, -365)],
    );
    const [count] = await q<{ n: number }>('SELECT COUNT(*) AS n FROM cdm_interaction WHERE party_id = ?', [partyId]);
    const recent = await q<{ occurred_at: string; channel: string; kind: string; summary: string; employee_id: number | null }>('SELECT occurred_at, channel, kind, summary, employee_id FROM cdm_interaction WHERE party_id = ? ORDER BY occurred_at DESC LIMIT 10', [partyId]);
    const household = await q<{ party_id: number; first_name: string; last_name: string; branch: string }>(
      'SELECT p.party_id, p.first_name, p.last_name, b.name AS branch FROM cdm_party p JOIN cdm_location b ON b.int_id = p.primary_branch_id WHERE p.household_id = ? AND p.party_id <> ? ORDER BY p.party_id LIMIT 8',
      [base.household_id, partyId],
    );
    const staff = await this.staffNames();
    const day10 = (v: unknown) => String(v instanceof Date ? v.toISOString() : v).slice(0, 10);
    const [score] = await q<{ credit_score: number | null; loan_category: string; open_date: unknown }>('SELECT credit_score, loan_category, open_date FROM cdm_loan WHERE party_id = ? AND credit_score IS NOT NULL ORDER BY open_date DESC LIMIT 1', [partyId]);
    // What each charged off and has recovered since (ESP phase 2), where those tables are loaded.
    type ChargedOff = { loan_category: string; charge_off_date: unknown; original_amount: number; amount: number | null; recovered: number | null };
    const chargedOff = await q<ChargedOff>(
      'SELECT l.loan_category, l.charge_off_date, l.original_amount, c.amount, (SELECT SUM(r.amount) FROM cdm_loan_recovery r WHERE r.loan_id = l.loan_id) AS recovered FROM cdm_loan l LEFT JOIN cdm_loan_chargeoff c ON c.loan_id = l.loan_id WHERE l.party_id = ? AND l.charge_off_date IS NOT NULL ORDER BY l.charge_off_date DESC',
      [partyId],
    ).catch(() => q<ChargedOff>('SELECT loan_category, charge_off_date, original_amount, NULL AS amount, NULL AS recovered FROM cdm_loan WHERE party_id = ? AND charge_off_date IS NOT NULL ORDER BY charge_off_date DESC', [partyId]));
    // Month-end balances (ESP phase 4), where the snapshots are loaded.
    const months = await q<{ month_end: unknown; deposit_balance: number; loan_balance: number }>('SELECT month_end, deposit_balance, loan_balance FROM hist_person_month WHERE party_id = ? ORDER BY month_end', [partyId]).catch(() => []);
    // ESP phase 5: services on each share and loan, phone banking and the latest logins, where loaded.
    const serviceRows = await q<{ k: 'deposit' | 'loan'; id: number; name: string }>(
      `SELECT 'deposit' AS k, s.account_id AS id, t.name FROM cdm_deposit_service s JOIN cdm_service_type t ON t.service_id = s.service_id WHERE s.account_id IN (?) AND (s.removed IS NULL OR s.removed > ?)
       UNION ALL SELECT 'loan' AS k, s.loan_id AS id, t.name FROM cdm_loan_service s JOIN cdm_service_type t ON t.service_id = s.service_id WHERE s.loan_id IN (?) AND (s.removed IS NULL OR s.removed > ?) ORDER BY name`,
      [deps.length ? deps.map((d) => d.account_id) : [-1], asOf, loans.length ? loans.map((l) => l.loan_id) : [-1], asOf],
    ).catch(() => []);
    const servicesOf = (k: 'deposit' | 'loan', id: number) => [...new Set(serviceRows.filter((r) => r.k === k && Number(r.id) === id).map((r) => r.name))];
    const [phoneRow] = await q<{ since: unknown }>("SELECT MIN(s.added) AS since FROM cdm_account_service s JOIN cdm_account a ON a.account_number = s.account_number JOIN cdm_service_type t ON t.service_id = s.service_id WHERE a.primary_party_id = ? AND t.code = 'PHONE' AND s.removed IS NULL", [partyId]).catch(() => []);
    const [profitRow] = await q<{ n: number; p: number | null; lp: number | null; dp: number | null }>('SELECT COUNT(*) AS n, SUM(profit) AS p, SUM(loan_profit) AS lp, SUM(deposit_profit) AS dp FROM hist_person_profit_month WHERE party_id = ?', [partyId]).catch(() => []);
    const loginRows = await q<{ login_time: unknown; kind: string }>('SELECT login_time, kind FROM cdm_login WHERE party_id = ? ORDER BY login_time DESC LIMIT 5', [partyId]).catch(() => []);
    const cards = await q<{ kind: 'Debit' | 'Credit'; last4: string; status: string; opened: unknown; activated: unknown; closed: unknown; account_id: number }>('SELECT kind, last4, status, opened, activated, closed, account_id FROM cdm_card WHERE party_id = ? ORDER BY closed IS NOT NULL, opened DESC', [partyId]).catch(() => []);
    // The core's checking transactions, where they're loaded; a table that isn't there, or is empty for the
    // whole institution, means none are.
    const loaded = (await q<{ one: number }>('SELECT 1 AS one FROM cdm_transaction LIMIT 1', []).catch(() => [])).length > 0;
    // Where the core's checking transactions aren't loaded (the bank), the share transactions stand in.
    const shareTxns = loaded ? null : await q<{ post_date: unknown; description: string; amount: number; txn_type: string; account_id: number }>("SELECT t.posted AS post_date, c.description, t.amount, t.channel AS txn_type, t.account_id FROM cdm_share_transaction t JOIN cdm_transaction_code c ON c.code = t.code WHERE t.party_id = ? AND t.posted > ? ORDER BY t.posted DESC, t.txn_id DESC", [partyId, addDays(asOf, -90)]).catch(() => null);
    const txns = shareTxns ?? (loaded ? await q<{ post_date: unknown; description: string; amount: number; txn_type: string; account_id: number }>('SELECT post_date, description, amount, txn_type, account_id FROM cdm_transaction WHERE party_id = ? AND post_date > ? ORDER BY post_date DESC, txn_id DESC', [partyId, addDays(asOf, -90)]).catch(() => null) : null);
    const logged = await q<{ occurred_at: unknown; channel: string; kind: string; summary: string; logged_by: string }>('SELECT occurred_at, channel, kind, summary, logged_by FROM rm_interaction_log WHERE party_id = ? ORDER BY occurred_at DESC LIMIT 10', [partyId]).catch(() => []);
    const [usage] = await q<{ logins_90d: number; mobile_logins_90d: number; bill_payments_90d: number; mobile_deposits_90d: number; fees_90d: number }>('SELECT logins_90d, mobile_logins_90d, bill_payments_90d, mobile_deposits_90d, fees_90d FROM cdm_party_activity WHERE party_id = ?', [partyId]).catch(() => []);
    const surveys = await q<{ survey_date: unknown; kind: string; score: number; comment: string | null }>('SELECT survey_date, kind, score, comment FROM cdm_survey WHERE party_id = ? ORDER BY survey_date DESC LIMIT 5', [partyId]).catch(() => []);
    const notes = await q<{ kind: 'Comment' | 'Warning'; code: string | null; text: string; account_id: number | null; created: unknown; created_by: string }>('SELECT kind, code, text, account_id, created, created_by FROM cdm_account_comment WHERE party_id = ? AND active = 1 ORDER BY kind = \'Warning\' DESC, created DESC LIMIT 10', [partyId]).catch(() => []);
    const programRows = await q<{ tier: string; points: number; enrolled_on: unknown }>('SELECT tier, points, enrolled_on FROM rwd_member WHERE party_id = ?', [partyId]).catch(() => null);
    const ledger = programRows?.length ? await q<{ posted: unknown; description: string; points: number }>('SELECT posted, description, points FROM rwd_ledger WHERE party_id = ? ORDER BY posted DESC, entry_id DESC LIMIT 8', [partyId]) : [];
    const openRefs = await q<{ label: string | null; type_id: string; stage: string; assignee: string | null; created_at: unknown }>("SELECT t.label, c.type_id, c.stage, e.display_name AS assignee, c.created_at FROM esp_com_items c LEFT JOIN mod_ref_types t ON t.type_id = c.type_id LEFT JOIN cdm_employee e ON e.employee_id = c.assignee_employee_id WHERE c.party_id = ? AND c.stage NOT IN (?) ORDER BY c.created_at DESC LIMIT 10", [partyId, CLOSED_STAGES]).catch(() => []);
    const openTasks = await q<{ title: string; status: string; owner_name: string; due: unknown; created_at: unknown }>("SELECT title, status, owner_name, due, created_at FROM tsk_task WHERE party_id = ? AND status <> 'Done' ORDER BY due IS NULL, due LIMIT 10", [partyId]).catch(() => []);
    // Calendar events about the person, from today on, whoever has them in their diary.
    const meetings = await q<{ title: string; starts_at: string; owner_name: string; created_at: unknown }>("SELECT title, DATE_FORMAT(starts_at, '%Y-%m-%d %H:%i') AS starts_at, owner_name, created_at FROM cal_event WHERE party_id = ? AND status = 'Scheduled' AND starts_at >= CURDATE() ORDER BY starts_at LIMIT 6", [partyId]).catch(() => []);
    const onbTasks = await q<{ touch: string; status: string; owner: string | null; due: unknown }>("SELECT t.touch, t.status, e.display_name AS owner, t.due FROM onb_task t LEFT JOIN cdm_employee e ON e.employee_id = t.assignee_employee_id WHERE t.party_id = ? AND t.status = 'Open' ORDER BY t.due LIMIT 6", [partyId]).catch(() => []);
    const [aboutRow] = await q<{ employer: string | null; occupation: string | null; income_band: string | null; years_employed: number | null; interests: unknown; life_events: unknown; goals: unknown }>('SELECT employer, occupation, income_band, years_employed, interests, life_events, goals FROM cdm_party_profile WHERE party_id = ?', [partyId]).catch(() => []);
    const parsed = <T>(v: unknown, d: T): T => (v === null || v === undefined ? d : ((typeof v === 'string' ? JSON.parse(v) : v) as T));
    const shared = await q<{ account_kind: 'deposit' | 'loan'; account_id: number; role: string; cat: string; balance: number; first_name: string; last_name: string }>(
      `SELECT o.account_kind, o.account_id, o.role, COALESCE(d.deposit_category, l.loan_category) AS cat, COALESCE(d.balance, l.balance) AS balance, pp.first_name, pp.last_name
         FROM cdm_account_owner o LEFT JOIN cdm_deposit_account d ON o.account_kind = 'deposit' AND d.account_id = o.account_id AND d.close_date IS NULL
         LEFT JOIN cdm_loan l ON o.account_kind = 'loan' AND l.loan_id = o.account_id AND l.close_date IS NULL AND l.charge_off_date IS NULL
         JOIN cdm_party pp ON pp.party_id = COALESCE(d.party_id, l.party_id)
        WHERE o.party_id = ? AND o.role IN ('Joint', 'Co-borrower', 'Authorized signer') ORDER BY o.account_kind, COALESCE(d.balance, l.balance) DESC LIMIT 20`,
      [partyId],
    ).catch(() => []);
    const coOwnerRows = await q<{ account_id: number; role: string; first_name: string; last_name: string }>(
      `SELECT o.account_id, o.role, p2.first_name, p2.last_name FROM cdm_account_owner o JOIN cdm_party p2 ON p2.party_id = o.party_id
        WHERE o.role <> 'Primary' AND ((o.account_kind = 'deposit' AND o.account_id IN (SELECT account_id FROM cdm_deposit_account WHERE party_id = ? AND close_date IS NULL)) OR (o.account_kind = 'loan' AND o.account_id IN (SELECT loan_id FROM cdm_loan WHERE party_id = ? AND close_date IS NULL)))`,
      [partyId, partyId],
    ).catch(() => []);
    const creditRows = await q<{ as_of: unknown; score_type: string; score: number; source: string }>('SELECT as_of, score_type, score, source FROM cdm_credit_score_history WHERE party_id = ? ORDER BY as_of DESC LIMIT 12', [partyId]).catch(() => []);
    // The newest credit pull, and how far it has fallen in a year (the same measure as the score-drop list).
    const fico = creditRows.filter((c) => c.score_type === 'FICO 8').map((c) => ({ at: String(c.as_of instanceof Date ? c.as_of.toISOString() : c.as_of).slice(0, 10), score: Number(c.score) })).reverse();
    const latestPull = fico.at(-1);
    const yearBefore = scoreAYearBefore(fico);
    const [verified] = await q<{ verified_at: unknown; channel: string; result: string; by_name: string }>('SELECT verified_at, channel, result, by_name FROM rm_verification WHERE party_id = ? ORDER BY verified_at DESC LIMIT 1', [partyId]).catch(() => []);
    // ESP phase 1: the person's details, household and loan terms. A build without those tables has none.
    const [detailRow] = await q<{ preferred_name: string | null; language: string; deceased_date: unknown; marketing_opt_out: number; city: string; state: string; zip: string; household: string | null }>(
      'SELECT d.preferred_name, d.language, d.deceased_date, d.marketing_opt_out, a.city, a.state, a.zip, h.name AS household FROM cdm_party_detail d JOIN cdm_party_address a ON a.party_id = d.party_id LEFT JOIN cdm_household h ON h.household_id = ? WHERE d.party_id = ?',
      [base.household_id, partyId],
    ).catch(() => []);
    const termRows = loans.length
      ? await q<{ loan_id: number; structure: string; rate_type: string; apr: number; payment_amount: number; payment_due_date: unknown; credit_limit: number | null }>('SELECT loan_id, structure, rate_type, apr, payment_amount, payment_due_date, credit_limit FROM cdm_loan_terms WHERE loan_id IN (?)', [loans.map((l) => l.loan_id)]).catch(() => [])
      : [];
    const termsOf = new Map(termRows.map((t) => [Number(t.loan_id), { payment: Number(t.payment_amount), due: t.payment_due_date ? day10(t.payment_due_date) : null, apr: Number(t.apr), rateType: t.rate_type, structure: t.structure, creditLimit: t.credit_limit === null ? null : Number(t.credit_limit) }]));
    const label = (c: string) => LOAN_LABEL[c] ?? c;
    const line = (kind: 'deposit' | 'loan', id: number, name: string, r: { balance: number; balance_30d: number; fees_30d: number; rate: number; open_date: string }, extra: Partial<AccountLine> = {}): AccountLine => ({
      kind,
      name,
      suffix: String(id % 10_000).padStart(4, '0'),
      relationship: 'Primary',
      balance: r.balance,
      balance30d: r.balance_30d,
      fees30d: r.fees_30d,
      rate: r.rate,
      opened: r.open_date,
      ...extra,
    });
    const withServices = (k: 'deposit' | 'loan', id: number) => (serviceRows.length ? { services: servicesOf(k, id) } : {});
    const depositLines = deps.map((d) => line('deposit', d.account_id, d.deposit_category, d, { ...(d.maturity_date ? { maturity: d.maturity_date } : {}), ...withServices('deposit', d.account_id) }));
    const loanLines = loans.map((l) => line('loan', l.loan_id, label(l.loan_category), l, { daysPastDue: l.days_delinquent, ...(termsOf.has(l.loan_id) ? { terms: termsOf.get(l.loan_id)! } : {}), ...withServices('loan', l.loan_id) }));
    const held = new Set([...deps.map((d) => d.deposit_category), ...loans.map((l) => l.loan_category)]);
    const heldLabels = new Set([...held].map((c) => label(c).toLowerCase()));
    const totals = { deposits: depositLines.reduce((s, a) => s + a.balance, 0), loans: loanLines.reduce((s, a) => s + a.balance, 0), accounts: depositLines.length + loanLines.length, products: held.size };

    const digital = [
      { id: 'online_banking', label: 'Online banking', since: base.online_banking_since },
      { id: 'mobile', label: 'Mobile app', since: base.mobile_since },
      { id: 'mobile_deposit', label: 'Mobile deposit', since: base.mobile_deposit_since },
      { id: 'estatements', label: 'eStatements', since: base.estatements_since },
      { id: 'bill_pay', label: 'Bill pay', since: base.bill_pay_since },
    ].map((d) => ({ ...d, enrolled: d.since !== null }));
    const directDeposit = { status: base.direct_deposit_status, changed: base.direct_deposit_changed };

    const opened = [...deps.map((d) => ({ kind: 'deposit' as const, at: d.open_date })), ...loans.map((l) => ({ kind: 'loan' as const, at: l.open_date })), ...digital.filter((d) => d.since).map((d) => ({ kind: 'service' as const, at: d.since! }))];
    const growth = ([30, 60, 90] as const).map((days) => {
      const from = addDays(asOf, -days);
      const inWindow = opened.filter((o) => o.at > from && o.at <= asOf);
      const n = (k: string) => inWindow.filter((o) => o.kind === k).length;
      return { days, total: inWindow.length, services: n('service'), loan: n('loan'), deposit: n('deposit') };
    });

    const attrition: AttritionScore = { score: base.score, band: attritionBand(base.score), factors: json<ScoreFactor[]>(base.factors), model: base.model_version, runDate: base.run_date };
    const suppressed = new Set(declines.map((d) => d.suggestion_id));
    // Active suggestions at or above the threshold, without products already held or declined [BK p11, CA-30].
    // Nothing is sold to someone who has died: their accounts wait for the estate.
    const deceased = Boolean(detailRow?.deceased_date);
    // The newest credit pull and the year behind it decide, with late loans, whether credit is offered.
    const fell = scoreHold(fico);
    const creditHold = chargedOff.length > 0 || loans.some((l) => l.days_delinquent >= PAST_DUE_HOLD_DAYS)
      ? 'No loan or card offers while a loan is past due or charged off'
      : fell !== null ? `Loan and card offers are held: the credit score fell ${fell} points in a year` : null;
    const opportunities = suggestions
      .filter((s) => !deceased && s.likelihood >= OPPORTUNITY_THRESHOLD && !suppressed.has(s.suggestion_id) && !heldLabels.has(s.product.toLowerCase()) && !(creditHold && CREDIT_PRODUCTS.includes(s.product)))
      .map((s) => ({ suggestionId: s.suggestion_id, product: s.product, likelihood: s.likelihood, reason: s.reason, referralTypeId: s.referral_type_id }));

    const alerts: MemberProfile['alerts'] = [];
    if (attrition.band === 'High') alerts.push({ code: 'attrition_high', label: `High attrition risk (${attrition.score}/10)`, tone: 'danger' });
    const now = totals.deposits;
    const before = depositLines.reduce((s, a) => s + a.balance30d, 0);
    if (before > 0 && (now - before) / before <= -0.25) alerts.push({ code: 'balance_drop', label: `Deposits down ${Math.round(((before - now) / before) * 100)}% in 30 days`, tone: 'warning' });
    for (const d of depositLines.filter((a) => a.maturity && a.maturity >= asOf && a.maturity <= addDays(asOf, 30))) alerts.push({ code: 'certificate_maturing', label: `${d.name} …${d.suffix} matures ${longDate(d.maturity!)}`, tone: 'warning' });
    if (closed && closed.n > 0) alerts.push({ code: 'closed_accounts', label: `${closed.n} account${closed.n === 1 ? '' : 's'} closed in the last 90 days`, tone: 'info' });
    for (const l of loanLines.filter((a) => (a.daysPastDue ?? 0) >= 30)) alerts.push({ code: 'delinquent', label: `${l.name} …${l.suffix} is ${l.daysPastDue} days past due`, tone: 'danger' });
    if (latestPull && yearBefore && yearBefore.score - latestPull.score >= 40 && loanLines.some((l) => l.balance > 0)) alerts.push({ code: 'score_drop', label: `Credit score fell ${yearBefore.score - latestPull.score} points in a year, ${yearBefore.score} to ${latestPull.score}`, tone: 'warning' });
    // ESP phase 7: the newest events the core raised on the person and their accounts, of kinds not shown above.
    const events = await q<{ code: string; color: string; description: string; event_date: unknown }>(
      `SELECT t.code, t.color, x.description, x.event_date FROM (
          SELECT aa.type_id, aa.description, aa.event_date FROM cdm_account_alert aa JOIN cdm_account a ON a.account_number = aa.account_number WHERE a.primary_party_id = ?
          UNION ALL SELECT pa.type_id, pa.description, pa.event_date FROM cdm_person_alert pa WHERE pa.party_id = ?) x
         JOIN cdm_alert_type t ON t.type_id = x.type_id
        WHERE t.code IN ('LARGE_DEPOSIT', 'LARGE_WITHDRAWAL', 'OVERDRAFT', 'DD_STOPPED', 'BIRTHDAY') AND x.event_date > ? ORDER BY x.event_date DESC LIMIT 3`,
      [partyId, partyId, addDays(asOf, -30)],
    ).catch(() => []);
    const TONE: Record<string, Tone> = { green: 'success', red: 'danger', amber: 'warning', blue: 'info' };
    for (const e of events) alerts.push({ code: e.code.toLowerCase(), label: e.description.slice(0, 120), tone: TONE[e.color] ?? 'info' });

    const stamp = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v).replace(' ', 'T')).slice(0, 19);
    const interactions = [
      ...logged.map((i) => ({ at: stamp(i.occurred_at), channel: i.channel, kind: i.kind, summary: i.summary.slice(0, 200), by: i.logged_by })),
      ...declines.map((d) => ({ at: d.declined_at.replace(' ', 'T').slice(0, 19), channel: 'DI', kind: 'Offer declined', summary: `Declined the ${d.product} offer`, by: d.declined_by_name })),
      ...recent.map((i) => ({ at: i.occurred_at.replace(' ', 'T'), channel: i.channel, kind: i.kind, summary: i.summary, by: i.employee_id ? (staff.get(i.employee_id) ?? null) : null })),
    ].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 10);

    return {
      partyId,
      token: this.token(partyId),
      person: this.person,
      name: party.name,
      firstName: party.firstName,
      last4: party.last4,
      branch: party.branch,
      joined: base.join_date,
      segment: base.segment_code,
      isMember: base.is_member === 1,
      asOf: build,
      alerts,
      deposits: depositLines,
      loans: loanLines,
      totals,
      digital,
      directDeposit,
      lastLogin: base.last_login,
      growth,
      crossSell: held.size,
      attrition,
      opportunities,
      creditHold,
      declined: declines.map((d) => ({ product: d.product, until: d.suppressed_until, by: d.declined_by_name })),
      applications: {
        approved: apps.filter((a) => a.status_group === 'Approved').length,
        denied: apps.filter((a) => a.status_group === 'Denied').length,
        pending: apps.filter((a) => a.status_group === 'Pending').length,
        items: apps.map((a) => ({ product: a.product, amount: a.amount, status: a.status_group, detail: a.status_detail, applied: a.applied_date, decided: a.decided_date })),
      },
      interactions: { total: (count?.n ?? 0) + declines.length + logged.length, items: interactions },
      // Shown as DI's ontology says each can be (phase 10): j•••@mail.com, (•••) •••-4821.
      contact: { email: showProperty(ontology(), 'member.email', base.email), phone: showProperty(ontology(), 'member.phone', base.phone), preferred: base.preferred_channel },
      // Household members outside the purview are counted, never named (spec 20.7).
      household: household.map((h) => {
        const inPurview = !ctx.purviewBranches || ctx.purviewBranches.includes(h.branch);
        return inPurview ? { name: `${h.first_name} ${h.last_name}`, branch: h.branch, last4: last4Of(h.party_id), inPurview } : { name: null, branch: null, last4: null, inPurview };
      }),
      identity: (() => {
        const birthDate = day10(base.birth_date);
        const b = new Date(`${birthDate}T00:00:00Z`);
        const a = new Date(`${asOf}T00:00:00Z`);
        const age = a.getUTCFullYear() - b.getUTCFullYear() - (a.getUTCMonth() < b.getUTCMonth() || (a.getUTCMonth() === b.getUTCMonth() && a.getUTCDate() < b.getUTCDate()) ? 1 : 0);
        return { born: showProperty(ontology(), 'member.birth_date', birthDate), age, generation: generationOf(birthDate) };
      })(),
      standing: {
        segmentGroup: /business|commercial/i.test(base.segment_code) ? 'Business' : 'Consumer',
        openingBranch: opening?.branch ?? null,
        openedOn: opening ? day10(opening.open_date) : null,
        indirectLoans: Number(flags?.indirect ?? 0),
        closed: Number(flags?.open_accounts ?? 0) === 0,
      },
      creditScore: latestPull && (!score?.credit_score || latestPull.at >= day10(score.open_date)) ? { score: latestPull.score, asOf: latestPull.at, from: 'the latest credit pull' } : score?.credit_score ? { score: score.credit_score, asOf: day10(score.open_date), from: `the ${label(score.loan_category).toLowerCase()} application` } : null,
      chargeOffs: { count: chargedOff.length, original: chargedOff.reduce((s, x) => s + Number(x.original_amount), 0), items: chargedOff.map((x) => ({ product: label(x.loan_category), chargedOff: day10(x.charge_off_date), original: Number(x.original_amount), amount: x.amount === null ? null : Number(x.amount), recovered: Number(x.recovered ?? 0) })) },
      balanceHistory: months.map((x) => ({ monthEnd: day10(x.month_end), deposits: Number(x.deposit_balance), loans: Number(x.loan_balance) })),
      logins: loginRows.map((r) => ({ at: (r.login_time instanceof Date ? r.login_time.toISOString() : String(r.login_time)).slice(0, 16).replace('T', ' '), kind: r.kind })),
      phoneBanking: phoneRow?.since ? day10(phoneRow.since) : null,
      profit: profitRow && Number(profitRow.n) ? { months: Number(profitRow.n), total: Math.round(Number(profitRow.p)), loans: Math.round(Number(profitRow.lp)), deposits: Math.round(Number(profitRow.dp)) } : null,
      cards: cards.map((k) => ({ kind: k.kind, last4: k.last4, status: k.status, opened: day10(k.opened), activated: k.activated ? day10(k.activated) : null, closed: k.closed ? day10(k.closed) : null, account: String(k.account_id % 10_000).padStart(4, '0') })),
      transactions: txns === null ? null : { total90d: txns.length, items: txns.slice(0, 15).map((t) => ({ date: day10(t.post_date), description: t.description.slice(0, 80), amount: Number(t.amount), type: t.txn_type, account: `Checking …${String(t.account_id % 10_000).padStart(4, '0')}` })) },
      usage: usage ? { logins90d: Number(usage.logins_90d), mobileLogins90d: Number(usage.mobile_logins_90d), billPayments90d: Number(usage.bill_payments_90d), mobileDeposits90d: Number(usage.mobile_deposits_90d), fees90d: Number(usage.fees_90d), estatementAccounts: base.estatements_since ? deps.filter((d) => day10(d.open_date) <= day10(base.estatements_since)).length || deps.length : 0, depositAccounts: deps.length } : null,
      surveys: surveys.map((x) => ({ date: day10(x.survey_date), kind: x.kind, score: Number(x.score), comment: x.comment })),
      notes: notes.map((x) => ({ kind: x.kind, code: x.code, text: x.text, account: x.account_id === null ? null : (() => { const d = deps.find((a) => a.account_id === x.account_id); return d ? `${d.deposit_category} …${String(d.account_id % 10_000).padStart(4, '0')}` : `Account …${String(x.account_id % 10_000).padStart(4, '0')}`; })(), created: day10(x.created), by: x.created_by })),
      rewards: programRows === null ? undefined : programRows.length ? { tier: programRows[0]!.tier, points: Number(programRows[0]!.points), enrolled: day10(programRows[0]!.enrolled_on), ledger: ledger.map((x) => ({ date: day10(x.posted), description: x.description, points: Number(x.points) })) } : null,
      workflows: [
        ...openRefs.map((r) => ({ kind: 'Referral' as const, title: `${r.label ?? r.type_id} referral`, status: r.stage, owner: r.assignee, due: null, opened: day10(r.created_at) })),
        ...openTasks.map((t) => ({ kind: 'Task' as const, title: t.title, status: t.status, owner: t.owner_name, due: t.due ? day10(t.due) : null, opened: day10(t.created_at) })),
        ...meetings.map((m) => ({ kind: 'Meeting' as const, title: m.title, status: `Scheduled, ${m.starts_at.slice(11)}`, owner: m.owner_name, due: m.starts_at.slice(0, 10), opened: day10(m.created_at) })),
        ...onbTasks.map((t) => ({ kind: 'Onboarding' as const, title: `Onboarding: ${t.touch}`, status: t.status, owner: t.owner, due: day10(t.due), opened: day10(t.due) })),
      ],
      about: aboutRow ? { employer: aboutRow.employer, occupation: aboutRow.occupation, incomeBand: aboutRow.income_band, yearsEmployed: aboutRow.years_employed === null ? null : Number(aboutRow.years_employed), interests: parsed<string[]>(aboutRow.interests, []), lifeEvents: parsed<{ event: string; date: string }[]>(aboutRow.life_events, []), goals: parsed<string[]>(aboutRow.goals, []) } : null,
      sharedAccounts: shared.map((s) => ({ kind: s.account_kind, name: s.account_kind === 'loan' ? label(s.cat) : s.cat, suffix: String(s.account_id % 10_000).padStart(4, '0'), role: s.role, primary: `${s.first_name} ${s.last_name}`, balance: Number(s.balance) })),
      coOwners: coOwnerRows.map((c) => ({ suffix: String(c.account_id % 10_000).padStart(4, '0'), name: `${c.first_name} ${c.last_name}`, role: c.role })),
      creditHistory: creditRows.map((c) => ({ date: day10(c.as_of), type: c.score_type, score: Number(c.score), source: c.source })),
      ...(detailRow
        ? { details: { preferredName: detailRow.preferred_name, language: detailRow.language, deceased: detailRow.deceased_date ? day10(detailRow.deceased_date) : null, marketingOptOut: Number(detailRow.marketing_opt_out) === 1, place: `${detailRow.city}, ${detailRow.state} ${showProperty(ontology(), 'member.zip', detailRow.zip)}`, householdName: detailRow.household } }
        : {}),
      lastVerification: verified ? { at: String(verified.verified_at instanceof Date ? verified.verified_at.toISOString() : verified.verified_at).slice(0, 16).replace(' ', 'T'), channel: verified.channel, result: verified.result, by: verified.by_name } : null,
    };
  }

  /**
   * relationship.next_best_conversation: topics ranked by a fixed rule (spec 24.15): open service
   * issues, then pending applications, then retention risk, then product opportunities, then digital
   * adoption gaps. The model writes the talking points; it never reorders or adds topics.
   */
  nextBestConversation(p: MemberProfile): Topic[] {
    const topics: Omit<Topic, 'id'>[] = [];
    // A loan behind comes before anything else, and nothing about digital sign-ups is raised beside it.
    const late = p.details?.deceased ? undefined : p.loans.filter((l) => (l.daysPastDue ?? 0) >= PAST_DUE_HOLD_DAYS).sort((a, b) => b.daysPastDue! - a.daysPastDue!)[0];
    if (late) topics.push({ kind: 'open_issue', headline: `${late.name} …${late.suffix} is ${late.daysPastDue} days past due`, reason: 'Start with this; loan and card offers are held back while it is past due' });
    for (const a of p.applications.items.filter((x) => x.status === 'Pending')) {
      topics.push({ kind: 'pending_application', headline: `${a.product} application is pending`, reason: `Applied ${longDate(a.applied)} for ${usd(a.amount)}; status: ${a.detail.toLowerCase()}` });
    }
    // For someone who has died, only open business is a topic: no retention or sales pitch, no digital nudges.
    if (p.details?.deceased) return topics.slice(0, 5).map((t, i) => ({ ...t, id: `T${i + 1}` }));
    if (p.attrition.band !== 'Low') {
      const top = p.attrition.factors.filter((f) => f.weight > 0).slice(0, 2).map((f) => f.label.charAt(0).toLowerCase() + f.label.slice(1));
      topics.push({ kind: 'retention_risk', headline: `${p.attrition.band} attrition risk`, reason: `Attrition score ${p.attrition.score} on a 0–10 scale; reason: ${top.join('; ') || 'model estimate'}` });
    }
    for (const o of p.opportunities.slice(0, 2)) {
      topics.push({ kind: 'product_opportunity', headline: `Next best product: ${o.product}`, reason: `Likelihood ${o.likelihood} of 10; ${o.reason.charAt(0).toLowerCase()}${o.reason.slice(1)}`, refer: o.referralTypeId ? { product: o.product, referralTypeId: o.referralTypeId } : undefined });
    }
    const gaps = p.digital.filter((d) => !d.enrolled && (d.id === 'estatements' || d.id === 'mobile')).map((d) => d.label);
    if (p.deposits.some((d) => d.name === 'Checking') && p.directDeposit.status !== 'active') gaps.push('direct deposit');
    if (gaps.length && !late) topics.push({ kind: 'digital_gap', headline: `Not enrolled in ${gaps.join(', ')}`, reason: `Digital use shows ${gaps.join(', ')} not set up` });
    return topics.slice(0, 5).map((t, i) => ({ ...t, id: `T${i + 1}` }));
  }

  /** predictive.scores.explain: the main factors and the model's last run date (FE-RM-002). */
  explain(p: MemberProfile, score: 'attrition' | 'next_best') {
    if (score === 'attrition') return { score: 'Attrition risk', value: `${p.attrition.score} of 10 (${p.attrition.band})`, factors: p.attrition.factors.map((f) => ({ label: f.label, effect: f.weight > 0 ? `raises the score by ${f.weight}` : `lowers the score by ${-f.weight}` })), model: p.attrition.model, runDate: p.attrition.runDate };
    return { score: 'Next best product', value: p.opportunities[0] ? `${p.opportunities[0].product} (${p.opportunities[0].likelihood} of 10)` : (p.creditHold ?? 'No product at or above the threshold'), factors: p.opportunities.map((o) => ({ label: `${o.product}: ${o.likelihood} of 10`, effect: o.reason })), model: SCORE_MODELS.nextBest, runDate: SCORE_MODELS.runDate };
  }

  /** The suggestion a "declined" request refers to, by product name, among the active ones. */
  async findSuggestion(partyId: number, product: string, ctx: CoreContext): Promise<Opportunity | null> {
    const p = await this.profile(partyId, ctx);
    const want = product.trim().toLowerCase();
    return p.opportunities.find((o) => o.product.toLowerCase() === want) ?? p.opportunities.find((o) => o.product.toLowerCase().includes(want) || want.includes(o.product.toLowerCase())) ?? null;
  }

  /**
   * relationship.suggestion.decline: suppresses the suggestion for 90 days and records it as an
   * interaction (spec 17.2). Idempotent on the approval ID, like every approved write.
   */
  async decline(d: { partyId: number; suggestionId: number; product: string }, meta: { approvalId: string; userId: string; userName: string }, ctx: CoreContext) {
    await this.party(d.partyId, ctx);
    const build = await this.buildInfo();
    const until = addDays(build.date, DECLINE_DAYS);
    await this.pool.query(
      `INSERT INTO mod_suggestion_decline (party_id, suggestion_id, product, declined_by, declined_by_name, declined_at, suppressed_until, approval_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE decline_id = decline_id`,
      [d.partyId, d.suggestionId, d.product, meta.userId, meta.userName, sqlTime(new Date()), until, meta.approvalId],
    );
    return { product: d.product, until };
  }
}

