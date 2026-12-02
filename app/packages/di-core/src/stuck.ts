// Stuck loan applications (Scenario 2): why each one is stuck, in what order to work them, the
// counteroffers that fit credit policy, and how approved loans turn into funded ones. Every reason and
// figure is worked out here from the loan system, the credit report and the member's own records; the
// agents only word it. DI makes no credit decision, changes nothing in the loan system and contacts
// nobody: its one write is the outcome a person records.
import type { Pool } from '@dinext/tenant-db';
import { memberNumber } from './relationship.ts';
import { workToday } from './tasks.ts';

const rows = async <T>(pool: Pool, sql: string, params: unknown[] = []) => (await pool.query(sql, params))[0] as T[];
const day = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v ?? '')).slice(0, 10);
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const between = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
/** "2026-10-24" as "Oct 24". */
export const shortDay = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const usd = (n: number) => `$${Math.round(n).toLocaleString('en-US')}`;

/** Regulation B: notice of action, or of what is missing, within 30 days of an incomplete application. */
export const NOTICE_DAYS = 30;
/** From this day DI offers to draft the notice. */
export const DRAFT_NOTICE_FROM = 21;
/** Regulation B: after a counteroffer the member hasn't accepted or used, notice within 90 days. */
export const COUNTER_NOTICE_DAYS = 90;
/** From this many days before it ends, a counteroffer's clock is today's work. */
const COUNTER_WARN_DAYS = 14;
/** An approval not funded after this many days is worth asking about. */
export const UNFUNDED_AFTER = 10;
/** A dealer's inquiry or a similar signal counts as "shopping now" for this long. */
const FRESH_SIGNAL_DAYS = 7;

export type StuckReason = 'shopping' | 'structure' | 'identity' | 'unfunded' | 'waiting' | 'offered' | 'moving';
/** Outcomes a person records. The first four keep the application open; the last three end it in DI's queue. */
export const OUTCOMES = ['documents_received', 'counter_offered', 'counter_accepted', 'not_reached', 'financed_elsewhere', 'withdrawn', 'incomplete'] as const;
export type StuckOutcome = (typeof OUTCOMES)[number];
const CLOSING: StuckOutcome[] = ['financed_elsewhere', 'withdrawn', 'incomplete'];
/** What a person recorded that changes where an open application stands. */
const PROGRESS: StuckOutcome[] = ['documents_received', 'counter_offered', 'counter_accepted'];
type Progress = { outcome: StuckOutcome; on: string };

export interface CreditPolicy {
  maxDti: number;
  rate: number;
  term: number;
  consolidationTerm: number;
  /** "unconfirmed" until the credit policy owner says payroll deposits can stand in for pay stubs. */
  payrollProvesIncome: string;
}

export interface Card {
  creditor: string;
  balance: number;
  apr: number;
  payment: number;
}

