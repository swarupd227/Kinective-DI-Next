// The follow-up questions behind a net worth ratio: where deposits came from and whether they will stay,
// where the money is parked, whether growth was planned, which loans the losses came from, and what fee
// income and spending did. Each answer says what DI can't tell.
import { z } from 'zod';
import { CoreError, holdingGrowthPct, LARGE_DEPOSITOR, moveEffect, quarterEndBefore, type NetWorthDrillService, type NetWorthService, type TaskService } from '@dinext/di-core';
import { withTableActions, type ModuleTool } from './moduleAgent.ts';
import { bp, col, FROM, gap, money, p1, p2, signed, type NwKit, type Scorecard } from './netWorthKit.ts';

export interface WhyDeps {
  capital: NetWorthService;
  drill?: NetWorthDrillService;
  tasks: TaskService;
  scorecard?: Scorecard;
}

/** Spending DI treats as discretionary: management's to defer. Office operations carries the systems, so it isn't. */
export const DISCRETIONARY = ['5050', '5020', '5070', '5110'];
const INCOME = ['4040', '4070', '4080', '4050'];
const label = (end: string) => `Q${Math.ceil(Number(end.slice(5, 7)) / 3)} ${end.slice(0, 4)}`;
const pctOf = (part: number, whole: number) => (whole ? (part / whole) * 100 : 0);
const listed = (names: string[]) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);
/** "up $1.2M", "down $300K". */
const moved = (v: number) => `${v >= 0 ? 'up' : 'down'} ${money(Math.abs(v))}`;
const against = (actual: number, budget: number) => `${money(Math.abs(actual - budget))} (${p1(Math.abs(pctOf(actual - budget, budget)))}) ${actual >= budget ? 'over' : 'under'}`;

