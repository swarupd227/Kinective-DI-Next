// The loan-loss model: how likely each open loan is to be charged off in the next twelve months, learned
// from DI's own loan history, and what that adds up to in dollars.
// - The target: a loan that is open at a month-end is charged off within the next twelve months.
// - What it reads: the loan's type, age, balance and how far it has paid down, rate, credit score, LTV,
//   term and risk rating, and its payment record: the status now, the worst of the last three months,
//   and how many of the last six it was past due.
// - Trained on the earliest labelled months, checked on the last three it never saw: a month is labelled
//   once twelve months of outcomes follow it. Every version is a candidate until someone other than the
//   person who asked approves putting it to work, as with the other models.
// - Dollars: the chance of charge-off × the balance × the share not recovered (from DI's own recoveries on
//   older charge-offs). Over the loan's remaining life the chance repeats each year on the balance still
//   outstanding as it pays down. That is a second figure beside the allowance the institution booked and
//   DI's rule-based estimate; the institution's own CECL model, and its auditors' review, is what the books follow.
import type { Pool } from '@dinext/tenant-db';
import { auc, capture, importance, predict, train, type Gbm, type GbmParams } from './gbm.ts';
import { CoreError } from './referrals.ts';
import { LIFE_YEARS } from './profitability.ts';

const rows = async <T>(pool: Pool, sql: string, params: unknown[] = []) => (await pool.query(sql, params))[0] as T[];
const nowSql = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const day = (d: unknown) => String(d instanceof Date ? d.toISOString() : d).slice(0, 10);
export const LOAN_LOSS_NAME = 'loan_loss';
export const LOAN_LOSS_HORIZON_MONTHS = 12;
export const LOAN_LOSS_PARAMS: Partial<GbmParams> = { trees: 120, depth: 3, learningRate: 0.06, lambda: 20, minChild: 50, subsample: 0.8 };
/** Loans that stay current are sampled at this rate for training and weighted back up, so the chances stay true. */
const NEGATIVE_SAMPLE = 0.15;
/** A model that can't rank which loans are charged off any better than this on months it never saw isn't used. */
export const LOAN_LOSS_MIN_AUC = 0.7;
/** Recoveries lag the charge-off, so the share not recovered reads only charge-offs at least this old. */
const RECOVERY_LAG_MONTHS = 12;
const STATUS_RANK: Record<string, number> = { Current: 0, '30–59 days': 1, '60–89 days': 2, '90–179 days': 3, '180–359 days': 4, '360+ days': 5 };

const BASE_FEATURES = ['age_months', 'log_balance', 'paid_down', 'rate', 'credit_score', 'no_score', 'ltv', 'no_ltv', 'term_months', 'risk_rating', 'indirect', 'status_now', 'worst_status_3m', 'past_due_months_6m', 'balance_change_3m'] as const;
const LABELS: Record<string, string> = {
  age_months: 'Months since opened',
  log_balance: 'Balance',
  paid_down: 'Share of the original amount still owed',
  rate: 'Interest rate',
  credit_score: 'Credit score',
  no_score: 'No credit score on file',
  ltv: 'Loan to value',
  no_ltv: 'No collateral value on file',
  term_months: 'Term',
  risk_rating: 'Risk rating',
  indirect: 'Bought through a dealer',
  status_now: 'Days past due now',
  worst_status_3m: 'Worst status, last 3 months',
  past_due_months_6m: 'Months past due, last 6',
  balance_change_3m: 'Balance change, 3 months',
};
export const loanLossLabel = (f: string) => LABELS[f] ?? (f.startsWith('type_') ? `Loan type: ${f.slice(5).replace(/_/g, ' ')}` : f);
const slug = (p: string) => p.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');

interface LoanRow {
  loan_id: number;
  loan_category: string;
  is_indirect: number;
  open_date: unknown;
  original_amount: number;
  rate: number;
  credit_score: number | null;
  ltv: number | null;
  term_months: number | null;
  risk_rating: number | null;
  charge_off_date: unknown;
}
interface History {
  bal: (number | null)[];
  st: (number | null)[];
}

