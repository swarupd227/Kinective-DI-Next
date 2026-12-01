// The follow-up questions behind a net worth ratio: where deposits came from and whether they will stay,
// where the money is parked, whether growth was planned, which loans the losses came from, and what fee
// income and spending did. Each answer says what DI can't tell.
import { z } from 'zod';
import { CoreError, holdingGrowthPct, LARGE_DEPOSITOR, moveEffect, quarterEndBefore, type NetWorthDrillService, type NetWorthService, type TaskService } from '@dinext/di-core';
import { withTableActions, type ModuleTool } from './moduleAgent.ts';
import { bp, col, money, p1, p2, signed, type NwKit, type Scorecard } from './netWorthKit.ts';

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
        const missing = 'DI can’t yet say whether money came from a promotion or a public unit: neither is marked.';
        const products = kit.table(`Deposits by product, ${before.label} to ${now.label}`, ctx.runId, 'networth.deposits', [col('name', 'Product'), col('now', now.label), col('change', 'Change')], growth.products.map((p) => ({ name: p.name, now: money(p.now), change: signed(p.now - p.was) })));
        const big = kit.table(`Large depositors at ${now.label}`, ctx.runId, 'networth.large', [col('group', 'Group'), col('now', 'Holds'), col('share', 'Of deposits'), col('change', 'Change in quarter')], [
          { group: `Over ${money(LARGE_DEPOSITOR)} each (${large.count.toLocaleString('en-US')} members)`, now: money(large.balance), share: p1(pctOf(large.balance, large.total)), change: signed(large.balance - large.was) },
          { group: 'Twenty largest', now: money(large.top20), share: p1(pctOf(large.top20, large.total)), change: signed(large.top20 - large.top20Was) },
        ]);
        const first = a.focus === 'concentration';
        return {
          text: [...(first ? [concentration, ...sources] : [...sources, concentration.replace(/\*\*/g, '')]), missing].join('\n\n'),
          blocks: first ? [big, products] : [products, big],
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
        const verdict = parked > loans.now - loans.was ? 'More of the growth sits in investments and cash than in loans' : parked > 0 ? 'Most of the growth went into loans' : 'Investments and cash shrank: the growth went into loans';
        const table = kit.table(`Where the money is, ${first.label} to ${now.label}`, ctx.runId, 'networth.parked', [col('name', 'Asset'), col('now', now.label), col('change', 'Change'), col('rate', `Earned in ${now.label}`)], sides.map((s) => ({ name: s.name, now: money(s.now), change: signed(s.now - s.was), rate: p2(s.rate) })));
        return {
          text: [
            `**${verdict}.** Total assets ${grew >= 0 ? 'grew' : 'shrank'} ${money(Math.abs(grew))} since ${first.label}: loans ${signed(loans.now - loans.was)}, investments ${signed(investments.now - investments.was)}, cash ${signed(cash.now - cash.was)}.`,
            `In ${now.label}, at an annual rate, loans earned ${p2(loans.rate)}, investments ${p2(investments.rate)} and cash ${p2(cash.rate)} (interest on Federal Reserve balances over all cash)${funds !== null ? `, against a ${p2(funds)} cost of funds` : ''}. Together, investments and cash hold ${money(investments.now + cash.now)}, ${p1(pctOf(investments.now + cash.now, now.assets))} of assets.`,
          ].join('\n\n'),
          blocks: [table],
          suggestions: ['Is our growth ahead of the budget and the capital plan?', 'How can we improve our net worth ratio?'],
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
        const said = lines.map((r) => `${r.key === 'loan_growth' ? 'loan growth' : 'share growth'} ${p1(r.actual)} against ${p1(r.plan)} planned (${Math.abs(r.actual - r.plan) < 0.05 ? 'on plan' : r.actual > r.plan ? 'ahead' : 'behind'})`);
        const holds = holdingGrowthPct(now, pace.roaPct);
        const outruns = pace.growthPct > holds;
        const plan = bench.plan?.value;
        const table = kit.table(`Growth against plan, ${now.label}`, ctx.runId, 'networth.plan', [col('measure', 'Measure'), col('actual', 'Actual'), col('plan', 'Plan or limit'), col('where', 'Where we are')], [
          ...lines.map((r) => ({ measure: r.label, actual: p1(r.actual), plan: p1(r.plan), where: `${Math.abs(r.actual - r.plan).toFixed(1)} pts ${r.actual >= r.plan ? 'ahead' : 'behind'}` })),
          { measure: 'Total asset growth, 12 months', actual: p1(pace.growthPct), plan: `${p1(holds)} before the ratio falls`, where: outruns ? 'Outrunning earnings' : 'Within what earnings carry' },
          ...(plan !== undefined ? [{ measure: 'Net worth ratio', actual: p2(now.ratio), plan: p2(plan), where: bp(Math.round((now.ratio - plan) * 100)) }] : []),
        ]);
        return {
          text: [
            `**Growth is ${outruns ? 'ahead of what earnings can carry' : 'not outrunning capital'}.** Total assets grew ${p1(pace.growthPct)} in the year; at the recent return the ratio would only start falling above ${p1(holds)}.`,
            said.length ? `Against the budget: ${said.join('; ')}.` : 'DI has no growth targets on file to compare with.',
            plan !== undefined ? `The ratio is ${p2(now.ratio)} against the ${p2(plan)} capital plan.` : '',
          ].filter(Boolean).join('\n\n'),
          blocks: [table],
          suggestions: ['Should we lower the asset growth target in the budget?', 'Where is our net worth ratio heading?'],
        };
      },
    },
    {
      name: 'nw_losses',
      description: 'Where loan losses came from: credit loss expense, net charge-offs and late loans by portfolio, and for an underwriting question the losses by credit score. DI doesn’t judge underwriting policy.',
      input: z.object({ focus: z.enum(['provision', 'underwriting']).optional() }).strict(),
      run: async (a: { focus?: 'provision' | 'underwriting' }, ctx) => {
        const { now, before, d } = await open(ctx);
        const books = await d.portfolios(before.end, now.end);
        const top = books[0];
        if (!top) throw new CoreError('NOT_FOUND', 'DI has no loan history for this quarter.');
        const lost = books.reduce((s, p) => s + p.lost, 0);
        const lostBefore = books.reduce((s, p) => s + p.lostBefore, 0);
        const rose = [...books].sort((x, y) => y.lost - y.lostBefore - (x.lost - x.lostBefore))[0]!;
        const expense = now.flows && before.flows ? `**Credit loss expense was ${money(now.flows.creditLoss)} in ${now.label}, ${moved(now.flows.creditLoss - before.flows.creditLoss)} (${p1(Math.abs(pctOf(now.flows.creditLoss - before.flows.creditLoss, before.flows.creditLoss)))}) on ${before.label}.** The ledger holds one figure for it, so DI can’t split it by portfolio; net charge-offs show where losses came from.` : '';
        const late = (p: typeof top) => `${p2(p.late)} of it is 60 days or more late, ${p.late > p.lateBefore + 0.005 ? 'up' : p.late < p.lateBefore - 0.005 ? 'down' : 'unchanged'} from ${p2(p.lateBefore)}`;
        const where = `${top.name} lost the most: ${money(top.lost)} of ${money(lost)} net charge-offs in ${now.label}, ${top.lost >= top.lostBefore ? 'up' : 'down'} from ${money(top.lostBefore)} in ${before.label} (all loans ${money(lostBefore)} then). ${late(top)}.${rose !== top && rose.lost > rose.lostBefore ? ` The largest rise was in ${rose.name.toLowerCase()}, ${moved(rose.lost - rose.lostBefore)}; ${late(rose)}.` : ''}`;
        const table = kit.table(`Losses by portfolio, ${now.label}`, ctx.runId, 'networth.losses', [col('name', 'Portfolio'), col('lost', `Net losses ${now.label}`), col('was', before.label), col('late', '60+ late'), col('lateWas', `60+ in ${before.label}`)], books.map((p) => ({ name: p.name, lost: money(p.lost), was: money(p.lostBefore), late: p2(p.late), lateWas: p2(p.lateBefore) })));
        const collect = ctx.modules.includes('collections') ? [{ label: 'Prepare collections outreach', ask: 'Prepare outreach tasks for the early-warning watch list' }] : [];
        if (a.focus === 'underwriting') {
          const bands = await d.lossesByScore(top.name, now.end);
          const all = bands.reduce((s, b) => s + b.amount, 0);
          const low = bands.filter((b) => b.band === 'Under 620' || b.band === '620 to 679').reduce((s, b) => s + b.amount, 0);
          const byScore = kit.table(`${top.name}: a year’s charge-offs by credit score at origination`, ctx.runId, 'networth.scores', [col('band', 'Score'), col('loans', 'Loans'), col('amount', 'Charged off')], bands.map((b) => ({ band: b.band, loans: b.loans.toLocaleString('en-US'), amount: money(b.amount) })));
          return {
            text: [`**Whether to tighten underwriting is for its policy owners: DI doesn’t judge it.** Here is what the losses show.`, where, all ? `Over the last year, ${p1(pctOf(low, all))} of what was charged off in ${top.name.toLowerCase()} was to borrowers who scored under 680 when the loan was made.` : ''].filter(Boolean).join('\n\n'),
            blocks: [withTableActions(byScore, [{ label: 'Ask for a review', ask: `Ask for an underwriting review of ${top.name.toLowerCase()} loans` }, ...collect]), table],
            suggestions: [`Ask for an underwriting review of ${top.name.toLowerCase()} loans`],
          };
        }
        return {
          text: [expense, where].filter(Boolean).join('\n\n'),
          blocks: [withTableActions(table, collect)],
          suggestions: ['Should we tighten underwriting on the portfolio causing the losses?', 'Show delinquency 60+ by branch'],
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
        return {
          text: [
            `**Non-interest income ${drop ? 'fell' : 'didn’t drop'}: ${money(sum('now'))} in ${now.label}, ${moved(sum('now') - sum('was'))} on ${before.label}.** For the year to date it is ${money(sum('ytd'))} against a ${money(sum('budget'))} budget, ${against(sum('ytd'), sum('budget'))}.`,
            short && short.ytd < short.budget ? `The line furthest behind is ${short.name.toLowerCase()}: ${against(short.ytd, short.budget)} budget.` : 'No line is behind budget.',
            'DI doesn’t separate overdraft fees from other fee income.',
          ].join('\n\n'),
          blocks: [table],
          suggestions: ['Where can we defer or cut discretionary spending?', 'How can we improve our net worth ratio?'],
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
            `**Discretionary spending is ${money(ytd)} for the year to ${now.label}, ${against(ytd, budget)} budget.** DI counts ${lines.map((l) => l.name.toLowerCase()).join(', ')}; which spending can wait is management’s call.`,
            over.length ? `Over budget: ${over.map((l) => `${l.name.toLowerCase()} by ${money(l.ytd - l.budget)}`).join(', ')}. Bringing ${over.length === 1 ? 'it' : 'them'} back to budget is worth about ${worth(back)}.` : 'No discretionary line is over budget.',
            `Cutting all of these 5% would be worth about ${worth(five)}.`,
          ].join('\n\n'),
          blocks: [over.length ? withTableActions(table, [{ label: 'Add to ALCO', ask: 'Put the net worth what-if “bring discretionary spending back to budget” on the ALCO agenda' }]) : table],
          suggestions: ['Are operating expenses over budget, and which expense lines caused it?', 'How can we improve our net worth ratio?'],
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