/** "COASTAL ENERGY CO" as a feed sends it, read as "Coastal Energy Co". */
export const tidyName = (s: string) => (s === s.toUpperCase() ? s.toLowerCase().replace(/(^|[\s(-])([a-z])/g, (_, a: string, b: string) => a + b.toUpperCase()) : s);

export interface CounterOption {
  key: 'asked' | 'smaller' | 'consolidate';
  label: string;
  amount: number;
  months: number;
  payment: number;
  /** The change to what they pay each month today. */
  monthlyChange: number;
  dti: number;
  fits: boolean;
  /** Interest over the whole term. */
  interest: number;
  /** Interest saved in the first year, when a dearer balance is paid off. */
  saves: number | null;
  /** The balance this option pays off. */
  paysOff: { creditor: string; balance: number; apr: number; payment: number } | null;
}

/** The level monthly payment on an amount at an annual rate over a number of months. */
export function monthlyPayment(amount: number, apr: number, months: number) {
  const r = apr / 100 / 12;
  return r === 0 ? amount / months : (amount * r) / (1 - (1 + r) ** -months);
}

const pct = (n: number) => Math.round(n * 1000) / 10;

/**
 * The loan as asked and the two ways it can fit policy: a smaller amount (in $500 steps), and a larger
 * loan that pays off a dearer card. An underwriter decides; these are only what the figures allow.
 */
export function counterOptions(p: { amount: number; income: number; debt: number; policy: CreditPolicy; cards: Card[] }): CounterOption[] {
  const { policy } = p;
  const option = (key: CounterOption['key'], label: string, amount: number, months: number, paidOff: Card | null): CounterOption => {
    const payment = monthlyPayment(amount, policy.rate, months);
    const change = payment - (paidOff?.payment ?? 0);
    const dti = pct((p.debt + change) / p.income);
    return { key, label, amount, months, payment: Math.round(payment), monthlyChange: Math.round(change), dti, fits: dti <= policy.maxDti, interest: Math.round(payment * months - amount), saves: paidOff ? Math.round((paidOff.balance * (paidOff.apr - policy.rate)) / 100) : null, paysOff: paidOff ? { creditor: paidOff.creditor, balance: paidOff.balance, apr: paidOff.apr, payment: paidOff.payment } : null };
  };
  const out = [option('asked', `As asked: ${usd(p.amount)}`, p.amount, policy.term, null)];
  for (let amount = Math.ceil(p.amount / 500) * 500 - 500; amount >= 500; amount -= 500) {
    const smaller = option('smaller', `A: ${usd(amount)} instead`, amount, policy.term, null);
    if (smaller.fits) {
      out.push(smaller);
      break;
    }
  }
  const card = [...p.cards].filter((c) => c.apr > policy.rate && c.balance > 0).sort((a, b) => b.apr - a.apr)[0];
  if (card) out.push(option('consolidate', `B: ${usd(p.amount + card.balance)}, paying off the ${card.apr}% ${card.creditor}`, p.amount + card.balance, policy.consolidationTerm, card));
  return out;
}

export interface StuckApp {
  applicationId: number;
  partyId: number;
  name: string;
  memberNumber: string;
  last4: string;
  branch: string;
  owner: string;
  ownerId: number;
  product: string;
  category: string;
  amount: number;
  statusCode: string;
  status: string;
  applied: string;
  since: string;
  days: number;
  reason: StuckReason;
  /** The reason in one sentence, with its dates. */
  why: string;
  risk: string;
  due: 'Today by noon' | 'Today' | 'This week';
  /** Day of the notice clock, for an application still incomplete. */
  notice: { day: number; due: string } | null;
  /** A counteroffer the member hasn't answered, and the last day for a notice about it. */
  counter: { on: string; due: string } | null;
}

export interface Evidence {
  date: string | null;
  what: string;
  source: string;
}

export interface Payroll {
  from: string;
  /** The latest deposit. */
  each: number;
  low: number;
  high: number;
  first: string;
  last: string;
  count: number;
  /** The typical days between deposits. */
  every: number | null;
  deposits: { date: string; amount: number }[];
}

export interface StuckDetail extends StuckApp {
  asOf: string;
  evidence: Evidence[];
  payroll: Payroll | null;
  /** A document asked for and not received. */
  openCondition: string | null;
  /** The recorded outcome that ended it in DI, if one did. */
  closed: StuckOutcome | null;
  policy: CreditPolicy | null;
  options: CounterOption[] | null;
  /** What the loan system says it is waiting on. */
  hold: { label: string; nextStep: string } | null;
  approvalExpires: string | null;
  rate: number | null;
  term: number | null;
  outcomes: { outcome: StuckOutcome; lenderType: string | null; note: string | null; by: string; on: string }[];
}

export interface PullThrough {
  asOf: string;
  days: number;
  categories: { category: string; approved: number; funded: number; late: number }[];
  /** Approved, still not funded and not recorded as lost, largest first. */
  unfunded: { applicationId: number; name: string; amount: number; product: string; decided: string; scheduled: string | null; category: string }[];
  /** Applications that ended without a loan in the period, newest record first. */
  lost: { applicationId: number; name: string; outcome: StuckOutcome; lenderType: string | null; category: string }[];
}

export interface StuckWho {
  /** Their own applications only, for a loan officer who leads nobody. */
  employeeId?: number;
  /** The branches they may see; null for every branch. */
  branches: string[] | null;
}

interface Row {
  application_id: number;
  party_id: number;
  first_name: string;
  last_name: string;
  branch: string;
  owner: string | null;
  owner_employee_id: number;
  product: string;
  loan_category: string;
  amount: unknown;
  status_code: string;
  status: string;
  applied_date: unknown;
  status_since: unknown;
  decided_date: unknown;
  stall_days: number | null;
  hold_label: string | null;
  next_step: string | null;
  monthly_income: unknown;
  monthly_debt: unknown;
  rate: unknown;
  term_months: unknown;
  approval_expires: unknown;
}

interface Signal {
  application_id: number;
  signal_date: unknown;
  kind: string;
  detail: string;
  source: string;
}

interface Condition {
  application_id: number;
  label: string;
  requested_on: unknown;
  times_opened: number;
  last_opened_on: unknown;
  received_on: unknown;
}

/** "Asked Oct 21 for two recent pay stubs; they opened the request twice but haven't sent them." */
export function askedFor(c: { label: string; requested_on: unknown; times_opened: number }) {
  const what = c.label.replace(/^[A-Z](?=[a-z])/, (x) => x.toLowerCase());
  const it = /s$| and /.test(what) ? 'them' : 'it';
  const opened = c.times_opened === 0 ? 'they haven’t opened the request or sent' : `they opened the request ${c.times_opened === 1 ? 'once' : c.times_opened === 2 ? 'twice' : `${c.times_opened} times`} but haven’t sent`;
  return `Asked ${shortDay(day(c.requested_on))} for ${what}; ${opened} ${it}.`;
}

const APP_SQL = `SELECT a.application_id, a.party_id, p.first_name, p.last_name, l.name AS branch, e.display_name AS owner, a.owner_employee_id, a.product, a.loan_category, a.amount,
    a.status_code, m.label AS status, a.applied_date, a.status_since, a.decided_date, COALESCE(t.days, m.stall_days) AS stall_days,
    r.label AS hold_label, r.next_step, d.monthly_income, d.monthly_debt, d.rate, d.term_months, d.approval_expires
  FROM cdm_loan_application a
  JOIN cdm_party p ON p.party_id = a.party_id
  JOIN cdm_location l ON l.int_id = a.branch_id
  JOIN mod_lap_status_map m ON m.status_code = a.status_code
  LEFT JOIN cdm_employee e ON e.employee_id = a.owner_employee_id
  LEFT JOIN mod_lap_stall_threshold t ON t.status_code = a.status_code AND t.product = a.product
  LEFT JOIN cdm_loan_app_hold h ON h.application_id = a.application_id
  LEFT JOIN mod_lap_hold_reason r ON r.hold_code = h.hold_code
  LEFT JOIN cdm_loan_app_detail d ON d.application_id = a.application_id`;

const APPROVED = ['APPROVED', 'AUTO_APPROVED'];
const INCOMPLETE = ['RECEIVED', 'DOCUMENTS'];
const RANK: Record<StuckReason, number> = { shopping: 0, structure: 1, identity: 2, unfunded: 3, waiting: 4, offered: 5, moving: 6 };

export class StuckService {
  constructor(private readonly pool: Pool) {}

  /** Whether the loan system detail behind this is loaded for the institution. */
  async loaded() {
    return rows(this.pool, 'SELECT 1 FROM lap_credit_policy LIMIT 1').then((r) => r.length > 0, () => false);
  }

  private async asOf() {
    const [b] = await rows<{ d: unknown }>(this.pool, "SELECT MAX(as_of_date) AS d FROM meta_build WHERE state = 'completed'");
    return day(b?.d);
  }

  private async policies() {
    const found = await rows<{ loan_category: string; max_dti: unknown; rate: unknown; term_months: number; consolidation_term_months: number; payroll_proves_income: string }>(this.pool, 'SELECT * FROM lap_credit_policy');
    return new Map(found.map((p) => [p.loan_category, { maxDti: Number(p.max_dti), rate: Number(p.rate), term: p.term_months, consolidationTerm: p.consolidation_term_months, payrollProvesIncome: p.payroll_proves_income } satisfies CreditPolicy]));
  }

  private scope(who: StuckWho) {
    const where: string[] = ['a.is_duplicate = 0'];
    const params: unknown[] = [];
    if (who.employeeId !== undefined) {
      where.push('a.owner_employee_id = ?');
      params.push(who.employeeId);
    }
    if (who.branches) {
      where.push('l.name IN (?)');
      params.push(who.branches.length ? who.branches : ['']);
    }
    return { where, params };
  }

  /** Applications that need someone: past their time limit, flagged by the loan system, or approved and not funded. */
  async queue(who: StuckWho): Promise<{ asOf: string; items: StuckApp[] }> {
    const asOf = await this.asOf();
    const { where, params } = this.scope(who);
    const found = await rows<Row>(
      this.pool,
      `${APP_SQL} WHERE ${where.join(' AND ')} AND a.funded_date IS NULL AND a.status_code NOT IN ('DENIED_DM', 'WITHDRAWN')
         AND (m.in_progress = 1 OR (a.status_code IN ('APPROVED', 'AUTO_APPROVED') AND a.decided_date <= ? AND (a.expected_close IS NULL OR a.expected_close < ?)))`,
      [...params, addDays(asOf, -UNFUNDED_AFTER), asOf],
    );
    if (!found.length) return { asOf, items: [] };
    const ids = found.map((r) => r.application_id);
    const [signals, conditions, closed, policies, cards, addresses, progress] = await Promise.all([
      rows<Signal>(this.pool, 'SELECT application_id, signal_date, kind, detail, source FROM cdm_loan_app_signal WHERE application_id IN (?) ORDER BY signal_date', [ids]),
      rows<Condition>(this.pool, 'SELECT application_id, label, requested_on, times_opened, last_opened_on, received_on FROM cdm_loan_app_condition WHERE application_id IN (?)', [ids]),
      rows<{ application_id: number }>(this.pool, 'SELECT DISTINCT application_id FROM lap_outcome WHERE application_id IN (?) AND outcome IN (?)', [ids, CLOSING]),
      this.policies(),
      rows<{ party_id: number; creditor: string; balance: unknown; apr: unknown; monthly_payment: unknown }>(this.pool, "SELECT party_id, creditor, balance, apr, monthly_payment FROM cdm_credit_tradeline WHERE kind = 'credit_card' AND party_id IN (?)", [found.map((r) => r.party_id)]),
      rows<{ party_id: number; source: string; effective_on: unknown }>(this.pool, 'SELECT party_id, source, effective_on FROM cdm_party_address_history WHERE party_id IN (?)', [found.map((r) => r.party_id)]),
      rows<{ application_id: number; outcome: StuckOutcome; recorded_on: unknown }>(this.pool, 'SELECT application_id, outcome, recorded_on FROM lap_outcome WHERE application_id IN (?) AND outcome IN (?) ORDER BY outcome_id', [ids, PROGRESS]),
    ]);
    // Read in the order recorded, so each application keeps its latest.
    const stands = new Map(progress.map((o) => [o.application_id, { outcome: o.outcome, on: day(o.recorded_on) }]));
    const gone = new Set(closed.map((c) => c.application_id));
    const items = found
      .filter((r) => !gone.has(r.application_id))
      .map((r) => this.read(r, asOf, signals.filter((s) => s.application_id === r.application_id), conditions.filter((c) => c.application_id === r.application_id), policies.get(r.loan_category) ?? null, cards.filter((c) => c.party_id === r.party_id).map(card), addresses.filter((a) => a.party_id === r.party_id), stands.get(r.application_id)))
      .filter((x) => x !== null)
      .sort((a, b) => RANK[a.reason] - RANK[b.reason] || b.days - a.days || b.amount - a.amount);
    return { asOf, items };
  }

  /** One row as a stuck application, or null when nothing says it needs anyone yet. */
  private read(r: Row, asOf: string, signals: Signal[], conditions: Condition[], policy: CreditPolicy | null, cards: Card[], addresses: { source: string; effective_on: unknown }[], recorded?: Progress): StuckApp | null {
    const applied = day(r.applied_date);
    const since = day(r.status_since);
    const days = between(since, asOf);
    const open = conditions.find((c) => !c.received_on);
    const shopping = signals.find((s) => (s.kind === 'credit_inquiry' || s.kind === 'dealer_payment') && between(day(s.signal_date), asOf) <= FRESH_SIGNAL_DAYS);
    const identity = signals.find((s) => s.kind === 'identity_failed');
    const dealer = signals.find((s) => s.kind === 'dealer_payment');
    const income = num(r.monthly_income);
    const debt = num(r.monthly_debt);
    const asked = policy && income && debt !== null ? counterOptions({ amount: Number(r.amount), income, debt, policy, cards })[0]! : null;
    const approved = APPROVED.includes(r.status_code);
    const incomplete = INCOMPLETE.includes(r.status_code);
    // Once the documents are in or a counteroffer is out, the incomplete-application clock no longer runs.
    const notice = incomplete && !recorded ? { day: between(applied, asOf), due: addDays(applied, NOTICE_DAYS) } : null;
    const counter = recorded?.outcome === 'counter_offered' ? { on: recorded.on, due: addDays(recorded.on, COUNTER_NOTICE_DAYS) } : null;
    const expires = r.approval_expires ? day(r.approval_expires) : null;
    let reason: StuckReason;
    let why: string;
    let risk: string;
    let due: StuckApp['due'] = 'This week';
    if (counter) {
      reason = 'offered';
      const left = between(asOf, counter.due);
      why = `Counteroffer made ${shortDay(counter.on)}; no answer recorded.`;
      risk = left < 0 ? `The 90 days ended ${shortDay(counter.due)}: ask compliance about the notice.` : `If it isn’t accepted, a notice may be due by ${shortDay(counter.due)}.`;
      if (left <= COUNTER_WARN_DAYS) due = 'Today';
    } else if (recorded) {
      reason = 'moving';
      why = `${recorded.outcome === 'documents_received' ? 'Documents received' : 'Counteroffer accepted'} ${shortDay(recorded.on)}.`;
      risk = 'The loan system doesn’t show it moving yet.';
    } else if (!approved && open && shopping) {
      reason = 'shopping';
      why = `${askedFor(open)} ${shopping.detail} on ${shortDay(day(shopping.signal_date))}.`;
      risk = 'They may finance it at a dealer today.';
      due = 'Today by noon';
    } else if (!approved && asked && !asked.fits) {
      reason = 'structure';
      why = `Debt-to-income would be ${asked.dti}% as asked, over the ${policy!.maxDti}% limit.`;
      risk = cards.length ? `It will probably be declined, and they keep paying ${cards[0]!.apr}% on the ${cards[0]!.creditor}.` : 'It will probably be declined as asked.';
      due = 'Today';
    } else if (!approved && identity) {
      reason = 'identity';
      const moved = addresses.find((a) => a.source === 'core');
      why = `${identity.detail}.${moved ? ` Our records show a new address from ${shortDay(day(moved.effective_on))}; the credit bureau has the old one.` : ''}`;
      risk = !notice ? 'It lapses if nothing happens.' : notice.day >= DRAFT_NOTICE_FROM ? `Past ${shortDay(notice.due)} the notice is late; a draft is ready to review.` : `It lapses if nothing happens; the notice is due ${shortDay(notice.due)}.`;
    } else if (approved) {
      reason = 'unfunded';
      const decided = day(r.decided_date);
      why = `Approved ${shortDay(decided)}, ${between(decided, asOf)} days ago, and not funded.${dealer ? ` ${dealer.detail} on ${shortDay(day(dealer.signal_date))}.` : ''}`;
      risk = `${dealer ? 'They probably financed it with the dealer.' : 'The loan may be lost.'}${expires ? ` The approval expires ${shortDay(expires)}.` : ''}`;
    } else {
      // In progress with nothing to explain it: only once it is past its time limit.
      if (r.stall_days === null || days <= r.stall_days) return null;
      reason = 'waiting';
      why = r.hold_label ? `${r.hold_label}.` : 'The loan system records no reason.';
      risk = notice && notice.day >= DRAFT_NOTICE_FROM ? `Past ${shortDay(notice.due)} the notice is late; a draft is ready to review.` : `${days} days without moving, over the ${r.stall_days}-day limit.`;
    }
    const number = memberNumber(r.party_id);
    return { applicationId: r.application_id, partyId: r.party_id, name: `${r.first_name} ${r.last_name}`, memberNumber: number, last4: number.slice(-4), branch: r.branch, owner: r.owner ?? 'Unassigned', ownerId: r.owner_employee_id, product: r.product, category: r.loan_category, amount: Number(r.amount), statusCode: r.status_code, status: r.status, applied, since, days, reason, why, risk, due, notice, counter };
  }

  /** One application with its evidence, payroll, counteroffers and recorded outcomes, within what the viewer may see. */
  async application(applicationId: number, who: StuckWho): Promise<StuckDetail | null> {
    const { where, params } = this.scope(who);
    const [r] = await rows<Row>(this.pool, `${APP_SQL} WHERE a.application_id = ? AND ${where.join(' AND ')}`, [applicationId, ...params]);
    if (!r) return null;
    const asOf = await this.asOf();
    const [signals, conditions, policies, cards, addresses, history, payroll, outside, login, outcomes] = await Promise.all([
      rows<Signal>(this.pool, 'SELECT application_id, signal_date, kind, detail, source FROM cdm_loan_app_signal WHERE application_id = ? ORDER BY signal_date', [applicationId]),
      rows<Condition>(this.pool, 'SELECT application_id, label, requested_on, times_opened, last_opened_on, received_on FROM cdm_loan_app_condition WHERE application_id = ?', [applicationId]),
      this.policies(),
      rows<{ creditor: string; balance: unknown; apr: unknown; monthly_payment: unknown }>(this.pool, "SELECT creditor, balance, apr, monthly_payment FROM cdm_credit_tradeline WHERE kind = 'credit_card' AND party_id = ?", [r.party_id]),
      rows<{ source: string; street: string; city: string; zip: string; effective_on: unknown }>(this.pool, 'SELECT source, street, city, zip, effective_on FROM cdm_party_address_history WHERE party_id = ? ORDER BY effective_on DESC', [r.party_id]),
      rows<{ label: string; entered_date: unknown }>(this.pool, 'SELECT m.label, h.entered_date FROM cdm_loan_app_status_history h JOIN mod_lap_status_map m ON m.status_code = h.status_code WHERE h.application_id = ? ORDER BY h.entered_date, m.sort_order', [applicationId]),
      rows<{ counterparty: string; amount: unknown; post_date: unknown }>(this.pool, "SELECT counterparty, amount, post_date FROM cdm_transaction WHERE party_id = ? AND txn_type = 'DD' ORDER BY post_date DESC", [r.party_id]).catch(() => []),
      rows<{ counterparty: string; description: string; n: number; avg_amount: unknown; last_date: unknown }>(this.pool, "SELECT counterparty, MIN(description) AS description, COUNT(*) AS n, AVG(-amount) AS avg_amount, MAX(post_date) AS last_date FROM cdm_transaction WHERE party_id = ? AND (description LIKE '%CRCARDPMT%' OR description LIKE '%AUTO PYMT%') GROUP BY counterparty ORDER BY last_date DESC", [r.party_id]).catch(() => []),
      rows<{ last_login: unknown }>(this.pool, 'SELECT last_login FROM cdm_digital_usage WHERE party_id = ?', [r.party_id]).catch(() => []),
      rows<{ outcome: StuckOutcome; lender_type: string | null; note: string | null; recorded_by: string; recorded_on: unknown }>(this.pool, 'SELECT outcome, lender_type, note, recorded_by, recorded_on FROM lap_outcome WHERE application_id = ? ORDER BY outcome_id DESC', [applicationId]),
    ]);
    const policy = policies.get(r.loan_category) ?? null;
    const held = cards.map(card);
    // Outcomes come newest first.
    const closed = outcomes.find((o) => CLOSING.includes(o.outcome))?.outcome ?? null;
    const stands = outcomes.find((o) => PROGRESS.includes(o.outcome));
    const read = this.read(r, asOf, signals, conditions, policy, held, addresses, stands && { outcome: stands.outcome, on: day(stands.recorded_on) }) ?? this.quiet(r, asOf);
    const income = num(r.monthly_income);
    const debt = num(r.monthly_debt);
    const pay = payrollOf(payroll);
    const evidence: Evidence[] = [
      ...history.map((h) => ({ date: day(h.entered_date), what: h.label, source: 'Loan system status' })),
      ...conditions.map((c) => ({ date: day(c.requested_on), what: `${c.label} requested; opened ${c.times_opened} ${c.times_opened === 1 ? 'time' : 'times'}${c.last_opened_on ? `, last ${shortDay(day(c.last_opened_on))}` : ''}; ${c.received_on ? `received ${shortDay(day(c.received_on))}` : 'not received'}`, source: 'Document requests' })),
      ...signals.map((s) => ({ date: day(s.signal_date), what: s.detail, source: s.source })),
      ...addresses.map((a) => ({ date: day(a.effective_on), what: `${a.source === 'core' ? 'Our address' : 'Credit bureau address'}: ${a.street}, ${a.city} ${a.zip}`, source: a.source === 'core' ? 'Core' : 'Credit report in the loan system' })),
      ...held.map((c) => ({ date: null, what: `${c.creditor}: ${usd(c.balance)} at ${c.apr}%; reported payment ${usd(c.payment)} a month, the figure the options use`, source: 'Credit report in the loan system' })),
      ...(pay ? [{ date: pay.last, what: `Payroll from ${pay.from}, ${usd(pay.each)} each time, ${pay.count} deposits on file`, source: 'Direct deposit feed' }] : []),
      ...outside.map((o) => ({ date: day(o.last_date), what: `Paid ${tidyName(o.counterparty)} from checking ${o.n} times, about ${usd(Number(o.avg_amount))} each (${/AUTO PYMT/.test(o.description) ? 'a car loan elsewhere' : 'a card elsewhere'})`, source: 'Checking transactions' })),
      ...(login[0]?.last_login ? [{ date: day(login[0].last_login), what: 'Last signed in to online or mobile banking', source: 'Digital banking' }] : []),
    ].sort((a, b) => (b.date ?? '').localeCompare(a.date ?? ''));
    return {
      ...read,
      asOf,
      evidence,
      payroll: pay,
      openCondition: conditions.find((c) => !c.received_on)?.label ?? null,
      closed,
      policy,
      options: (read.reason === 'structure' || read.reason === 'offered') && policy && income && debt !== null ? counterOptions({ amount: Number(r.amount), income, debt, policy, cards: held }) : null,
      hold: r.hold_label ? { label: r.hold_label, nextStep: r.next_step ?? '' } : null,
      approvalExpires: r.approval_expires ? day(r.approval_expires) : null,
      rate: num(r.rate),
      term: num(r.term_months),
      outcomes: outcomes.map((o) => ({ outcome: o.outcome, lenderType: o.lender_type, note: o.note, by: o.recorded_by, on: day(o.recorded_on) })),
    };
  }

  /** An application nothing flags yet, so its detail can still be shown. */
  private quiet(r: Row, asOf: string): StuckApp {
    const number = memberNumber(r.party_id);
    const since = day(r.status_since);
    return { applicationId: r.application_id, partyId: r.party_id, name: `${r.first_name} ${r.last_name}`, memberNumber: number, last4: number.slice(-4), branch: r.branch, owner: r.owner ?? 'Unassigned', ownerId: r.owner_employee_id, product: r.product, category: r.loan_category, amount: Number(r.amount), statusCode: r.status_code, status: r.status, applied: day(r.applied_date), since, days: between(since, asOf), reason: 'waiting', why: r.hold_label ? `${r.hold_label}.` : 'Nothing is flagged on it.', risk: 'Within its time limit.', due: 'This week', notice: INCOMPLETE.includes(r.status_code) ? { day: between(day(r.applied_date), asOf), due: addDays(day(r.applied_date), NOTICE_DAYS) } : null, counter: null };
  }

  /** Records what happened, once per approval. DI's record only: the loan system is not changed. */
  async record(p: { applicationId: number; outcome: StuckOutcome; lenderType: string | null; note: string | null }, meta: { approvalId: string; actor: string }) {
    await this.pool.query('INSERT IGNORE INTO lap_outcome (application_id, outcome, lender_type, note, recorded_by, recorded_on, approval_id) VALUES (?, ?, ?, ?, ?, ?, ?)', [p.applicationId, p.outcome, p.lenderType, p.note?.slice(0, 300) ?? null, meta.actor, await workToday(this.pool), meta.approvalId.slice(0, 48)]);
  }

  /** Approved applications that became funded loans in the last 120 days, and why others were lost. */
  async pullThrough(who: StuckWho, days = 120): Promise<PullThrough> {
    const asOf = await this.asOf();
    const { where, params } = this.scope(who);
    const from = addDays(asOf, -days);
    const scoped = `FROM cdm_loan_application a JOIN cdm_location l ON l.int_id = a.branch_id WHERE ${where.join(' AND ')}`;
    const categories = await rows<{ category: string; approved: unknown; funded: unknown; late: unknown }>(
      this.pool,
      `SELECT a.loan_category AS category, COUNT(*) AS approved, SUM(a.funded_date IS NOT NULL) AS funded,
              SUM(a.funded_date IS NOT NULL AND DATEDIFF(a.funded_date, a.decided_date) > ${UNFUNDED_AFTER}) AS late
         ${scoped} AND a.status_code IN ('APPROVED', 'AUTO_APPROVED') AND a.decided_date BETWEEN ? AND ?
        GROUP BY a.loan_category ORDER BY approved DESC`,
      [...params, from, addDays(asOf, -UNFUNDED_AFTER)],
    );
    const waiting = await rows<{ application_id: number; first_name: string; last_name: string; amount: unknown; product: string; decided_date: unknown; expected_close: unknown; category: string }>(
      this.pool,
      `SELECT a.application_id, p.first_name, p.last_name, a.amount, a.product, a.decided_date, a.expected_close, a.loan_category AS category FROM cdm_loan_application a JOIN cdm_location l ON l.int_id = a.branch_id JOIN cdm_party p ON p.party_id = a.party_id
        WHERE ${where.join(' AND ')} AND a.status_code IN ('APPROVED', 'AUTO_APPROVED') AND a.funded_date IS NULL AND a.decided_date BETWEEN ? AND ?
          AND NOT EXISTS (SELECT 1 FROM lap_outcome o WHERE o.application_id = a.application_id AND o.outcome IN (?)) ORDER BY a.amount DESC`,
      [...params, from, addDays(asOf, -UNFUNDED_AFTER), CLOSING],
    );
    // Lost means closed without a loan. "Not reached" counts only once the application was withdrawn:
    // on an open one it is a call to try again.
    const lost = await rows<{ application_id: number; first_name: string; last_name: string; outcome: StuckOutcome; lender_type: string | null; category: string }>(
      this.pool,
      `SELECT a.application_id, p.first_name, p.last_name, o.outcome, o.lender_type, a.loan_category AS category FROM lap_outcome o JOIN cdm_loan_application a ON a.application_id = o.application_id JOIN cdm_location l ON l.int_id = a.branch_id JOIN cdm_party p ON p.party_id = a.party_id
        WHERE ${where.join(' AND ')} AND a.funded_date IS NULL AND (o.outcome IN (?) OR (o.outcome = 'not_reached' AND a.status_code = 'WITHDRAWN')) AND o.recorded_on >= ? ORDER BY o.outcome_id DESC`,
      [...params, CLOSING, from],
    );
    const latest = [...new Map([...lost].reverse().map((x) => [x.application_id, x])).values()].reverse();
    return { asOf, days, unfunded: waiting.map((w) => ({ applicationId: w.application_id, name: `${w.first_name} ${w.last_name}`, amount: Number(w.amount), product: w.product, decided: day(w.decided_date), scheduled: w.expected_close && day(w.expected_close) >= asOf ? day(w.expected_close) : null, category: w.category })), categories: categories.map((c) => ({ category: c.category, approved: Number(c.approved), funded: Number(c.funded), late: Number(c.late) })), lost: latest.map((x) => ({ applicationId: x.application_id, name: `${x.first_name} ${x.last_name}`, outcome: x.outcome, lenderType: x.lender_type, category: x.category })) };
  }
}

/** The latest employer's deposits, from rows newest first. The name is tidied only for reading. */
export function payrollOf(found: { counterparty: string; amount: unknown; post_date: unknown }[]): Payroll | null {
  if (!found[0]) return null;
  const deposits = found.filter((p) => p.counterparty === found[0]!.counterparty).map((p) => ({ date: day(p.post_date), amount: Number(p.amount) }));
  const amounts = deposits.map((d) => d.amount);
  const gaps = deposits.slice(1).map((d, i) => between(d.date, deposits[i]!.date)).sort((a, b) => a - b);
  return { from: tidyName(found[0].counterparty), each: amounts[0]!, low: Math.min(...amounts), high: Math.max(...amounts), first: deposits.at(-1)!.date, last: deposits[0]!.date, count: deposits.length, every: gaps.length ? gaps[Math.floor(gaps.length / 2)]! : null, deposits };
}

const card = (c: { creditor: string; balance: unknown; apr: unknown; monthly_payment: unknown }): Card => ({ creditor: c.creditor, balance: Number(c.balance), apr: Number(c.apr), payment: Number(c.monthly_payment) });