export interface LossModel {
  modelId: number;
  version: number;
  status: 'Candidate' | 'Active' | 'Retired' | 'Not used';
  trainFrom: string;
  trainTo: string;
  validFrom: string;
  validTo: string;
  examples: number;
  positives: number;
  metrics: { auc: number; captured10: number; lift10: number; baseRate: number; predictedRate: number; validationRows: number; validationChargedOff: number; brier: number };
  importance: { feature: string; label: string; share: number }[];
  trainedBy: string;
  trainedAt: string;
  approvedBy: string | null;
  activatedAt: string | null;
}

export interface LossPool {
  category: string;
  loans: number;
  balance: number;
  /** Balance-weighted chance of charge-off in twelve months. */
  chance: number;
  /** Share of a charged-off balance not recovered. */
  lossGiven: number;
  /** Too few older charge-offs of this type to measure recoveries, so the overall share is used. */
  lossGivenFromAll: boolean;
  twelveMonth: number;
  lifetime: number;
  /** Lifetime loss again under each what-if set of remaining lives, when asked for. */
  scenarios?: Record<string, number>;
}

const shiftMonthEnd = (iso: string, k: number) => {
  const d = new Date(`${iso}T00:00:00Z`);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + k + 1, 0)).toISOString().slice(0, 10);
};
const monthsBetween = (from: string, to: string) => (Number(to.slice(0, 4)) - Number(from.slice(0, 4))) * 12 + Number(to.slice(5, 7)) - Number(from.slice(5, 7));

/** Lifetime loss per dollar at today's balance when the chance of charge-off repeats each year on what is still owed. */
export function lifetimeLoss(chance: number, lossGiven: number, lifeYears: number) {
  let loss = 0;
  for (let t = 0; t < lifeYears; t += 1) loss += chance * (1 - chance) ** t * lossGiven * (1 - t / lifeYears) * Math.min(1, lifeYears - t);
  return loss;
}

/** Lifetime loss as it is, with remaining lives lengthened halfway and all the way to the latest year's paydown pace. */
export interface PayoffWhatIf {
  asOf: string;
  lifetime: number;
  half: number;
  full: number;
  types: { category: string; balance: number; lifetime: number; half: number; full: number; lifeAssumed: number; lifeHalf: number; lifeFull: number }[];
}

export class LoanLossModelService {
  constructor(private readonly pool: Pool) {}

  private whatIfCache: { key: string; value: PayoffWhatIf } | null = null;

  async months() {
    return (await rows<{ m: unknown }>(this.pool, 'SELECT DISTINCT month_end AS m FROM hist_loan_account_month ORDER BY 1')).map((r) => day(r.m));
  }

  private async loans() {
    return rows<LoanRow>(this.pool, 'SELECT loan_id, loan_category, is_indirect, open_date, original_amount, rate, credit_score, ltv, term_months, risk_rating, charge_off_date FROM cdm_loan');
  }

  private async history(months: string[]) {
    const at = new Map(months.map((m, i) => [m, i]));
    const by = new Map<number, History>();
    const list = await rows<{ month_end: unknown; loan_id: number; balance: number; delinquency_status: string }>(this.pool, 'SELECT month_end, loan_id, balance, delinquency_status FROM hist_loan_account_month');
    for (const r of list) {
      const i = at.get(day(r.month_end));
      if (i === undefined) continue;
      let h = by.get(Number(r.loan_id));
      if (!h) by.set(Number(r.loan_id), (h = { bal: new Array(months.length).fill(null), st: new Array(months.length).fill(null) }));
      h.bal[i] = Number(r.balance);
      h.st[i] = STATUS_RANK[r.delinquency_status] ?? 0;
    }
    return by;
  }

  private features(categories: string[]) {
    return [...BASE_FEATURES, ...categories.map((c) => `type_${slug(c)}`)];
  }

  private vector(l: LoanRow, h: History, k: number, month: string, categories: string[]) {
    const bal = h.bal[k] ?? 0;
    const st = h.st[k] ?? 0;
    let worst = 0;
    for (let j = Math.max(0, k - 2); j <= k; j += 1) worst = Math.max(worst, h.st[j] ?? 0);
    let late = 0;
    for (let j = Math.max(0, k - 5); j <= k; j += 1) if ((h.st[j] ?? 0) > 0) late += 1;
    const before = k >= 3 ? h.bal[k - 3] : null;
    const orig = Number(l.original_amount) || 1;
    return [
      Math.max(0, monthsBetween(day(l.open_date), month)),
      Math.log10(1 + Math.max(0, bal)),
      bal / orig,
      Number(l.rate),
      l.credit_score === null ? 0 : Number(l.credit_score),
      l.credit_score === null ? 1 : 0,
      l.ltv === null ? 0 : Number(l.ltv),
      l.ltv === null ? 1 : 0,
      l.term_months === null ? 0 : Number(l.term_months),
      l.risk_rating === null ? 0 : Number(l.risk_rating),
      Number(l.is_indirect),
      st,
      worst,
      late,
      before ? bal / before - 1 : 0,
      ...categories.map((c) => (l.loan_category === c ? 1 : 0)),
    ];
  }