export function whyTools(deps: WhyDeps, kit: NwKit): ModuleTool[] {
  const drill = () => {
    if (!deps.drill) throw new CoreError('NOT_FOUND', 'DI doesn’t hold the account and ledger detail for this yet.');
    return deps.drill;
  };
  const open = async (ctx: Parameters<NwKit['guard']>[0]) => {
    kit.guard(ctx);
    return { ...(await kit.load()), d: drill() };
  };
  /** What a quarter's ledger income earns on the average of a balance, at an annual rate. */
  const yieldOf = (income: number, a: number, b: number) => pctOf(income * 4, (a + b) / 2);

  return [
    {
      name: 'nw_deposits',
      description: 'Where a quarter’s deposit growth came from: core shares against certificates by product, new certificates and their rates, and how much sits with large depositors.',
      input: z.object({ focus: z.enum(['sources', 'concentration']).optional().describe('concentration when asked about large depositors or concentration.') }).strict(),
      run: async (a: { focus?: 'sources' | 'concentration' }, ctx) => {
        const { now, before, d } = await open(ctx);
        const [growth, fresh, large] = await Promise.all([deps.capital.shareGrowth(before.end, now.end), d.newCertificates(before.end, now.end), d.largeDepositors(before.end, now.end)]);
        const total = growth.products.reduce((s, p) => s + p.now - p.was, 0);
        const of = (...names: string[]) => growth.products.filter((p) => names.includes(p.name)).reduce((s, p) => s + p.now - p.was, 0);
        const certificates = of('Certificates');
        const core = of('Share Savings', 'Checking');
        const sources = [
          `**Deposits ${total >= 0 ? 'grew' : 'fell'} ${money(Math.abs(total))} in ${now.label}: certificates ${signed(certificates)}, checking and share savings ${signed(core)}, the rest ${signed(total - certificates - core)}.** ${certificates > 0 && certificates >= total ? 'The growth is rate-bought: certificates account for all of it.' : certificates > total / 2 ? 'Most of it is rate-bought, in certificates.' : 'Most of it is not in certificates.'}`,
          `New certificates opened in the quarter and still open hold ${money(fresh.balance)} (${fresh.count.toLocaleString('en-US')} accounts) at ${p2(fresh.ratePct)} on average.`,
        ];
        const concentration = `**${large.count.toLocaleString('en-US')} members hold more than ${money(LARGE_DEPOSITOR)} each, ${money(large.balance)} in all (${p1(pctOf(large.balance, large.total))} of deposits), ${moved(large.balance - large.was)} among the same people in the quarter.** The twenty largest hold ${money(large.top20)} (${p1(pctOf(large.top20, large.total))}); the largest, ${money(large.largest)}.`;
        const marked = await d.marked(before.end, now.end);
        const special = marked?.specials.map((x) => `${money(x.balance)} of the quarter’s new certificates came through the ${x.name.toLowerCase()} (${x.count.toLocaleString('en-US')} accounts at ${p2(x.ratePct)})`).join('; ');
        const missing = marked
          ? `${special || 'None of the quarter’s new certificates is marked as a rate special'}${marked.publicUnits.count ? `; public-unit accounts hold ${money(marked.publicUnits.balance)}` : '; no account is marked as public-unit money'}. The special is marked in illustrative data.`.replace(/^./, (c) => c.toUpperCase())
          : 'DI can’t yet say whether money came from a promotion or a public unit: neither is marked.';
        const products = kit.table(`Deposits by product, ${before.label} to ${now.label}`, ctx.runId, 'networth.deposits', [col('name', 'Product'), col('now', now.label), col('change', 'Change')], growth.products.map((p) => ({ name: p.name, now: money(p.now), change: signed(p.now - p.was) })));
        const big = kit.table(`Large depositors at ${now.label}`, ctx.runId, 'networth.large', [col('group', 'Group'), col('now', 'Holds'), col('share', 'Of deposits'), col('change', 'Change in quarter')], [
          { group: `Over ${money(LARGE_DEPOSITOR)} each (${large.count.toLocaleString('en-US')} members)`, now: money(large.balance), share: p1(pctOf(large.balance, large.total)), change: signed(large.balance - large.was) },
          { group: 'Twenty largest', now: money(large.top20), share: p1(pctOf(large.top20, large.total)), change: signed(large.top20 - large.top20Was) },
        ]);
        const first = a.focus === 'concentration';
        return {
          text: [...(first ? [concentration, ...sources] : [...sources, concentration.replace(/\*\*/g, '')]), missing].join('\n\n'),
          blocks: first ? [big, products] : [products, big],
          sources: [FROM.accounts],
          suggestions: ['Will the new deposits stay?', 'What would lowering certificate rates do to our net worth ratio?'],
        };
      },
    },
    {
      name: 'nw_stay',
      description: 'Whether recent deposit growth looks like staying: this quarter against the same quarter a year ago, quarter by quarter, and the certificates maturing in the next year.',
      input: z.object({}).strict(),
      run: async (_: unknown, ctx) => {
        const { now, before, d } = await open(ctx);
        const [history, fresh, due] = await Promise.all([d.depositQuarters(now.end), d.newCertificates(before.end, now.end), d.maturities(now.end)]);
        const changes = history.slice(1).map((x, i) => ({ end: x.end, balance: x.balance, change: x.balance - history[i]!.balance }));
        const last = changes.at(-1);
        if (!last) throw new CoreError('NOT_FOUND', 'DI needs more than one quarter of deposit history.');
        const yearAgo = changes.find((x) => x.end === quarterEndBefore(now.end, 4));
        const usual = yearAgo && Math.abs(last.change - yearAgo.change) <= Math.max(Math.abs(yearAgo.change) * 0.25, 2e6);
        const season = yearAgo
          ? `**${now.label}’s ${signed(last.change)} is ${usual ? 'much like' : last.change > yearAgo.change ? 'more than' : 'less than'} the ${signed(yearAgo.change)} of ${label(yearAgo.end)}**, so ${usual ? 'on this history it looks like the usual pattern, not a one-off' : 'it isn’t explained by the season alone'}.`
          : `**Deposits moved ${signed(last.change)} in ${now.label}.** There is no same quarter a year earlier to compare it with.`;
        const next = due.slice(0, 4);
        const table = kit.table('Deposits, quarter by quarter', ctx.runId, 'networth.season', [col('quarter', 'Quarter'), col('balance', 'Deposits'), col('change', 'Change')], changes.slice(-7).map((x) => ({ quarter: label(x.end), balance: money(x.balance), change: signed(x.change) })));
        const maturing = kit.table('Certificates maturing', ctx.runId, 'networth.maturities', [col('quarter', 'Quarter'), col('balance', 'Maturing')], next.map((m) => ({ quarter: label(m.end), balance: money(m.balance) })));
        return {
          text: [season, `The quarter’s new certificates (${money(fresh.balance)} at ${p2(fresh.ratePct)}) are the part bought on rate. ${money(next[0]?.balance ?? 0)} of certificates mature in ${label(next[0]!.end)} and ${money(next.reduce((s, m) => s + m.balance, 0))} within a year.`, 'DI can’t say who will renew, and doesn’t mark one-time money.'].join('\n\n'),
          blocks: [table, maturing],
          sources: [FROM.accounts],
          suggestions: ['What would lowering certificate rates do to our net worth ratio?', `Where did our deposit growth come from this quarter?`],
        };
      },
    },
    {
      name: 'nw_parked',
      description: 'Where the year’s asset growth sits (loans, investments, cash) and what each earns against the cost of funds.',
      input: z.object({}).strict(),
      run: async (_: unknown, ctx) => {
        const { q, now, before, d } = await open(ctx);
        const first = q[Math.max(0, q.length - 5)]!;
        const lines = await d.ledger(['4010', '4030', '4060'], now.end);
        const earned = (gl: string) => lines.find((l) => l.gl === gl)?.now ?? 0;
        const sides = [
          { name: 'Loans', now: now.loans, was: first.loans, rate: yieldOf(earned('4010'), now.loans, before.loans) },
          { name: 'Investments', now: now.investments, was: first.investments, rate: yieldOf(earned('4030'), now.investments, before.investments) },
          { name: 'Cash', now: now.cash, was: first.cash, rate: yieldOf(earned('4060'), now.cash, before.cash) },
        ];
        const [loans, investments, cash] = sides as [(typeof sides)[number], (typeof sides)[number], (typeof sides)[number]];
        const funds = now.flows ? yieldOf(now.flows.interestCost, now.shares + now.borrowings, before.shares + before.borrowings) : null;
        const grew = now.assets - first.assets;
        const parked = investments.now - investments.was + cash.now - cash.was;
        const share = (v: number) => `${money(v)}${grew > 0 && v >= 0 ? ` (${Math.round(pctOf(v, grew))}%)` : ''}`;
        const lead = grew > 0 && parked > 0
          ? `**${money(parked)} of the ${money(grew)} asset growth over the 12 months to ${now.label} (${Math.round(pctOf(parked, grew))}%) went into investments and cash**, earning ${p2(investments.rate)} and ${p2(cash.rate)}${funds !== null ? ` against a ${p2(funds)} cost of funds` : ''}. Loans took ${share(loans.now - loans.was)}, earning ${p2(loans.rate)}.`
          : `**Over the 12 months to ${now.label} total assets ${grew >= 0 ? 'grew' : 'shrank'} ${money(Math.abs(grew))}: loans ${signed(loans.now - loans.was)}, investments and cash ${signed(parked)}.** In ${now.label} loans earned ${p2(loans.rate)}, investments ${p2(investments.rate)} and cash ${p2(cash.rate)}${funds !== null ? `, against a ${p2(funds)} cost of funds` : ''}.`;
        const table = kit.table(`Where the money is, ${first.label} to ${now.label}`, ctx.runId, 'networth.parked', [col('name', 'Asset'), col('now', now.label), col('change', 'Change in 12 months'), col('rate', `Earned in ${now.label}`)], sides.map((s) => ({ name: s.name, now: money(s.now), change: signed(s.now - s.was), rate: p2(s.rate) })));
        return {
          text: [lead, `Rates are for ${now.label}, at an annual rate; the rate on cash is the interest on Federal Reserve balances over all cash. Investments and cash hold ${money(investments.now + cash.now)} in all, ${p1(pctOf(investments.now + cash.now, now.assets))} of assets.`].join('\n\n'),
          blocks: [table],
          suggestions: ['Is our growth ahead of the budget and the capital plan?', 'How can we improve our net worth ratio?'],
          sources: [FROM.report, FROM.ledger],
        };
      },
    },
    {
      name: 'nw_plan',
      description: 'Whether loan, share and asset growth are ahead of the budget and what the capital position can carry.',
      input: z.object({}).strict(),
      run: async (_: unknown, ctx) => {
        const { now, bench, pace } = await open(ctx);
        const rows = deps.scorecard ? await deps.scorecard() : [];
        const pick = (key: string) => rows.find((r) => r.key === key);
        const lines = [pick('loan_growth'), pick('deposit_growth')].filter((r) => r !== undefined && r.actual !== null && r.plan !== null) as { label: string; key: string; actual: number; plan: number }[];
        const holds = holdingGrowthPct(now, pace.roaPct);
        const outruns = pace.growthPct > holds;
        const plan = bench.plan?.value;
        const table = kit.table(`Growth against plan, ${now.label}`, ctx.runId, 'networth.plan', [col('measure', 'Measure'), col('actual', 'Actual'), col('plan', 'Plan'), col('where', 'Where we are')], [
          ...lines.map((r) => ({ measure: r.label, actual: p1(r.actual), plan: p1(r.plan), where: `${Math.abs(r.actual - r.plan).toFixed(1)} pts ${r.actual >= r.plan ? 'ahead' : 'behind'}` })),
          ...(plan !== undefined ? [{ measure: 'Net worth ratio', actual: p2(now.ratio), plan: p2(plan), where: bp(Math.round((now.ratio - plan) * 100)) }] : []),
        ]);
        const stands = (r: { key: string; actual: number; plan: number }) => `${r.key === 'loan_growth' ? 'loan growth' : 'share growth'} is ${Math.abs(r.actual - r.plan) < 0.05 ? 'on plan' : r.actual > r.plan ? 'ahead' : 'behind'} (${p1(r.actual)} against ${p1(r.plan)} planned)`;
        const first = lines.map(stands).join(' and ');
        return {
          text: [
            first ? `**${first.charAt(0).toUpperCase()}${first.slice(1)}.**${plan !== undefined ? ` The net worth ratio is ${gap(now.ratio, plan)} the ${p2(plan)} capital plan.` : ''}` : '**DI has no growth targets on file to compare with.**',
            `The budget has no line for total assets. They grew ${p1(pace.growthPct)} in the year; at the recent return the ratio would fall only if assets grew faster than ${p1(holds)} a year, so growth ${outruns ? 'is outrunning what earnings carry' : 'isn’t outrunning capital'}.`,
          ].join('\n\n'),
          blocks: [table],
          suggestions: ['Should we lower the asset growth target in the budget?', 'Where is our net worth ratio heading?'],
          sources: [FROM.plan, FROM.report],
        };
      },
    },
    {
      name: 'nw_losses',
      description: 'Where loan losses came from: credit loss expense, net charge-offs and late loans by portfolio, and for an underwriting question the losses by credit score. DI doesn’t judge underwriting policy.',
      input: z.object({ focus: z.enum(['provision', 'underwriting']).optional() }).strict(),
      run: async (a: { focus?: 'provision' | 'underwriting' }, ctx) => {
        const { q, now, before, d } = await open(ctx);
        const books = await d.portfolios(before.end, now.end);
        const top = books[0];
        if (!top) throw new CoreError('NOT_FOUND', 'DI has no loan history for this quarter.');
        const lost = books.reduce((s, p) => s + p.lost, 0);
        const lostBefore = books.reduce((s, p) => s + p.lostBefore, 0);
        const rose = [...books].sort((x, y) => y.lost - y.lostBefore - (x.lost - x.lostBefore))[0]!;
        let expense = '';
        if (now.flows && before.flows) {
          const earlier = q.slice(0, -1).flatMap((x) => (x.flows ? [x.flows.creditLoss] : []));
          const [low, high] = [Math.min(...earlier), Math.max(...earlier)];
          const range = earlier.length < 2 ? '' : now.flows.creditLoss > high ? ` That is above every earlier quarter on file (${money(low)} to ${money(high)}).` : now.flows.creditLoss < low ? ` That is below every earlier quarter on file (${money(low)} to ${money(high)}).` : ` That is within the range of earlier quarters on file (${money(low)} to ${money(high)}).`;
          expense = `**Credit loss expense was ${money(now.flows.creditLoss)} in ${now.label}, ${moved(now.flows.creditLoss - before.flows.creditLoss)} (${p1(Math.abs(pctOf(now.flows.creditLoss - before.flows.creditLoss, before.flows.creditLoss)))}) on ${before.label}.**${range}`;
        }
        const late = (p: typeof top) => `its share 60 days or more late ${p.late > p.lateBefore + 0.005 ? 'rose' : p.late < p.lateBefore - 0.005 ? 'fell' : 'held'} from ${p2(p.lateBefore)} to ${p2(p.late)}`;
        const losses = (p: typeof top) => `${money(p.lost)}, ${p.lost >= p.lostBefore ? 'up' : 'down'} from ${money(p.lostBefore)}`;
        const where = `Net charge-offs were ${money(lost)} in ${now.label}, ${lost >= lostBefore ? 'up' : 'down'} from ${money(lostBefore)}. ${top.name} lost the most, ${losses(top)}, while ${late(top)}.${rose !== top && rose.lost > rose.lostBefore ? ` The largest rise was in ${rose.name.toLowerCase()}, to ${losses(rose)}.` : ''}`;
        const table = kit.table(`Losses by portfolio, ${now.label}`, ctx.runId, 'networth.losses', [col('name', 'Portfolio'), col('lost', `Net losses ${now.label}`), col('was', before.label), col('late', '60+ late'), col('lateWas', `60+ in ${before.label}`)], books.map((p) => ({ name: p.name, lost: money(p.lost), was: money(p.lostBefore), late: p2(p.late), lateWas: p2(p.lateBefore) })));
        const collect = ctx.modules.includes('collections') ? [{ label: 'Prepare collections outreach', ask: 'Prepare outreach tasks for the early-warning watch list' }] : [];
        if (a.focus === 'underwriting') {
          const bands = await d.lossesByScore(top.name, now.end);
          const total = (k: 'amount' | 'lent') => bands.reduce((s, b) => s + b[k], 0);
          const low = (k: 'amount' | 'lent') => bands.filter((b) => b.band === 'Under 620' || b.band === '620 to 679').reduce((s, b) => s + b[k], 0);
          const byScore = kit.table(`${top.name} by credit score at origination`, ctx.runId, 'networth.scores', [col('band', 'Score'), col('lent', 'Share of lending'), col('share', 'Share of charge-offs'), col('amount', 'Charged off in a year')], bands.map((b) => ({ band: b.band, lent: p1(pctOf(b.lent, total('lent'))), share: p1(pctOf(b.amount, total('amount'))), amount: money(b.amount) })));
          const base = total('amount') && total('lent') ? `Borrowers who scored under 680 took ${p1(pctOf(low('lent'), total('lent')))} of the money lent in ${top.name.toLowerCase()}, and account for ${p1(pctOf(low('amount'), total('amount')))} of what was charged off there in the last year.` : '';
          return {
            text: [`**Whether to tighten underwriting is for its policy owners: DI doesn’t judge it.** Here is what the losses show.`, base, `${top.name} lost the most in ${now.label}, ${losses(top)}, while ${late(top)}.`].filter(Boolean).join('\n\n'),
            blocks: [withTableActions(byScore, [{ label: 'Ask for a review', ask: `Ask for an underwriting review of ${top.name.toLowerCase()} loans` }, ...collect])],
            suggestions: ['Did the provision for credit losses jump, and which loan portfolio caused it?'],
            sources: [FROM.loans],
          };
        }
        return {
          text: [expense, where].filter(Boolean).join('\n\n'),
          blocks: [withTableActions(table, collect)],
          suggestions: ['Should we tighten underwriting on the portfolio causing the losses?', 'Show delinquency 60+ by branch'],
          sources: [FROM.loans, FROM.report],
        };
      },
    },
    {
      name: 'nw_fees',
      description: 'Non-interest income by ledger line: this quarter against the last, and the year to date against budget.',
      input: z.object({}).strict(),
      run: async (_: unknown, ctx) => {
        const { now, before, d } = await open(ctx);
        const lines = await d.ledger(INCOME, now.end);
        const sum = (k: 'now' | 'was' | 'ytd' | 'budget') => lines.reduce((s, l) => s + l[k], 0);
        const short = [...lines].sort((a, b) => a.ytd - a.budget - (b.ytd - b.budget))[0];
        const table = kit.table(`Non-interest income to ${now.label}`, ctx.runId, 'networth.fees', [col('line', 'Line'), col('now', now.label), col('was', before.label), col('ytd', 'Year to date'), col('budget', 'Budget'), col('gap', 'Against budget')], lines.map((l) => ({ line: l.name, now: money(l.now), was: money(l.was), ytd: money(l.ytd), budget: money(l.budget), gap: signed(l.ytd - l.budget) })));
        const drop = sum('now') < sum('was');
        const filed = (await kit.load()).before.flows?.otherIncome;
        const apart = filed !== undefined && Math.abs(filed - sum('was')) >= 5000 ? `These are the general ledger’s figures. For ${before.label} the filed 5300 shows ${money(filed)} of other income against the ledger’s ${money(sum('was'))}, so changes on the two differ by ${money(Math.abs(filed - sum('was')))}.` : '';
        const kinds = await d.feeKinds(now.end);
        const ends = [...new Set(kinds.map((k) => k.end))];
        const at = (end: string | undefined, kind: string) => kinds.find((k) => k.end === end && k.kind === kind)?.amount ?? 0;
        const od = 'Overdraft and NSF';
        const [last, prior, oldest] = [ends.at(-1), ends.at(-2), ends[0]];
        const overdraft = last && prior ? `Overdraft and NSF fees were ${money(at(last, od))} in ${label(last)}, ${moved(at(last, od) - at(prior, od))} on ${label(prior)}${oldest && oldest !== prior ? ` and ${moved(at(last, od) - at(oldest, od))} on ${label(oldest)}` : ''}.` : 'DI doesn’t separate overdraft fees from other fee income.';
        const byKind = last && prior ? kit.table(`Fee income by kind, ${label(last)}`, ctx.runId, 'networth.feekinds', [col('kind', 'Kind'), col('now', label(last)), col('was', label(prior)), col('change', 'Change')], [...new Set(kinds.map((k) => k.kind))].map((k) => ({ kind: k, now: money(at(last, k)), was: money(at(prior, k)), change: signed(at(last, k) - at(prior, k)) }))) : null;
        return {
          text: [
            `**Non-interest income ${drop ? 'fell' : 'didn’t drop'}: ${money(sum('now'))} in ${now.label}, ${moved(sum('now') - sum('was'))} on ${before.label}.** For the year to date it is ${money(sum('ytd'))} against a ${money(sum('budget'))} budget, ${against(sum('ytd'), sum('budget'))}.`,
            short && short.ytd < short.budget ? `The line furthest behind is ${short.name.toLowerCase()}: ${against(short.ytd, short.budget)} budget.` : 'No line is behind budget.',
            overdraft && short?.gl === '4040' && last && prior && at(last, od) < at(prior, od) ? `${overdraft} That is the part of fee income that is falling; DI has no budget by kind, so it can’t say how much of the gap it explains.` : overdraft,
            apart,
          ].filter(Boolean).join('\n\n'),
          blocks: byKind ? [table, byKind] : [table],
          suggestions: ['Where can we defer or cut discretionary spending?', 'How can we improve our net worth ratio?'],
          sources: byKind ? [FROM.ledger, FROM.feeKinds] : [FROM.ledger],
        };
      },
    },
    {
      name: 'nw_spending',
      description: 'Discretionary spending against budget, and what trimming it would do to the net worth ratio a year ahead.',
      input: z.object({}).strict(),
      run: async (_: unknown, ctx) => {
        const { q, now, pace, d } = await open(ctx);
        const lines = await d.ledger(DISCRETIONARY, now.end);
        const months = Number(now.end.slice(5, 7));
        const ytd = lines.reduce((s, l) => s + l.ytd, 0);
        const budget = lines.reduce((s, l) => s + l.budget, 0);
        const over = lines.filter((l) => l.ytd > l.budget);
        const back = (over.reduce((s, l) => s + l.ytd - l.budget, 0) * 12) / months;
        const five = (ytd * 0.05 * 12) / months;
        const worth = (v: number) => `${money(v)} a year (${bp(moveEffect(q, pace, v, 0).bp)} on the ratio a year ahead)`;
        const table = kit.table(`Discretionary spending, year to ${now.label}`, ctx.runId, 'networth.spending', [col('line', 'Line'), col('ytd', 'Spent'), col('budget', 'Budget'), col('gap', 'Against budget')], lines.map((l) => ({ line: l.name, ytd: money(l.ytd), budget: money(l.budget), gap: signed(l.ytd - l.budget) })));
        return {
          text: [
            `**Discretionary spending is ${money(ytd)} for the year to ${now.label}, ${against(ytd, budget)} budget.** DI counts ${listed(lines.map((l) => l.name.toLowerCase()))}; which spending can wait is management’s call.`,
            over.length ? `Over budget: ${over.map((l) => `${l.name.toLowerCase()} by ${money(l.ytd - l.budget)}`).join(', ')}. Bringing ${over.length === 1 ? 'it' : 'them'} back to budget is worth about ${worth(back)}.` : 'No discretionary line is over budget.',
            `Cutting all of these 5% would be worth about ${worth(five)}.`,
          ].join('\n\n'),
          blocks: [over.length ? withTableActions(table, [{ label: 'Take to management', ask: 'Put the net worth what-if “bring discretionary spending back to budget” on the management agenda' }]) : table],
          suggestions: ['Are operating expenses over budget, and which expense lines caused it?', 'How can we improve our net worth ratio?'],
          sources: [FROM.ledger, FROM.report],
        };
      },
    },
    {
      name: 'nw_one_time',
      description: 'Items in earnings that won’t recur (securities losses, settlements, merger costs, special dividends and the like), and net income without them.',
      input: z.object({}).strict(),
      run: async (_: unknown, ctx) => {
        kit.guard(ctx);
        const { q, now } = await kit.load();
        const marked = await deps.capital.oneTimes();
        if (marked === null) return { text: '**DI doesn’t have one-time items marked yet,** so it can’t separate them from the run rate.', suggestions: [`What earned our net worth in ${now.label}?`], sources: [] };
        const year = q.slice(-4);
        const found = marked.filter((x) => year.some((y) => y.end === x.end));
        const effect = (end: string) => found.filter((x) => x.end === end).reduce((s, x) => s + x.effect, 0);
        const income = year.reduce((s, x) => s + (x.flows?.netIncome ?? 0), 0);
        const total = found.reduce((s, x) => s + x.effect, 0);
        const flows = now.flows;
        const table = kit.table('One-time items, last four quarters', ctx.runId, 'networth.onetime', [col('quarter', 'Quarter'), col('item', 'Item'), col('effect', 'Effect on net income')], found.map((x) => ({ quarter: x.label, item: x.item, effect: signed(x.effect) })));
        const run = kit.table('Net income with and without them', ctx.runId, 'networth.runrate', [col('quarter', 'Quarter'), col('reported', 'Reported'), col('run', 'Without one-time items')], year.flatMap((x) => (x.flows ? [{ quarter: x.label, reported: money(x.flows.netIncome), run: money(x.flows.netIncome - effect(x.end)) }] : [])));
        return {
          text: [
            !found.length
              ? '**No one-time item is marked in the last four quarters.**'
              : `**${flows && effect(now.end) ? `Without one-time items, ${now.label} earned ${money(flows.netIncome - effect(now.end))}, not ${money(flows.netIncome)}.` : `${now.label} has no one-time item.`}** Over four quarters they ${total >= 0 ? 'added' : 'took'} ${money(Math.abs(total))} of ${money(income)} net income: ${found.map((x) => `${x.item.charAt(0).toLowerCase()}${x.item.slice(1)} (${x.label}, ${signed(x.effect)})`).join('; ')}.`,
            'Nothing else is marked: no securities losses or legal settlements. The marks are illustrative.',
          ].join('\n\n'),
          blocks: found.length ? [table, run] : [run],
          suggestions: [`What earned our net worth in ${now.label}?`, 'How can we improve our net worth ratio?'],
          sources: [FROM.oneTime, FROM.report],
        };
      },
    },
    {
      name: 'nw_review',
      description: 'Prepare a request to lending leadership to review underwriting on a portfolio, with its loss figures. Returns approval_required.',
      input: z.object({ portfolio: z.string().min(3).max(40) }).strict(),
      run: async (a: { portfolio: string }, ctx) => {
        const { now, before, d } = await open(ctx);
        const p = (await d.portfolios(before.end, now.end)).find((x) => x.name.toLowerCase() === a.portfolio.toLowerCase());
        if (!p) throw new CoreError('NOT_FOUND', `DI has no loan portfolio called ${a.portfolio}.`);
        const notes = `From ${ctx.user.name}. ${p.name}: ${money(p.lost)} net charge-offs in ${now.label} (${money(p.lostBefore)} in ${before.label}), ${p2(p.late)} of balances 60+ days late (${p2(p.lateBefore)}). Please review the underwriting; DI makes no recommendation on policy.`;
        return { change: kit.task({ owner: { userId: 'team:lending', name: 'Lending leadership' }, title: `Net worth: review underwriting, ${p.name.toLowerCase()}`, notes, dueInDays: 14 }, { summary: `Ask lending leadership to review ${p.name.toLowerCase()} underwriting`, label: 'Task for Lending leadership', after: `Review underwriting, ${p.name.toLowerCase()} · with the loss figures`, text: `I’ve prepared the request to **lending leadership** to review ${p.name.toLowerCase()} underwriting, with the figures. The decision stays with them.`, done: `Asked lending leadership to review ${p.name.toLowerCase()} underwriting.`, risk: 'low' }) };
      },
      apply: kit.apply,
    },
  ];
}
