// A credit union's allowance for credit losses, on the delinquency agent: how well it covers 60+
// delinquency and how that moved, whether it is enough beside DI's own estimate, what a recession would
// add, the provision that fed it, and coverage by loan type. Every figure is worked out in code.
// Setting the reserve and running the official CECL model stay with the credit union.
import { z } from 'zod';
import type { ChartBlock } from '@dinext/block-schemas';
import { CECL_HEAVY, CECL_LIGHT, CECL_SHORT, CoreError, type DelinquencyService } from '@dinext/di-core';
import { moduleTable, type ModuleContext, type ModuleSpec, type ModuleTool } from './moduleAgent.ts';
import { newBlockId } from './answer.ts';

/** Questions about the allowance itself: code answers them word for word. Where it sits by segment stays with Profitability. */
export const ALLOWANCE =
  /^(?![\s\S]*\b(?:chart|graph|plot|define|definition|calculated|lineage|board report|dashboard|briefing|scorecard|net worth ratio|stress test|how likely|odds|simulat\w*|monte|budget|allowance to total|by segment|jump\w*|spik\w*|portfolios?|cecl pools?|where is|users?|access)\b)[\s\S]*?(?:\ballowance\b|\b(?:loan|credit)[- ]loss(?:es)? (?:reserves?|provisions?)\b|\b(?:under|over)[- ]?reserv\w*|\breserves?\b[^.?!]*\b(?:enough|adequate|sufficient)\b|\b(?:enough|adequately|sufficiently)\b[^.?!]*\breserv\w*|\bprovision(?:s|ed)?\b(?! for income tax)|\bcecl\b)/i;

/** Which of the allowance answers a question asks for. */
export function allowanceRequest(text: string): string | null {
  if (!ALLOWANCE.test(text)) return null;
  const t = text.toLowerCase();
  if (/\b(?:by|each|per) (?:loan )?(?:type|category|product|portfolio)s?\b|\bloan types?\b/.test(t)) return 'dq_allowance_types';
  if (/recession|downturn|adverse|severe|top-?up|what if|surprise/.test(t)) return 'dq_allowance_recession';
  if (/\bprovision|roll(?:ed|s)? ?forward/.test(t)) return 'dq_provision';
  if (/enough|adequa|sufficient|under[- ]?reserv|over[- ]?reserv|\bshort\b|\blight\b|estimate|expect/.test(t)) return 'dq_allowance_enough';
  if (/trend|chang|last year|year ago|history|quarters?\b(?![- ]end)|\bwhy\b|moved|over time/.test(t)) return 'dq_allowance_trend';
  return 'dq_allowance';
}

type Quarter = Awaited<ReturnType<DelinquencyService['allowanceQuarters']>>[number];

const m = (n: number) => (Math.abs(n) >= 1e9 ? `$${(n / 1e9).toFixed(2)}B` : Math.abs(n) >= 1e6 ? `$${(n / 1e6).toFixed(1)}M` : Math.abs(n) >= 999.5 ? `$${Math.round(n / 1e3).toLocaleString('en-US')}K` : `$${Math.round(n)}`);
const m2 = (n: number) => (Math.abs(n) >= 1e6 ? `$${(n / 1e6).toFixed(2)}M` : m(n));
const money = (n: number) => (n < 0 ? `−${m2(-n)}` : m2(n));
const p2 = (n: number) => `${n.toFixed(2)}%`;
const pc = (n: number) => `${Math.round(n)}%`;
const quarterName = (end: string) => `Q${Math.ceil(Number(end.slice(5, 7)) / 3)} ${end.slice(0, 4)}`;
const typeName = (c: string) => (c === 'Credit Card' ? 'Credit card' : c);
const inWords = (c: string) => c.toLowerCase().replace('heloc', 'HELOC');
const coverage = (q: Quarter) => (q.delinquent60 ? (q.allowance / q.delinquent60) * 100 : 0);
const toLoans = (q: Quarter) => (q.loans ? (q.allowance / q.loans) * 100 : 0);
const netYtd = (q: Quarter) => q.chargeOffsYtd - q.recoveriesYtd;
const monthsOf = (q: Quarter) => Number(q.quarterEnd.slice(5, 7));
/** Years the allowance would last at this year's rate of net charge-offs. */
const yearsCovered = (q: Quarter) => (netYtd(q) > 0 ? q.allowance / ((netYtd(q) * 12) / monthsOf(q)) : null);
/** One quarter's own figure from year-to-date ones; null when the quarter before it isn't filed. */
const own = (all: Quarter[], i: number, ytd: (q: Quarter) => number) => {
  const q = all[i]!;
  if (monthsOf(q) === 3) return ytd(q);
  const p = all[i - 1];
  return p && p.quarterEnd.slice(0, 4) === q.quarterEnd.slice(0, 4) ? ytd(q) - ytd(p) : null;
};
const NOT_LOADED = 'The allowance comes from the Call Report, which isn’t loaded for this institution.';
const whole = (ctx: ModuleContext) => (ctx.purviewBranches ? ' These are the whole institution’s figures, as filed.' : '');
/** The estimate and the recession figures are for those who see the budget or the stress test. */
const planner = (ctx: ModuleContext) => ctx.modules.includes('budget') || ctx.modules.includes('camels');
const NOT_YOURS = 'DI’s own reserve estimate and the recession figures are only for finance and the executive team. DI can show the allowance’s coverage and how it moved.';
const none = z.object({}).strict();