  /** Trains a new version on the earliest labelled months and checks it on the last three. It is a candidate. */
  async train(by: string) {
    const months = await this.months();
    const last = months.at(-1);
    if (!last) throw new CoreError('INVALID', 'There is no loan history to train on yet.');
    const labelled = months.filter((m) => shiftMonthEnd(m, LOAN_LOSS_HORIZON_MONTHS) <= last);
    if (labelled.length < 6) throw new CoreError('INVALID', 'There aren’t enough months of loan history to train on: DI needs at least six months with twelve months of outcomes after them.');
    const valid = labelled.slice(-3);
    const trainMonths = labelled.slice(0, -3);
    const loans = await this.loans();
    const history = await this.history(months);
    const categories = [...new Set(loans.map((l) => l.loan_category))].sort();
    const features = this.features(categories);
    const X: number[][] = [];
    const y: number[] = [];
    const inTrain: boolean[] = [];
    for (const l of loans) {
      const h = history.get(Number(l.loan_id));
      if (!h) continue;
      const off = l.charge_off_date ? day(l.charge_off_date) : null;
      for (const m of labelled) {
        const k = months.indexOf(m);
        if ((h.bal[k] ?? 0) <= 0) continue;
        if (off && off <= m) continue;
        const label = off && off <= shiftMonthEnd(m, LOAN_LOSS_HORIZON_MONTHS) ? 1 : 0;
        const training = trainMonths.includes(m);
        // Training keeps every charge-off and a fixed share of the rest; checking keeps every loan.
        if (training && !label && ((Number(l.loan_id) * 31 + k * 7) % 1000) / 1000 >= NEGATIVE_SAMPLE) continue;
        X.push(this.vector(l, h, k, m, categories));
        y.push(label);
        inTrain.push(training);
      }
    }
    const trainIdx = X.map((_, i) => i).filter((i) => inTrain[i]);
    const validIdx = X.map((_, i) => i).filter((i) => !inTrain[i]);
    const trainPos = trainIdx.reduce((s, i) => s + y[i]!, 0);
    const validPos = validIdx.reduce((s, i) => s + y[i]!, 0);
    if (trainPos < 100 || validPos < 20) throw new CoreError('INVALID', 'There are too few charge-offs in the history to learn from yet.');
    const model = train(features, trainIdx.map((i) => X[i]!), trainIdx.map((i) => y[i]!), trainIdx.map((i) => (y[i] ? 1 : 1 / NEGATIVE_SAMPLE)), LOAN_LOSS_PARAMS);
    const scores = validIdx.map((i) => predict(model, X[i]!));
    const vy = validIdx.map((i) => y[i]!);
    const top = capture(scores, vy, 0.1);
    const metrics = {
      auc: Math.round(auc(scores, vy) * 1000) / 1000,
      captured10: Math.round(top.captured * 1000) / 1000,
      lift10: Math.round(top.lift * 10) / 10,
      baseRate: validPos / validIdx.length,
      predictedRate: scores.reduce((s, v) => s + v, 0) / scores.length,
      validationRows: validIdx.length,
      validationChargedOff: validPos,
      brier: Math.round((scores.reduce((s, v, i) => s + (v - vy[i]!) ** 2, 0) / scores.length) * 1e5) / 1e5,
      importance: importance(model).slice(0, 8),
    };
    const [prev] = await rows<{ v: number | null }>(this.pool, 'SELECT MAX(version) AS v FROM ml_model WHERE name = ?', [LOAN_LOSS_NAME]);
    const version = Number(prev?.v ?? 0) + 1;
    const [r] = (await this.pool.query(
      'INSERT INTO ml_model (name, version, status, algorithm, target, features, params, train_from, train_to, valid_from, valid_to, examples, positives, metrics, baseline, body, trained_by, trained_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [LOAN_LOSS_NAME, version, metrics.auc >= LOAN_LOSS_MIN_AUC ? 'Candidate' : 'Not used', 'Gradient-boosted trees, logistic loss', `Charged off within ${LOAN_LOSS_HORIZON_MONTHS} months`, JSON.stringify(features), JSON.stringify(model.params), trainMonths[0], trainMonths.at(-1), valid[0], valid.at(-1), trainIdx.length, trainPos, JSON.stringify(metrics), JSON.stringify({ categories }), JSON.stringify({ base: model.base, trees: model.trees }), by, nowSql()],
    )) as unknown as [{ insertId: number }];
    return { version, modelId: r.insertId, ...metrics, usable: metrics.auc >= LOAN_LOSS_MIN_AUC };
  }

  async models(): Promise<LossModel[]> {
    const list = await rows<Record<string, unknown>>(this.pool, 'SELECT model_id, version, status, train_from, train_to, valid_from, valid_to, examples, positives, metrics, trained_by, trained_at, approved_by, activated_at FROM ml_model WHERE name = ? ORDER BY version DESC', [LOAN_LOSS_NAME]);
    return list.map((m) => {
      const metrics = (typeof m.metrics === 'string' ? JSON.parse(m.metrics) : m.metrics) as LossModel['metrics'] & { importance: { feature: string; share: number }[] };
      return {
        modelId: Number(m.model_id),
        version: Number(m.version),
        status: m.status as LossModel['status'],
        trainFrom: day(m.train_from),
        trainTo: day(m.train_to),
        validFrom: day(m.valid_from),
        validTo: day(m.valid_to),
        examples: Number(m.examples),
        positives: Number(m.positives),
        metrics,
        importance: (metrics.importance ?? []).map((i) => ({ ...i, label: loanLossLabel(i.feature) })),
        trainedBy: String(m.trained_by),
        trainedAt: String(m.trained_at instanceof Date ? (m.trained_at as Date).toISOString() : m.trained_at).replace(' ', 'T').slice(0, 19),
        approvedBy: (m.approved_by as string | null) ?? null,
        activatedAt: m.activated_at ? String(m.activated_at instanceof Date ? (m.activated_at as Date).toISOString() : m.activated_at).replace(' ', 'T').slice(0, 19) : null,
      };
    });
  }

  async active() {
    return (await this.models()).find((m) => m.status === 'Active') ?? null;
  }

  async candidate() {
    return (await this.models()).find((m) => m.status === 'Candidate') ?? null;
  }

  /** The version in use, or the newest candidate while none has been approved. */
  async current() {
    const all = await this.models();
    const model = all.find((m) => m.status === 'Active') ?? all.find((m) => m.status === 'Candidate') ?? null;
    return model ? { model, approved: model.status === 'Active' } : null;
  }

  private async load(modelId: number): Promise<{ model: Gbm; categories: string[] }> {
    const [m] = await rows<{ features: unknown; params: unknown; body: string; baseline: unknown }>(this.pool, 'SELECT features, params, body, baseline FROM ml_model WHERE model_id = ?', [modelId]);
    if (!m) throw new CoreError('NOT_FOUND', 'That model version no longer exists.');
    const parse = (v: unknown) => (typeof v === 'string' ? JSON.parse(v) : v);
    const body = JSON.parse(m.body) as { base: number; trees: Gbm['trees'] };
    return { model: { features: parse(m.features) as string[], params: parse(m.params) as GbmParams, base: body.base, trees: body.trees }, categories: (parse(m.baseline) as { categories: string[] }).categories };
  }

  /** Puts a candidate to work: it retires the one in use. */
  async activate(version: number, by: string, approvalId: string | null) {
    const target = (await this.models()).find((m) => m.version === version && m.status !== 'Not used');
    if (!target) throw new CoreError('NOT_FOUND', `There’s no version ${version} of the loan-loss model.`);
    await this.pool.query("UPDATE ml_model SET status = 'Retired' WHERE name = ? AND status = 'Active'", [LOAN_LOSS_NAME]);
    await this.pool.query("UPDATE ml_model SET status = 'Active', approved_by = ?, approval_id = ?, activated_at = ? WHERE model_id = ?", [by, approvalId, nowSql(), target.modelId]);
  }