export function allowanceTools(dq: DelinquencyService, spec: () => ModuleSpec, filed: ModuleSpec['sources']): ModuleTool[] {
  const sources: ModuleSpec['sources'] = [filed[0]!];
  const bookSources: ModuleSpec['sources'] = [filed[0]!, { kind: 'table', label: 'Loans', ref: 'table:cdm_loan' }];
  const table = (src: ModuleSpec['sources']) => ({ agent: 'Delinquency', sources: src });
  const guard = (ctx: ModuleContext) => {
    if (!ctx.modules.includes('delinquency')) throw new CoreError('NO_ACCESS', spec().noAccess);
  };
  const next = (ctx: ModuleContext, skip: string) =>
    ['Why did our allowance coverage change?', ...(planner(ctx) ? ['Is our allowance enough?', 'What would a recession add to our allowance?'] : []), 'What was this quarter’s provision?', 'Allowance coverage by loan type'].filter((s) => s !== skip).slice(0, 3);

  return [
    {
      name: 'dq_allowance',
      description: 'The allowance for credit losses at the latest quarter: coverage of 60+ delinquent loans, allowance to loans and the years of net charge-offs it covers.',
      input: none,
      run: async (_: unknown, ctx) => {
        guard(ctx);
        const all = await dq.allowanceQuarters();
        const q = all.at(-1);
        if (!q) return { text: NOT_LOADED };
        const years = yearsCovered(q);
        return {
          text: `At ${quarterName(q.quarterEnd)} the allowance is **${m2(q.allowance)}**, **${pc(coverage(q))}** of the ${m2(q.delinquent60)} in loans 60+ days past due, and **${p2(toLoans(q))}** of all loans.${years === null ? '' : ` At this year’s rate of net charge-offs it covers about **${years.toFixed(1)} years** of losses.`} Delinquent-loan coverage is a rough gauge: CECL reserves for lifetime losses on all loans, not only the late ones. DI holds no plan or peer figure for coverage.${whole(ctx)}`,
          sources,
          suggestions: ['Why did our allowance coverage change?', ...(planner(ctx) ? ['Is our allowance enough?'] : []), 'Allowance coverage by loan type'],
        };
      },
    },
    {
      name: 'dq_allowance_trend',
      description: 'Allowance coverage of 60+ delinquency by quarter, and how much of the change came from the allowance and how much from delinquency.',
      input: none,
      run: async (_: unknown, ctx) => {
        guard(ctx);
        const all = await dq.allowanceQuarters();
        const q = all.at(-1);
        if (!q) return { text: NOT_LOADED };
        if (all.length < 2) return { text: `Only ${quarterName(q.quarterEnd)} is filed, so there is nothing to compare it with: coverage is **${pc(coverage(q))}**.` };
        const from = all.find((x) => x.quarterEnd === `${Number(q.quarterEnd.slice(0, 4)) - 1}${q.quarterEnd.slice(4)}`) ?? all[0]!;
        // First the allowance's own growth against the earlier delinquency, then what the change in delinquency did to it.
        const fromAllowance = ((q.allowance - from.allowance) / from.delinquent60) * 100;
        const fromDelinquency = coverage(q) - coverage(from) - fromAllowance;
        const pts = (n: number) => `${Math.abs(n).toFixed(1)} points`;
        const part = (n: number) => `${n >= 0 ? 'added' : 'took off'} ${pts(n)}`;
        const bigger = Math.abs(fromDelinquency) > Math.abs(fromAllowance) ? 'delinquency' : 'the allowance';
        const low = all.reduce((x, y) => (coverage(y) < coverage(x) ? y : x));
        const high = all.reduce((x, y) => (coverage(y) > coverage(x) ? y : x));
        const chart: ChartBlock = {
          id: newBlockId('cht'),
          type: 'chart',
          version: '2.0.0',
          title: 'Allowance coverage of 60+ delinquency by quarter',
          subtitle: 'Allowance divided by loans 60+ days past due, at each quarter end',
          provenance: { agent: spec().agent, runId: ctx.runId, operations: ['dq.allowance_quarters'], sources },
          freshness: { kind: 'nightly_build', asOf: `${q.quarterEnd}T00:00:00Z` },
          a11y: { summary: `Line chart of allowance coverage: ${all.map((x) => `${quarterName(x.quarterEnd)} ${pc(coverage(x))}`).join(', ')}.` },
          data: {
            chartType: 'line',
            dataset: { dimensions: [{ name: 'x', displayName: 'Quarter', type: 'ordinal' }, { name: 'y', displayName: 'Coverage' }], source: all.map((x) => [quarterName(x.quarterEnd), Math.round(coverage(x))]) },
            series: [{ name: 'Coverage', encode: { x: 'x', y: 'y' } }],
            axes: { y: [{ unit: 'percent', fromZero: true }] },
            legend: false,
          },
        };
        return {
          text: `Coverage of 60+ delinquency is **${pc(coverage(q))}** at ${quarterName(q.quarterEnd)}, against **${pc(coverage(from))}** at ${quarterName(from.quarterEnd)}. The allowance went from ${m2(from.allowance)} to ${m2(q.allowance)}, which ${part(fromAllowance)}; 60+ delinquency went from ${m2(from.delinquent60)} to ${m2(q.delinquent60)}, which ${part(fromDelinquency)}. Most of the change came from **${bigger}**. Over ${all.length} quarters coverage ranged between ${pc(coverage(low))} (${quarterName(low.quarterEnd)}) and ${pc(coverage(high))} (${quarterName(high.quarterEnd)}).${whole(ctx)}`,
          blocks: [
            chart,
            moduleTable(table(sources), 'Allowance and delinquency by quarter', ctx.runId, 'dq.allowance_trend', [{ field: 'quarter', headerName: 'Quarter', type: 'text' }, { field: 'allowance', headerName: 'Allowance', type: 'text' }, { field: 'dq', headerName: '60+ past due', type: 'text' }, { field: 'coverage', headerName: 'Coverage', type: 'text' }, { field: 'provision', headerName: 'Provision in quarter', type: 'text' }, { field: 'net', headerName: 'Net charged off in quarter', type: 'text' }], all.map((x, i) => {
              const provision = own(all, i, (y) => y.loanExpenseYtd);
              const net = own(all, i, netYtd);
              return { quarter: quarterName(x.quarterEnd), allowance: m2(x.allowance), dq: m2(x.delinquent60), coverage: pc(coverage(x)), provision: provision === null ? '—' : money(provision), net: net === null ? '—' : money(net) };
            }).reverse()),
          ],
          sources,
          suggestions: next(ctx, 'Why did our allowance coverage change?'),
        };
      },
    },
    {
      name: 'dq_allowance_enough',
      description: 'Whether the allowance is enough: the booked figure beside DI’s own lifetime-loss estimate from the loan book, by loan type. A challenge figure, not the credit union’s CECL model.',
      input: none,
      run: async (_: unknown, ctx) => {
        guard(ctx);
        if (!planner(ctx)) return { text: NOT_YOURS, sources: [], suggestions: ['What is our allowance coverage?', 'Why did our allowance coverage change?'] };
        const q = (await dq.allowanceQuarters()).at(-1);
        if (!q) return { text: NOT_LOADED };
        const e = await dq.allowanceEstimate();
        const share = (q.allowance / e.total) * 100;
        const gap = q.allowance - e.total;
        const read = share < CECL_SHORT ? 'DI would call that **short**: worth taking to whoever owns the CECL model now.'
          : share < CECL_LIGHT ? 'DI would call that **light**: worth a challenge on the model’s assumptions.'
            : share > CECL_HEAVY ? 'DI would call that **heavy**: the model is well above this estimate, which its owner should be able to explain.'
              : 'On this estimate the reserve **does not look short**.';
        const rows = e.pools.map((p) => ({ category: typeName(p.category), balance: m(p.balance), estimate: m2(p.estimate) }));
        return {
          text: `The booked allowance of **${m2(q.allowance)}** is **${pc(share)}** of DI’s estimate of lifetime losses on today’s loan book, **${m2(e.total)}**: ${m2(Math.abs(gap))} ${gap >= 0 ? 'above' : 'below'} it. ${read} The estimate uses DI’s generic long-run loss rates, adjusted for credit score, past-due status and a ${e.weights.baseline}/${e.weights.adverse}/${e.weights.severe} mix of baseline, adverse and severe forecasts. It is a second opinion, not your CECL model, and it can’t say what an auditor will accept. The booked allowance is one figure, not set by loan type, so the comparison is of totals.${whole(ctx)}`,
          blocks: [
            moduleTable(table(bookSources), 'DI’s estimate by loan type', ctx.runId, 'dq.allowance_enough', [{ field: 'category', headerName: 'Loan type', type: 'text' }, { field: 'balance', headerName: 'Loans today', type: 'text' }, { field: 'estimate', headerName: 'DI’s estimate', type: 'text' }], [...rows, { category: 'All loans', balance: m(e.balance), estimate: m2(e.total) }]),
          ],
          sources: bookSources,
          suggestions: next(ctx, 'Is our allowance enough?'),
        };
      },
    },
    {
      name: 'dq_allowance_recession',
      description: 'What an adverse or severe recession forecast would add to DI’s reserve estimate, and what an extra reserve of that size would do to earnings and net worth.',
      input: none,
      run: async (_: unknown, ctx) => {
        guard(ctx);
        if (!planner(ctx)) return { text: NOT_YOURS, sources: [], suggestions: ['What is our allowance coverage?', 'Why did our allowance coverage change?'] };
        const q = (await dq.allowanceQuarters()).at(-1);
        if (!q) return { text: NOT_LOADED };
        const [now, adverse, severe] = await Promise.all([dq.allowanceEstimate(), dq.allowanceEstimate({ baseline: 0, adverse: 100, severe: 0 }), dq.allowanceEstimate({ baseline: 0, adverse: 0, severe: 100 })]);
        const ratio = (extra: number) => ((q.netWorth - extra) / (q.assets - extra)) * 100;
        const cases = [{ name: 'Adverse recession', e: adverse }, { name: 'Severe recession', e: severe }].map((c) => {
          const extra = Math.max(0, c.e.total - now.total);
          return { ...c, extra, income: q.netIncomeYtd - extra, ratio: ratio(extra) };
        });
        const [a, s] = [cases[0]!, cases[1]!];
        const say = (c: (typeof cases)[number]) => `adds **${m2(c.extra)}**, taking year-to-date net income from ${m2(q.netIncomeYtd)} to **${money(c.income)}** and the net worth ratio from ${p2(ratio(0))} to **${p2(c.ratio)}**`;
        return {
          text: `If the forecast turned to recession, DI’s estimate would rise. Booking that rise on top of today’s allowance, an adverse forecast ${say(a)}. A severe one ${say(s)}.${s.ratio >= 7 ? ' Even the severe case leaves the net worth ratio above the 7% needed to be well capitalized.' : ' The severe case takes the net worth ratio below the 7% needed to be well capitalized.'} This is DI’s estimate with a changed forecast, not your CECL model, and it holds loans and everything else as they are.${whole(ctx)}`,
          blocks: [
            moduleTable(table(bookSources), `What a recession forecast would do, from ${quarterName(q.quarterEnd)}`, ctx.runId, 'dq.allowance_recession', [{ field: 'forecast', headerName: 'Forecast', type: 'text' }, { field: 'estimate', headerName: 'DI’s estimate', type: 'text' }, { field: 'extra', headerName: 'Rise from today', type: 'text' }, { field: 'income', headerName: 'Net income YTD after it', type: 'text' }, { field: 'ratio', headerName: 'Net worth ratio after it', type: 'text' }, { field: 'short', headerName: 'Estimate less booked', type: 'text' }], [
              { forecast: 'Today’s mix', estimate: m2(now.total), extra: '—', income: m2(q.netIncomeYtd), ratio: p2(ratio(0)), short: money(now.total - q.allowance) },
              ...cases.map((c) => ({ forecast: c.name, estimate: m2(c.e.total), extra: m2(c.extra), income: money(c.income), ratio: p2(c.ratio), short: money(c.e.total - q.allowance) })),
            ]),
          ],
          sources: bookSources,
          suggestions: next(ctx, 'What would a recession add to our allowance?'),
        };
      },
    },
    {
      name: 'dq_provision',
      description: 'The latest quarter’s own provision for credit losses and how the allowance rolled forward: where it started, the provision, charge-offs, recoveries and where it ended, for the quarter and the year to date.',
      input: none,
      run: async (_: unknown, ctx) => {
        guard(ctx);
        const all = await dq.allowanceQuarters();
        const q = all.at(-1);
        const i = all.length - 1;
        if (!q) return { text: NOT_LOADED };
        const prior = all[i - 1];
        const yearEnd = all.find((x) => x.quarterEnd === `${Number(q.quarterEnd.slice(0, 4)) - 1}-12-31`);
        const provision = own(all, i, (y) => y.loanExpenseYtd);
        const total = own(all, i, (y) => y.totalExpenseYtd);
        const off = own(all, i, (y) => y.chargeOffsYtd);
        const back = own(all, i, (y) => y.recoveriesYtd);
        if (!prior || provision === null || off === null || back === null || total === null) return { text: `The loan provision is **${m2(q.loanExpenseYtd)}** year to date at ${quarterName(q.quarterEnd)}. DI doesn’t have the quarter before it, so it can’t split out this quarter’s own.` };
        const other = (start: number, exp: number, c: number, r: number) => q.allowance - (start + exp - c + r);
        const quarterOther = other(prior.allowance, provision, off, back);
        const yearOther = yearEnd ? other(yearEnd.allowance, q.loanExpenseYtd, q.chargeOffsYtd, q.recoveriesYtd) : 0;
        const shown = Math.abs(quarterOther) >= 1000 || Math.abs(yearOther) >= 1000;
        const line = (step: string, a: number, b: number | null) => ({ step, quarter: money(a), ...(yearEnd ? { year: money(b ?? 0) } : {}) });
        const net = off - back;
        const before = [i - 1, i - 2].flatMap((k) => {
          const x = k >= 0 ? own(all, k, (y) => y.loanExpenseYtd) : null;
          return x === null ? [] : [`${m2(x)} in ${quarterName(all[k]!.quarterEnd)}`];
        });
        const compared = before.length ? ` That compares with ${before.join(' and ')}.` : '';
        return {
          text: `The loan provision for ${quarterName(q.quarterEnd)} alone is **${m2(provision)}** (${m2(q.loanExpenseYtd)} year to date), against **${m2(net)}** of net charge-offs, so the allowance ${provision >= net ? 'grew' : 'shrank'} by ${m2(Math.abs(q.allowance - prior.allowance))} to **${m2(q.allowance)}**.${compared}${Math.abs(total - provision) >= 50_000 ? ` Including ${money(total - provision)} for unfunded commitments, the quarter’s total credit loss expense is ${m2(total)}.` : ''}${whole(ctx)}`,
          blocks: [
            moduleTable(table(sources), `How the allowance rolled forward to ${quarterName(q.quarterEnd)}`, ctx.runId, 'dq.provision', [{ field: 'step', headerName: 'Step', type: 'text' }, { field: 'quarter', headerName: 'This quarter', type: 'text' }, ...(yearEnd ? [{ field: 'year', headerName: 'Year to date', type: 'text' as const }] : [])], [
              line('Allowance at the start', prior.allowance, yearEnd?.allowance ?? null),
              line('Plus loan provision', provision, q.loanExpenseYtd),
              line('Less charge-offs', -off, -q.chargeOffsYtd),
              line('Plus recoveries', back, q.recoveriesYtd),
              ...(shown ? [line('Other changes in the filing', quarterOther, yearOther)] : []),
              line('Allowance at the end', q.allowance, q.allowance),
            ]),
          ],
          sources,
          suggestions: next(ctx, 'What was this quarter’s provision?'),
        };
      },
    },
    {
      name: 'dq_allowance_types',
      description: 'The allowance and its coverage by loan type: DI’s split of the filed total. Someone who sees one branch gets that branch’s share.',
      input: none,
      run: async (_: unknown, ctx) => {
        guard(ctx);
        const split = await dq.allowanceByType({ purviewBranches: ctx.purviewBranches });
        if (split.filed === null || !split.byCategory.length) return { text: NOT_LOADED };
        const branch = ctx.purviewBranches?.length === 1 ? ctx.purviewBranches[0]! : null;
        const of = branch ? ` at ${branch}` : ctx.purviewBranches ? ' in your branches' : '';
        const cover = (allowance: number, balance: number, dq60Pct: number) => (dq60Pct > 0 ? (allowance / ((dq60Pct / 100) * balance)) * 100 : null);
        const list = split.byCategory.map((c) => ({ ...c, cover: cover(c.allowance, c.balance, c.dq60Pct) }));
        const ranked = list.filter((c) => c.cover !== null).sort((x, y) => x.cover! - y.cover!);
        const thin = ranked[0];
        const heaviest = [...list].sort((x, y) => y.coveragePct - x.coveragePct)[0]!;
        const dq60 = list.reduce((s, c) => s + (c.dq60Pct / 100) * c.balance, 0);
        const all = cover(split.allowance, split.balance, split.balance ? (dq60 / split.balance) * 100 : 0);
        return {
          text: `The 5300 files one allowance, so this split by loan type${of} is **DI’s own**, from each loan’s type, credit score and past-due status.${thin ? ` Coverage of 60+ delinquency is thinnest on **${inWords(thin.category)}** loans, **${pc(thin.cover!)}**${all === null ? '' : `, against ${pc(all)} for all loans${of}`}${/mortgage|heloc/i.test(thin.category) ? ', as is usual for loans secured by a home' : ''}.` : ''} **${typeName(heaviest.category)}** carries the most reserve for its size, ${p2(heaviest.coveragePct)} of balance. Delinquency here is the loan file as it stands today, so coverage differs from the quarter-end figure as filed.`,
          blocks: [
            moduleTable(table(ctx.purviewBranches ? bookSources.slice(1) : bookSources), `Allowance by loan type${of}, DI’s split`, ctx.runId, 'dq.allowance_types', [{ field: 'category', headerName: 'Loan type', type: 'text' }, { field: 'balance', headerName: 'Loans today', type: 'text' }, { field: 'allowance', headerName: 'Allowance', type: 'text' }, { field: 'loans', headerName: 'Of loans', type: 'text' }, { field: 'dq', headerName: '60+ past due', type: 'text' }, { field: 'coverage', headerName: 'Coverage of 60+', type: 'text' }], [
              ...list.map((c) => ({ category: typeName(c.category), balance: m(c.balance), allowance: m2(c.allowance), loans: p2(c.coveragePct), dq: m((c.dq60Pct / 100) * c.balance), coverage: c.cover === null ? 'None past due' : pc(c.cover) })),
              { category: 'All loans', balance: m(split.balance), allowance: m2(split.allowance), loans: p2(split.coveragePct), dq: m(dq60), coverage: all === null ? 'None past due' : pc(all) },
            ]),
          ],
          sources: branch || ctx.purviewBranches ? bookSources.slice(1) : bookSources,
          suggestions: next(ctx, 'Allowance coverage by loan type'),
        };
      },
    },
  ];
}