  /** The share of a charged-off balance not recovered, by loan type, from charge-offs old enough for recoveries to have come in. */
  async lossGiven(asOf: string) {
    const cutoff = shiftMonthEnd(asOf, -RECOVERY_LAG_MONTHS);
    const list = await rows<{ c: string; off: number; back: number; n: number }>(
      this.pool,
      `SELECT c.loan_category AS c, SUM(c.amount) AS off, COALESCE(SUM(r.back), 0) AS back, COUNT(*) AS n
         FROM cdm_loan_chargeoff c LEFT JOIN (SELECT loan_id, SUM(amount) AS back FROM cdm_loan_recovery GROUP BY loan_id) r ON r.loan_id = c.loan_id
        WHERE c.charge_off_date <= ? GROUP BY c.loan_category`,
      [cutoff],
    ).catch(() => []);
    const total = list.reduce((s, r) => ({ off: s.off + Number(r.off), back: s.back + Number(r.back) }), { off: 0, back: 0 });
    const all = total.off ? 1 - total.back / total.off : 1;
    const clamp = (v: number) => Math.min(1, Math.max(0.2, v));
    return { overall: clamp(all), by: new Map(list.filter((r) => Number(r.n) >= 20 && Number(r.off) > 0).map((r) => [String(r.c), clamp(1 - Number(r.back) / Number(r.off))])) };
  }

  /** The allowance on loans as filed at the latest quarter end up to a date: the NCUA 5300’s for a credit union, the FFIEC’s for a bank. */
  async bookedAllowance(asOf: string) {
    const [r] = await rows<{ amount: number; q: unknown }>(this.pool, "SELECT amount, quarter_end AS q FROM cr_value WHERE code IN ('AS0048', 'RCON3123') AND amount > 0 AND quarter_end <= ? ORDER BY quarter_end DESC LIMIT 1", [asOf]).catch(() => []);
    return r ? { quarterEnd: day(r.q), allowance: Number(r.amount) } : null;
  }

  /**
   * How much of each loan type’s balance was paid down over the latest year and the first year held,
   * beside what DI’s assumed remaining life implies for a first year (the balance running off straight
   * line over it). Loans charged off in a year are left out; paying down includes payoffs.
   */
  async payoffSpeed() {
    const months = await this.months();
    if (months.length < 13) return null;
    const year = async (from: string, to: string) =>
      rows<{ c: string; start: number; end: number }>(
        this.pool,
        `SELECT l.loan_category AS c, SUM(a.balance) AS start, SUM(COALESCE(b.balance, 0)) AS end
           FROM hist_loan_account_month a JOIN cdm_loan l ON l.loan_id = a.loan_id
           LEFT JOIN hist_loan_account_month b ON b.loan_id = a.loan_id AND b.month_end = ?
          WHERE a.month_end = ? AND a.balance > 0 AND (l.charge_off_date IS NULL OR l.charge_off_date > ?) GROUP BY l.loan_category`,
        [to, from, to],
      );
    const latest = { from: months.at(-13)!, to: months.at(-1)! };
    const first = { from: months[0]!, to: months[12]! };
    const now = await year(latest.from, latest.to);
    const before = months.length > 13 ? await year(first.from, first.to) : [];
    const share = (r: { start: number; end: number } | undefined) => (r && Number(r.start) > 0 ? 1 - Number(r.end) / Number(r.start) : null);
    return {
      latest,
      first: before.length ? first : null,
      types: now
        .map((r) => {
          const life = LIFE_YEARS[r.c] ?? 2.5;
          return { category: String(r.c), balance: Number(r.start), paidDown: share(r)!, earlier: share(before.find((x) => x.c === r.c)), life, assumed: Math.min(1, 1 / life) };
        })
        .sort((a, b) => b.balance - a.balance),
    };
  }

  /**
   * What slower payoff could add to the lifetime estimate. Where a loan type pays down more slowly than its
   * assumed remaining life implies, its life is lengthened two ways: halfway to what the latest year's paydown
   * implies, and all the way, never beyond double what is assumed (a year's pace is not a forecast of decades).
   * Types that pay down faster keep the assumed life. Nothing here is booked or changes another figure.
   */
  async payoffWhatIf(): Promise<PayoffWhatIf | null> {
    const speed = await this.payoffSpeed();
    if (!speed) return null;
    const cur = await this.current();
    // Scoring every loan again takes a while: the same model on the same month-end gives the same answer.
    const key = cur ? `${cur.model.modelId}:${speed.latest.to}` : null;
    if (key && this.whatIfCache?.key === key) return this.whatIfCache.value;
    const half: Record<string, number> = {};
    const full: Record<string, number> = {};
    for (const t of speed.types) {
      const implied = t.paidDown > 0 ? 1 / t.paidDown : Infinity;
      full[t.category] = Math.max(t.life, Math.min(implied, 2 * t.life));
      half[t.category] = (t.life + full[t.category]!) / 2;
    }
    const a = await this.assess(undefined, { half, full });
    if (!a) return null;
    const lives = (c: string) => ({ lifeAssumed: LIFE_YEARS[c] ?? 2.5, lifeHalf: half[c] ?? LIFE_YEARS[c] ?? 2.5, lifeFull: full[c] ?? LIFE_YEARS[c] ?? 2.5 });
    const value: PayoffWhatIf = {
      asOf: a.asOf,
      lifetime: a.lifetime,
      half: a.scenarios.half!,
      full: a.scenarios.full!,
      types: a.pools.map((p) => ({ category: p.category, balance: p.balance, lifetime: p.lifetime, half: p.scenarios!.half!, full: p.scenarios!.full!, ...lives(p.category) })),
    };
    if (key) this.whatIfCache = { key, value };
    return value;
  }

  /** Every open loan at the latest month-end scored, added up by loan type in dollars. */
  async assess(modelId?: number, what: Record<string, Record<string, number>> = {}) {
    const cur = modelId ? null : await this.current();
    const id = modelId ?? cur?.model.modelId;
    if (!id) return null;
    const { model, categories } = await this.load(id);
    const months = await this.months();
    const k = months.length - 1;
    const asOf = months[k]!;
    const loans = await this.loans();
    const history = await this.history(months);
    const lgd = await this.lossGiven(asOf);
    const pools = new Map<string, LossPool & { weighted: number }>();
    for (const l of loans) {
      const h = history.get(Number(l.loan_id));
      const bal = h?.bal[k] ?? 0;
      if (!h || bal <= 0) continue;
      if (l.charge_off_date && day(l.charge_off_date) <= asOf) continue;
      const p = Math.min(0.999, Math.max(1e-6, predict(model, this.vector(l, h, k, asOf, categories))));
      const loss = lgd.by.get(l.loan_category) ?? lgd.overall;
      const life = LIFE_YEARS[l.loan_category] ?? 2.5;
      const e = pools.get(l.loan_category) ?? { category: l.loan_category, loans: 0, balance: 0, chance: 0, lossGiven: loss, lossGivenFromAll: !lgd.by.has(l.loan_category), twelveMonth: 0, lifetime: 0, weighted: 0 };
      e.loans += 1;
      e.balance += bal;
      e.weighted += p * bal;
      e.twelveMonth += p * bal * loss;
      e.lifetime += bal * lifetimeLoss(p, loss, life);
      for (const [name, lives] of Object.entries(what)) {
        e.scenarios ??= {};
        e.scenarios[name] = (e.scenarios[name] ?? 0) + bal * lifetimeLoss(p, loss, lives[l.loan_category] ?? life);
      }
      pools.set(l.loan_category, e);
    }
    const list = [...pools.values()].map((e) => ({ category: e.category, loans: e.loans, balance: e.balance, chance: e.balance ? e.weighted / e.balance : 0, lossGiven: e.lossGiven, lossGivenFromAll: e.lossGivenFromAll, twelveMonth: e.twelveMonth, lifetime: e.lifetime, scenarios: e.scenarios })).sort((a, b) => b.lifetime - a.lifetime);
    const sum = (f: (p: LossPool) => number) => list.reduce((s, p) => s + f(p), 0);
    const balance = sum((p) => p.balance);
    const scenarios = Object.fromEntries(Object.keys(what).map((k) => [k, sum((p) => p.scenarios?.[k] ?? 0)]));
    return { asOf, scenarios, model: cur?.model ?? (await this.models()).find((m) => m.modelId === id)!, approved: cur ? cur.approved : true, pools: list, balance, loans: sum((p) => p.loans), twelveMonth: sum((p) => p.twelveMonth), lifetime: sum((p) => p.lifetime), chance: balance ? sum((p) => p.chance * p.balance) / balance : 0 };
  }

  /** On first start: train a candidate, unless there is a version already. It waits for someone else to approve it. */
  async bootstrap() {
    if ((await this.models()).length) return null;
    return this.train('DI setup');
  }
}
