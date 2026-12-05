// Net Worth: the credit union's capital ratio from insight to action. It says what moved the ratio
// (earnings against asset growth), opens either side, looks a year ahead, compares it with the board's
// plan and peers, and sizes standard moves. A move is only ever handed to people: an ALCO item, a
// board note or a task, each on an approval card. DI sizes; the board or ALCO decides.
import { z } from 'zod';
import type { Block, ListBlock } from '@dinext/block-schemas';
import { assetRoom, capitalOptions, CoreError, holdingGrowthPct, lossesToCross, NET_WORTH_FLOORS, OPTION_SIZES, periodBridge, projectNetWorth, ratioBridge, recentPace, shortDay, STRESS, stressPace, type CapitalOption, type CapitalQuarter, type NetWorthDrillService, type NetWorthService, type Projected, type RateCut, type RateShock, type Stress, type TaskService } from '@dinext/di-core';
import { newBlockId } from './answer.ts';
import { askLink, moduleTable, withRowActions, withTableActions, type ModuleContext, type ModuleSpec, type ModuleView } from './moduleAgent.ts';
import { AGENDA, BRIEF, DONE, EARNED, ENOUGH, FLOOR, growthAsked, GREW, GROWTH_TARGET, limitIn, moveIn, NET_WORTH_EXACT, NET_WORTH_REQUEST, NOTE, OPTIONS, OUTLOOK, REPRICE, REVIEW, SEND, sizesIn, stressIn, TARGET, TREND, whyIn, type Limit } from './netWorthAsks.ts';
import { bp, capital1, FROM, gap, money, p2, signed, type NwKit, type Scorecard } from './netWorthKit.ts';
import { moveFrom, whatIfTools, type WhatIfDeps } from './netWorthWhatIf.ts';
import { whyTools } from './netWorthWhy.ts';

export { NET_WORTH_REQUEST };

export const NET_WORTH_AGENT = 'Net Worth';
const NO_ACCESS = 'Net worth planning is for leadership and finance.';
const ALCO = { userId: 'team:alco', name: 'ALCO' };
/** A margin over the plan thinner than this is worth a place on Home, in percentage points. */
const THIN_PLAN_MARGIN = 0.25;

/** The rate moves DI's rate model runs month by month, which a stress can draw on. */
const RATE_MOVES = [-200, -100, 100, 200, 300];

const times = (n: number) => `${n >= 0 ? 'grew' : 'shrank'} ${Math.abs(n).toFixed(1)}%`;

const worth = (o: CapitalOption) => `${money(o.dollars)} ${o.unit}`;
/** The peer group and quarter a median stands for, from where it was loaded. */
const peerGroup = (source: string) => source.replace(/^Peer median:\s*/i, '').replace(/ \(illustrative\)$/i, ', illustrative');
/** Whether a peer figure was computed from NCUA’s files; if not, it is a made-up demo figure. */
const fromNcua = (peers: { source?: string }[]) => /NCUA/.test(peers.at(-1)?.source ?? '');
/** Made-up peers are said so in the answer; real ones are explained under the chart, beside the figures. */
const peerNote = (peers: { source: string }[]) => (!peers.length || fromNcua(peers) ? '' : 'The peer series is illustrative.');
const askOption = (o: CapitalOption) => `Put “${o.name}” on the ALCO agenda`;
/** What a what-if said would grow, in the question's own word. */
const growingIn = (text: string) => /\b(share|deposit|asset)s?\b[^.?!]{0,30}?\b(?:grow|rise|increase|fall|drop|shrink)/i.exec(text)?.[1]?.toLowerCase();

const dearer = (pct: number) => (pct === 100 ? 'loan losses double' : pct === 200 ? 'loan losses triple' : `loan losses run ${pct}% higher`);
/** A stress in words: "loan losses double and rates rise 200 bp". */
const stressWords = (s: Stress) => [s.lossesUpPct ? dearer(s.lossesUpPct) : '', s.ratesBp ? `rates ${s.ratesBp > 0 ? 'rise' : 'fall'} ${Math.abs(s.ratesBp)} bp` : ''].filter(Boolean).join(' and ') || 'nothing changes';
const times10 = (pct: number) => `${(1 + pct / 100).toFixed(1)} times`;
/** How much dearer losses would have to be to take the ratio under plan, naming the rate move held. */
const breaking = (b: { breaks: number | null; stress: Stress }) => (b.breaks === null ? '' : ` ${b.stress.ratesBp ? `With rates ${b.stress.ratesBp > 0 ? 'up' : 'down'} ${Math.abs(b.stress.ratesBp)} bp, it` : 'It'} takes losses of ${times10(b.breaks)} the last year’s to go under plan within eight quarters.`);
/** What a stressed path does, in words, and why: the ratio rises only while net worth outgrows assets. */
const course = (now: number, hard: Projected[], base: Projected[]) => {
  const [year, end] = [hard[3]!.ratio, hard[7]!.ratio];
  if (year < now && end < now) return { words: 'it falls', why: 'After the stress, earnings no longer keep up with asset growth.' };
  if (year >= now && end >= now) return { words: end < base[7]!.ratio ? 'it still rises, more slowly' : 'it still rises', why: 'Earnings, even after the stress, still grow net worth faster than assets.' };
  return { words: 'it changes direction', why: '' };
};
/** The quarters the ratio fell in, and what took it down then: mostly asset growth, or mostly earnings. */
const dips = (q: CapitalQuarter[]) => {
  const fell = q.slice(1).flatMap((x, i) => (x.ratio < q[i]!.ratio ? [{ label: x.label, ...ratioBridge(q[i]!, x) }] : []));
  if (!fell.length) return { labels: [] as string[], words: 'It rose or held in every one.' };
  const assets = fell.reduce((s, f) => s + f.fromAssets, 0);
  const worth = fell.reduce((s, f) => s + f.fromNetWorth, 0);
  return { labels: fell.map((f) => f.label), words: `It dipped in ${fell.map((f) => f.label).join(' and ')}: asset growth took ${Math.abs(assets)} bp while net worth added ${worth} bp.` };
};
/** What history is made up, said wherever it is shown. */
const illustrative = (q: CapitalQuarter[]) => {
  const first = q.find((x) => x.filed !== false);
  return q.some((x) => x.filed === false) && first ? `Quarters before ${first.label} are DI’s illustrative history, not filed 5300s.` : '';
};
const quarters = (n: number) => `${n} ${n === 1 ? 'quarter' : 'quarters'}`;

/** The return on assets at which the ratio ends a year where it started, at the given asset growth. */
export function neededRoa(from: Parameters<typeof projectNetWorth>[0], growthPct: number) {
  const now = from.netWorth / from.assets;
  let low = -20;
  let high = 40;
  for (let i = 0; i < 60; i += 1) {
    const mid = (low + high) / 2;
    const end = projectNetWorth(from, { roaPct: mid, growthPct }).at(-1)!;
    if (end.netWorth / end.assets > now) high = mid;
    else low = mid;
  }
  return Math.round(high * 100) / 100;
}

/** The pace a question asks about, over the recent one. */
export function scenarioIn(text: string, pace: { roaPct: number; growthPct: number }) {
  const grow = /\b(?:shares?|deposits?|assets?)\b[^.?!]{0,30}?\b(grow|rise|increase|fall|drop|shrink)\w*\s*(?:by\s*)?(\d+(?:\.\d+)?)\s*%/i.exec(text);
  const roa = /\b(?:roa|return on assets)\b[^.?!]{0,30}?(\d+(?:\.\d+)?)\s*%/i.exec(text);
  const earn = /\b(?:earnings|net income)\b[^.?!]{0,20}?\b(fall|drop|rise|grow|increase)\w*\s*(?:by\s*)?(\d+(?:\.\d+)?)\s*%/i.exec(text);
  if (!grow && !roa && !earn) return null;
  const growthPct = grow ? Number(grow[2]) * (/fall|drop|shrink/i.test(grow[1]!) ? -1 : 1) : pace.growthPct;
  const roaPct = roa ? Number(roa[1]) : earn ? pace.roaPct * (1 + (Number(earn[2]) / 100) * (/fall|drop/i.test(earn[1]!) ? -1 : 1)) : pace.roaPct;
  return { roaPct: Math.round(roaPct * 100) / 100, growthPct };
}

const standing = (ratio: number, plan: number | undefined, peer: number | undefined, group?: string) =>
  [plan !== undefined ? `${Math.round(Math.abs(ratio - plan) * 100)} bp ${ratio >= plan ? 'above' : 'below'} the board’s ${p2(plan)} plan` : '', peer !== undefined ? `${Math.round(Math.abs(ratio - peer) * 100)} bp ${ratio >= peer ? 'above' : 'below'} the ${p2(peer)} peer median${group ? ` (${group})` : ''}` : ''].filter(Boolean).join(' and ');

/**
 * The ratio under "Worth a look" on Home, only when there's a reason: below the board's plan, heading
 * below it within a year, down on the last quarter, or only a little above plan.
 */
export async function netWorthWatch(capital: NetWorthService): Promise<ListBlock['data']['items'][number] | null> {
  const q = await capital.quarters();
  const [now, before] = [q.at(-1), q.at(-2)];
  if (!now || !before) return null;
  const bench = await capital.benchmarks();
  const pace = recentPace(q);
  const plan = bench.plan?.value;
  const ahead = pace ? projectNetWorth(now, pace) : [];
  const crosses = plan !== undefined && now.ratio >= plan ? ahead.find((x) => x.ratio < plan) : undefined;
  const below = plan !== undefined && now.ratio < plan;
  const fell = now.ratio < before.ratio;
  const thin = plan !== undefined && now.ratio - plan < THIN_PLAN_MARGIN;
  if (!below && !crosses && !fell && !thin) return null;
  const why = [fell ? `Down ${Math.round((before.ratio - now.ratio) * 100)} bp in ${now.label}.` : '', crosses ? `On course to cross the plan in ${crosses.label}.` : ahead.length ? `At the last year’s pace it reaches ${p2(ahead.at(-1)!.ratio)} by ${ahead.at(-1)!.label}.` : ''].filter(Boolean).join(' ');
  return {
    id: 'nw_watch',
    icon: 'alert',
    title: `Net worth ratio ${p2(now.ratio)}`,
    subtitle: `${standing(now.ratio, plan, bench.peer?.value)}.`.replace(/^./, (c) => c.toUpperCase()).slice(0, 240),
    why: `${why} It is listed when it is below the board’s plan, heading below it, falling, or less than ${THIN_PLAN_MARGIN * 100} bp above it.`.trim(),
    link: askLink('What moved our net worth ratio?'),
    badge: { label: below ? 'Below plan' : crosses ? 'Heading below plan' : fell ? 'Falling' : 'Thin margin', tone: below ? 'danger' : 'warning' },
    actions: [{ label: 'What moved it?', link: askLink('What moved our net worth ratio?') }, { label: 'See options', link: askLink('How can we improve our net worth ratio?') }],
  };
}

export interface NetWorthDeps {
  capital: NetWorthService;
  tasks: TaskService;
  /** The deposit rate cut the beta analysis puts first, or null. */
  rateCut: () => Promise<RateCut | null>;
  /** What a rate move does to net interest income over two years, from the rate model; null when it has no such case. */
  rateShock?: (bp: number) => Promise<RateShock | null>;
  /** The work day. */
  today: () => string;
  /** The account, loan and ledger detail behind the ratio; without it the follow-ups say so. */
  drill?: NetWorthDrillService;
  scorecard?: Scorecard;
  depositMoves?: WhatIfDeps['depositMoves'];
  budgetLines?: WhatIfDeps['budgetLines'];
}

export function netWorthModule(deps: NetWorthDeps): ModuleSpec {
  const sources: ModuleSpec['sources'] = [
    { kind: 'table', label: '5300 Call Report', ref: 'table:cr_value' },
    { kind: 'table', label: '2026 plan and peers', ref: 'table:fin_benchmark' },
  ];
  const guard = (ctx: ModuleContext) => {
    if (!ctx.modules.includes('networth')) throw new CoreError('NO_ACCESS', NO_ACCESS);
  };
  const load = async () => {
    const q = await deps.capital.quarters();
    if (q.length < 2) throw new CoreError('NOT_FOUND', 'DI needs at least two quarters of the 5300 to say what moved the ratio.');
    const [bench, pace] = [await deps.capital.benchmarks(), recentPace(q)];
    return { q, now: q.at(-1)!, before: q.at(-2)!, bench, pace };
  };
  /** The quarter asked about, or the latest that has one before it. */
  const pick = (q: CapitalQuarter[], asked?: string) => {
    const i = asked ? q.findIndex((x) => x.label.toLowerCase() === asked.toLowerCase()) : q.length - 1;
    if (i < 1) throw new CoreError('NOT_FOUND', asked ? `DI has no quarter before ${asked} to compare it with.` : 'There’s no earlier quarter to compare with.');
    return { now: q[i]!, before: q[i - 1]! };
  };
  const task = (p: { owner: { userId: string; name: string }; title: string; notes: string; due: string }, change: { summary: string; label: string; after: string; text: string; done: string; risk: 'low' | 'medium' }) => ({ summary: change.summary, changes: [{ label: change.label, before: 'None', after: change.after }], text: change.text, done: change.done, risk: change.risk, apply: p });
  const applyTask = async (p: { owner: { userId: string; name: string }; title: string; notes: string; due: string }, meta: { approvalId: string }, ctx: ModuleContext) => deps.tasks.create({ ...p, notes: p.notes.slice(0, 500) }, { approvalId: meta.approvalId, actor: ctx.user.name, on: deps.today() });
  const inDays = (n: number) => new Date(Date.parse(`${deps.today()}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
  const options = async (q: CapitalQuarter[]) => capitalOptions(q, await deps.rateCut().catch(() => null));
  /** A table under an answer: the answer already shows where the figures come from. */
  const tableOf = (title: string, runId: string, operation: string, columns: Parameters<typeof moduleTable>[4], found: Parameters<typeof moduleTable>[5]): Block => {
    const block = moduleTable(spec, title, runId, operation, columns, found);
    return { ...block, provenance: { ...block.provenance, sources: [] } };
  };

  /** The recent pace with a stress on it, eight quarters out, and what the stress is made of. */
  const stressed = async (q: CapitalQuarter[], asked: Stress, plan: number | undefined) => {
    const pace = recentPace(q)!;
    const modelled = asked.ratesBp && RATE_MOVES.includes(asked.ratesBp) && deps.rateShock ? await deps.rateShock(asked.ratesBp).catch(() => null) : null;
    // A move the rate model can't run is left out, and said to be.
    const stress: Stress = { lossesUpPct: asked.lossesUpPct, ratesBp: modelled ? asked.ratesBp : 0 };
    const at = stressPace(q, pace, stress, modelled);
    const path = projectNetWorth(q.at(-1)!, at, 8);
    const now = q.at(-1)!;
    const breaks = plan !== undefined && now.ratio >= plan ? lossesToCross(q, pace, stress, modelled, plan) : null;
    const dollars = [
      stress.lossesUpPct ? `${money(at.losses)} a year more in credit loss expense` : '',
      stress.ratesBp ? `net interest income ${signed(at.margin[0])} in the first year and ${signed(at.margin[1])} in the second (DI’s rate model)` : '',
    ].filter(Boolean).join(', and ');
    const left = asked.ratesBp && !modelled ? ` Rates are left out: DI’s rate model runs ${RATE_MOVES.map((b) => `${b > 0 ? '+' : '−'}${Math.abs(b)}`).join(', ')} bp, not ${asked.ratesBp > 0 ? '+' : '−'}${Math.abs(asked.ratesBp)}.` : '';
    return { stress, path, words: stressWords(stress), dollars, breaks, left };
  };

  /** Whether a path goes under the plan, and when. */
  const against = (path: Projected[], now: number, plan: number | undefined) => {
    if (plan === undefined) return '';
    const under = path.find((x) => x.ratio < plan);
    if (now < plan) return `It is under the ${p2(plan)} plan today.`;
    return under ? `It goes under the ${p2(plan)} plan in **${under.label}**.` : `It stays above the ${p2(plan)} plan.`;
  };

  /** The filed ratio, and where each path takes it from the latest quarter. */
  const chart = (runId: string, q: CapitalQuarter[], paths: { name: string; path: Projected[] }[], plan: number | undefined, peer?: { value: number; source: string } | null, peers: { label: string; ratio: number; source?: string }[] = []): Block => {
    const asOf = peer?.source.match(/Q[1-4] \d{4}/)?.[0];
    const lines = [...(plan !== undefined ? [{ value: plan, label: `Plan ${p2(plan)}`, tone: 'neutral' as const }] : []), ...(peer && !peers.length ? [{ value: peer.value, label: `Peer median ${p2(peer.value)}${asOf ? ` (${asOf})` : ''}`, tone: 'neutral' as const }] : [])];
    const now = q.at(-1)!;
    const keys = paths.map((_, i) => `p${i}`);
    const peerAt = (label: string) => peers.find((x) => x.label === label)?.ratio ?? null;
    const filed = q.map((x, i) => [x.label, x.ratio, ...paths.map(() => (i === q.length - 1 && paths.length ? now.ratio : null)), ...(peers.length ? [peerAt(x.label)] : [])]);
    const ahead = (paths[0]?.path ?? []).map((x, n) => [x.label, null, ...paths.map((p) => p.path[n]!.ratio), ...(peers.length ? [null] : [])]);
    const to = paths.map((p) => `${p.name.toLowerCase()} ${p2(p.path.at(-1)!.ratio)} by ${p.path.at(-1)!.label}`).join(', ');
    return {
      id: newBlockId('cht'),
      type: 'chart',
      version: '2.0.0',
      title: paths.length ? 'Net worth ratio: to date, and ahead' : 'Net worth ratio, quarter by quarter',
      ...(fromNcua(peers) ? { subtitle: `Peer median computed by DI from NCUA 5300 data. Our figures are demo data. ${illustrative(q)}`.trim().slice(0, 240) } : {}),
      provenance: { agent: NET_WORTH_AGENT, runId, operations: ['networth.chart'], sources: [] },
      freshness: { kind: 'workflow_event' },
      a11y: { summary: `Line chart of the net worth ratio: ${p2(q[0]!.ratio)} in ${q[0]!.label} to ${p2(now.ratio)} in ${now.label}${to ? `; ahead, ${to}` : ''}.` },
      data: {
        chartType: 'line',
        dataset: { dimensions: [{ name: 'x', displayName: 'Quarter', type: 'ordinal' }, { name: 'filed', displayName: 'Our ratio' }, ...paths.map((p, i) => ({ name: keys[i]!, displayName: p.name })), ...(peers.length ? [{ name: 'peers', displayName: 'Peer median' }] : [])], source: [...filed, ...ahead] },
        // Estimates are dashed, so they can't be taken for what was filed.
        series: [{ name: 'Our ratio', encode: { x: 'x', y: 'filed' } }, ...paths.map((p, i) => ({ name: p.name, encode: { x: 'x', y: keys[i]! }, comparison: true })), ...(peers.length ? [{ name: 'Peer median', encode: { x: 'x', y: 'peers' } }] : [])],
        // No axis title: the card's own title says it, and on a phone it ran into the legend.
        axes: { y: [{ unit: 'percent' }] },
        legend: paths.length > 0 || peers.length > 0,
        ...(lines.length ? { markLines: lines } : {}),
      },
    };
  };

  /** The year's quarters unless more are asked for: a column's total then agrees with the sentence above it. */
  const bridgeTable = (q: CapitalQuarter[], runId: string, quartersShown = 4) => {
    q = q.slice(-(quartersShown + 1));
    const table = tableOf('What moved the ratio, quarter by quarter', runId, 'networth.bridge', [{ field: 'quarter', headerName: 'Quarter', type: 'text' }, { field: 'ratio', headerName: 'Ratio', type: 'percent' }, { field: 'change', headerName: 'Change', type: 'text' }, { field: 'earned', headerName: 'From net worth growth', type: 'text' }, { field: 'assets', headerName: 'From asset growth', type: 'text' }], q.slice(1).map((x, i) => {
      const b = ratioBridge(q[i]!, x);
      return { quarter: x.label, ratio: x.ratio, change: bp(b.change), earned: bp(b.fromNetWorth), assets: bp(b.fromAssets) };
    }));
    return withRowActions(table, q.slice(1).map((x) => ({ actions: [{ label: 'What earned it?', link: askLink(`What earned our net worth in ${x.label}?`) }, { label: 'What grew?', link: askLink(`What grew our total assets in ${x.label}?`) }] })));
  };

  /** A quarter's income and expense lines against the quarter before, or null without the figures. */
  const earnings = (now: CapitalQuarter, before: CapitalQuarter, runId: string) => {
    if (!now.flows || !before.flows) return null;
    const f = now.flows;
    const g = before.flows;
    // A cost's rise lowers net income.
    const lines = [
      { name: 'Interest income', now: f.interestIncome, was: g.interestIncome, sign: 1, act: null },
      { name: 'Dividends and interest paid', now: f.interestCost, was: g.interestCost, sign: -1, act: { label: 'Which rates to change?', ask: 'Which deposit rates should we change?' } },
      { name: 'Credit loss expense', now: f.creditLoss, was: g.creditLoss, sign: -1, act: { label: 'Late loans by branch', ask: 'Show delinquency 60+ by branch' } },
      { name: 'Other income', now: f.otherIncome, was: g.otherIncome, sign: 1, act: null },
      { name: 'Operating expense', now: f.expense, was: g.expense, sign: -1, act: { label: 'Ask Priya why', ask: `Create a task for Priya Shah to explain the change in operating expense in ${now.label}` } },
      { name: 'Net income', now: f.netIncome, was: g.netIncome, sign: 1, act: null },
    ];
    const effects = lines.slice(0, -1).map((l) => ({ name: `${l.now >= l.was ? 'higher' : 'lower'} ${l.name.toLowerCase()}`, effect: (l.now - l.was) * l.sign })).sort((x, y) => Math.abs(y.effect) - Math.abs(x.effect));
    const diff = f.netIncome - g.netIncome;
    const roa = ((f.netIncome * 4) / ((now.assets + before.assets) / 2)) * 100;
    const table = tableOf(`What earned it: ${now.label} against ${before.label}`, runId, 'networth.earnings', [{ field: 'line', headerName: 'Line', type: 'text' }, { field: 'now', headerName: now.label, type: 'text' }, { field: 'was', headerName: before.label, type: 'text' }, { field: 'effect', headerName: 'Effect on net income', type: 'text' }], lines.map((l) => ({ line: l.name, now: money(l.now), was: money(l.was), effect: signed((l.now - l.was) * l.sign) })));
    return {
      earned: `${now.label} earned ${money(f.netIncome)}, ${diff >= 0 ? 'up' : 'down'} ${money(Math.abs(diff))} on ${before.label}`,
      roa: `a return on assets of ${p2(roa)}, annualized for the quarter`,
      moves: effects.slice(0, 3).map((e) => `${e.name} ${e.effect >= 0 ? 'added' : 'took'} ${money(Math.abs(e.effect))}`).join('; '),
      table: withRowActions(table, lines.map((l) => (l.act ? { actions: [{ label: l.act.label, link: askLink(l.act.ask) }] } : undefined))),
    };
  };

  /** The latest quarter's income without what won't recur, in words; empty when nothing is marked in it. */
  const withoutOneTimes = async (now: CapitalQuarter) => {
    const marked = (await deps.capital.oneTimes())?.filter((x) => x.end === now.end) ?? [];
    if (!marked.length || !now.flows) return '';
    const effect = marked.reduce((s, x) => s + x.effect, 0);
    return ` Without one-time items (${marked.map((x) => `${x.item.charAt(0).toLowerCase()}${x.item.slice(1)}, ${signed(x.effect)}`).join('; ')}), net income was ${money(now.flows.netIncome - effect)}.`;
  };

  const optionsTable = (all: CapitalOption[], label: string, runId: string) => {
    const table = tableOf(`Options, sized for ${label}`, runId, 'networth.options', [{ field: 'option', headerName: 'Option', type: 'text' }, { field: 'effect', headerName: 'Ratio effect', type: 'text' }, { field: 'cost', headerName: 'Cost', type: 'text' }], all.map((o) => ({ option: `${capital1(o.name)}: ${worth(o)}`, effect: bp(o.bp), cost: o.cost })));
    return withTableActions(withRowActions(table, all.map((o) => ({ actions: [{ label: 'Add to ALCO', link: askLink(askOption(o)) }] }))), [{ label: 'Draft a board note', ask: 'Draft a board note on our net worth ratio' }]);
  };

  /**
   * What DI would do on these figures. Act when the ratio is under the plan or heading under it at the
   * recent pace; agree a fallback when only the stress takes it under; otherwise no capital action.
   */
  const advice = (q: CapitalQuarter[], base: Projected[], hard: Projected[], plan: number | undefined, peer: number | undefined, first: CapitalOption | undefined) => {
    const now = q.at(-1)!;
    const holds = holdingGrowthPct(now, recentPace(q)!.roaPct);
    const biggest = first ? `${first.name} (${bp(first.bp)} a year ahead). ${first.cost}` : '';
    const under = plan !== undefined ? base.find((x) => x.ratio < plan) : undefined;
    const stressUnder = plan !== undefined ? hard.find((x) => x.ratio < plan) : undefined;
    if (plan !== undefined && now.ratio < plan) return { act: true, short: 'act now: the ratio is under plan', text: `Act now: the ratio is under the ${p2(plan)} plan.${biggest ? ` Put the largest move on the ALCO agenda: ${biggest}` : ''}` };
    if (under) return { act: true, short: `act now: under plan by ${under.label}`, text: `Act now: at the recent pace it goes under the ${p2(plan!)} plan in ${under.label}.${biggest ? ` Put the largest move on the ALCO agenda: ${biggest}` : ''}` };
    if (stressUnder) return { act: false, short: `agree a fallback: under stress, below plan by ${stressUnder.label}`, text: `No move is needed at the recent pace, but agree a fallback now: under stress it goes under the ${p2(plan!)} plan in ${stressUnder.label}.${biggest ? ` The largest move is to ${biggest}` : ''}` };
    const margin = plan !== undefined ? Math.round((now.ratio - plan) * 100) : null;
    const reaches = peer !== undefined && now.ratio < peer ? base.find((x) => x.ratio >= peer) : undefined;
    const parts = [
      `No capital action is needed on these figures${plan !== undefined ? `: the ratio stays above the ${p2(plan)} plan at the recent pace and under stress` : ''}.`,
      margin !== null && margin < THIN_PLAN_MARGIN * 100 ? `Today’s margin over plan is thin, ${margin} bp: ${money(assetRoom(now, plan!))} more in total assets with net worth unchanged would use it up.` : '',
      `Watch asset growth (above ${holds.toFixed(1)}% a year the ratio stops rising) and loan losses.`,
      reaches ? `At the recent pace it reaches the ${p2(peer!)} peer median in ${reaches.label}.` : '',
      first ? `For more cushion sooner, the largest move is to ${biggest}` : '',
    ];
    return { act: false, short: 'no capital action needed now', text: parts.filter(Boolean).join(' ') };
  };

  /** What DI can't work out yet, said plainly, with what it can show instead. */
  const limit = async (topic: Limit, runId: string): Promise<ModuleView> => {
    const { now } = await load();
    const above = `${bp(Math.round((now.ratio - NET_WORTH_FLOORS.wellCapitalized) * 100)).replace('+', '')} above the 7% well-capitalized line`;
    if (topic === 'sub_debt') {
      const [designated, elected] = await Promise.all([deps.capital.lowIncomeDesignated(), deps.capital.cculrElected()]);
      const ask = ['How can we improve our net worth ratio?', 'How far is our net worth ratio from the thresholds?'];
      if (designated === null) return { text: `**DI can’t say whether subordinated debt would count:** it has no record of our low-income designation. We are at ${p2(now.ratio)} (${now.label}), ${above}.`, suggestions: ask };
      const text = designated
        ? `**It could count: our profile shows us low-income designated.** Subordinated debt treated as regulatory capital then counts toward net worth (12 CFR 702.2).`
        : `**As the rule reads, it would not raise our ratio today.** Subordinated debt counts toward net worth only for a low-income designated credit union (12 CFR 702.2), and our profile shows we aren’t designated.${elected ? ' It can count toward the risk-based capital ratio of a complex credit union (702.104(b)), but we have elected the CCULR, which is worked like net worth (702.104(d)).' : ' It can count toward the risk-based capital ratio of a complex credit union (702.104(b)).'}`;
      return { text: `${text}\n\nWe are at ${p2(now.ratio)}, ${above}. Counsel should confirm before anyone relies on this.`, suggestions: ask, sources: [FROM.report, FROM.profile] };
    }
    const retain = now.assets * 0.001;
    const earned = now.flows?.netIncome;
    const table = tableOf('Below 7%, as 12 CFR 702 reads', runId, 'networth.pca', [{ field: 'class', headerName: 'Net worth ratio', type: 'text' }, { field: 'steps', headerName: 'What applies', type: 'text' }], [
      { class: '6% to under 7%: adequately capitalized', steps: `Add to net worth each quarter at least 0.1% of total assets (702.106): about ${money(retain)} at today’s size.` },
      { class: '4% to under 6%: undercapitalized', steps: 'Also file a net worth restoration plan within 45 days (702.111). Total assets may not grow, and member business loans may not rise, except as the rule allows (702.107).' },
      { class: 'Under 4%', steps: 'Significantly or critically undercapitalized: further mandatory actions, which DI has not summarized here.' },
    ]);
    return {
      text: `**None of this applies today: at ${p2(now.ratio)} we are ${above}.** With net worth unchanged, total assets would have to grow ${money(assetRoom(now, NET_WORTH_FLOORS.wellCapitalized))} to reach it.\n\nBelow 7% the first requirement is retaining earnings, about ${money(retain)} a quarter at today’s size${earned !== undefined ? `; we earned ${money(earned)} in ${now.label}` : ''}. This is a summary of the rule: compliance or counsel confirms what applies, and DI files nothing.`,
      blocks: [table],
      suggestions: ['What happens to our net worth ratio under a stress case?', 'How far is our net worth ratio from the thresholds?'],
      sources: [FROM.report],
    };
  };

  const spec: ModuleSpec = {
    id: 'networth',
    prefix: 'nw',
    agent: NET_WORTH_AGENT,
    request: NET_WORTH_REQUEST,
    exact: NET_WORTH_EXACT,
    shared: NET_WORTH_REQUEST,
    noAccess: NO_ACCESS,
    complete: true,
    sources,
    prompt: ({ tenant, user, title }) => `You are the Net Worth agent inside Kinective Data Intelligence (DI) for ${tenant}. ${user} (${title}) watches the net worth ratio. You never decide: the board or ALCO does.

- nw_brief (quarters 4 when asked to project the next four): the whole question at once: how much of a change came from growth and how much from earnings, the earnings line by line, the trend, eight quarters ahead with a stress case, and what DI recommends. Use it when more than one of those is asked, or a recommendation.
- nw_drivers: what moved the ratio, quarter by quarter, earnings against asset growth. "Why is it trending lower?"
- nw_earnings (quarter, such as "Q3 2026"): what earned the net worth, line by line against the quarter before.
- nw_assets (quarter): what grew total assets and what funded them.
- nw_trend (asked_quarters): the filed ratio on one chart.
- nw_outlook with need_roa true (and asset_growth_pct, or planned true for the planned rate): whether return on assets is enough to keep the ratio steady as assets grow, and the return it would take.
- nw_outlook (asset_growth_pct, roa_pct, losses_up_pct, rates_bp, all optional; of: shares, deposits or assets, the word the question used for what grows): where the ratio is heading over eight quarters, a what-if, and a stress case (losses_up_pct 100 and rates_bp 200 unless the question gives others).
- nw_target (lines, peer_trend): the ratio against the board's plan, peers and NCUA's lines.
- nw_options: standard moves sized in basis points, largest first. "How can we improve it?"
- nw_send (option: rates, borrowings, losses, expense or growth): put an option on the ALCO agenda. Returns approval_required.
- nw_note (committee): draft a note to the board, and to the supervisory committee when named. Returns approval_required.
- nw_actions: what has been put in hand.
- nw_deposits (focus: concentration): where deposit growth came from, and large depositors. nw_stay: will it stay. nw_parked: money in cash and investments and what it earns. nw_plan: growth against budget and capital.
- nw_losses (focus: underwriting): losses by portfolio. nw_fees: non-interest income. nw_spending: discretionary spending. nw_review (portfolio): ask lending leadership to review underwriting.
- nw_whatif (move: certificates, runoff, loan_sale, loan_rates; cut_bp, leave_pct, amount, price, raise_bp): size a move. nw_agenda puts one on the ALCO agenda. nw_reprice: repricing loans and deposits. nw_growth: the growth target.
- nw_floor (value): record the board's own floor, only when the person gives the number.
- nw_one_time: items that won't recur and earnings without them. nw_limits (topic): what the rules say about steps below 7% or subordinated debt. Never answer one of these with another tool.
Projections and option sizes are DI's estimates, not forecasts or advice.`,
    plan: (t) => {
      const quarter = /\bQ([1-4]) (20\d{2})\b/i.exec(t);
      const asked = quarter ? { quarter: `Q${quarter[1]} ${quarter[2]}` } : {};
      const m = SEND.exec(t);
      if (m) {
        const said = m[1]!.toLowerCase();
        return { tool: 'nw_send', args: { option: /rate special|growth/.test(said) ? 'growth' : /rates/.test(said) ? 'rates' : /borrow/.test(said) ? 'borrowings' : /loss/.test(said) ? 'losses' : 'expense' } };
      }
      const agenda = AGENDA.exec(t);
      if (agenda) {
        const m = moveFrom(agenda[1]!);
        return m ? { tool: 'nw_agenda', args: m } : { say: 'I couldn’t read that what-if. Size it again, then add it to the ALCO agenda.' };
      }
      if (DONE.test(t)) return { tool: 'nw_actions', args: {} };
      if (NOTE.test(t)) return { tool: 'nw_note', args: /supervisory committee/i.test(t) ? { committee: true } : {} };
      const lower = /\b(?:lower|fall\w*|fell|drop\w*|declin\w*|slipp?\w*|down|trending down)\b/i.test(t) ? { expects: 'lower' as const } : {};
      const stress = stressIn(t, STRESS);
      const stressArgs = stress ? { losses_up_pct: stress.lossesUpPct, rates_bp: stress.ratesBp } : {};
      if (FLOOR.test(t)) {
        const value = /\b(\d{1,2}(?:\.\d+)?)\s*%/.exec(t)?.[1];
        return value ? { tool: 'nw_floor', args: { value: Number(value) } } : { say: 'What floor did the board adopt? For example: “Set the board’s net worth floor to 9.5%”.' };
      }
      const review = REVIEW.exec(t);
      if (review) return { tool: 'nw_review', args: { portfolio: review[1]!.trim() } };
      // A one-line request for the lot comes before any single question within it.
      if (!(BRIEF.test(t) && /\bline[- ]by[- ]line\b/i.test(t))) {
        if (ENOUGH.test(t)) {
          const g = growthAsked(t);
          return { tool: 'nw_outlook', args: { need_roa: true, ...(g.growth !== undefined ? { asset_growth_pct: g.growth } : {}), ...(g.planned ? { planned: true } : {}), ...(/^\W*(?:what|how much)\b/i.test(t) ? { how_much: true } : {}) } };
        }
        if (REPRICE.test(t)) return { tool: 'nw_reprice', args: {} };
        if (GROWTH_TARGET.test(t)) return { tool: 'nw_growth', args: {} };
        const move = moveIn(t);
        if (move) return { tool: 'nw_whatif', args: { move, ...sizesIn(move, t) } };
        const why = whyIn(t);
        if (why === 'sources' || why === 'concentration') return { tool: 'nw_deposits', args: why === 'concentration' ? { focus: why } : {} };
        if (why === 'losses' || why === 'underwriting') return { tool: 'nw_losses', args: why === 'underwriting' ? { focus: why } : {} };
        if (why) return { tool: `nw_${why}`, args: {} };

        const topic = limitIn(t);
        if (topic) return { tool: 'nw_limits', args: { topic } };
      }
      if (BRIEF.test(t)) return { tool: 'nw_brief', args: { ...lower, ...(/\bnext (?:four|4) quarters\b/i.test(t) ? { quarters: 4 as const } : {}), ...stressArgs } };
      if (OPTIONS.test(t)) return { tool: 'nw_options', args: {} };
      if (OUTLOOK.test(t)) {
        const s = scenarioIn(t, { roaPct: Number.NaN, growthPct: Number.NaN });
        const word = growingIn(t);
        return { tool: 'nw_outlook', args: { ...(s && !Number.isNaN(s.growthPct) ? { asset_growth_pct: s.growthPct, ...(word ? { of: `${word}s` } : {}) } : {}), ...(s && !Number.isNaN(s.roaPct) ? { roa_pct: s.roaPct } : {}), ...(s && /\b(?:earnings|net income)\b/i.test(t) && Number.isNaN(s.roaPct) ? { question: t.slice(0, 200) } : {}), ...stressArgs } };
      }
      if (TREND.test(t)) {
        const n = /\b(\d{1,2}|twelve|eight) quarters\b/i.exec(t)?.[1]?.toLowerCase();
        const years = /\b(\d|two|three) years\b/i.exec(t)?.[1]?.toLowerCase();
        const count = n ? ({ twelve: 12, eight: 8 }[n as 'twelve' | 'eight'] ?? Number(n)) : years ? ({ two: 2, three: 3 }[years as 'two' | 'three'] ?? Number(years)) * 4 : undefined;
        return { tool: 'nw_trend', args: count ? { asked_quarters: count } : {} };
      }
      if (TARGET.test(t)) {
        if (/\b(?:pattern|same|trend\w*)\b/i.test(t) && /\bpeers?\b/i.test(t)) return { tool: 'nw_target', args: { peer_trend: true } };
        return { tool: 'nw_target', args: /7 ?%|\bwell[- ]capital|\bthresholds?\b|\bfloor\b|\brisk[- ]based\b|\bcculr\b/i.test(t) ? { lines: true } : {} };
      }
      if (EARNED.test(t)) return { tool: 'nw_earnings', args: asked };
      if (GREW.test(t)) return { tool: 'nw_assets', args: asked };
      return { tool: 'nw_drivers', args: lower };
    },
    tools: [
      {
        name: 'nw_brief',
        description: 'The whole net worth question in one answer: growth against earnings, the latest quarter’s earnings line by line, the trend on file, eight quarters ahead at the recent pace and under a stress case, the options, and what DI recommends.',
        input: z.object({ expects: z.enum(['lower']).optional().describe('Set when the question assumes the ratio has fallen.'), quarters: z.literal(4).optional().describe('Set when asked to project the next four quarters.'), losses_up_pct: z.number().min(0).max(1000).optional(), rates_bp: z.number().int().min(-400).max(400).optional() }).strict(),
        run: async (a: { expects?: 'lower'; quarters?: 4; losses_up_pct?: number; rates_bp?: number }, ctx) => {
          guard(ctx);
          const { q, now, before, bench, pace } = await load();
          if (!pace) throw new CoreError('NOT_FOUND', 'DI needs a year’s income figures to brief you on the ratio.');
          const year = q.slice(-5);
          const first = year[0]!;
          const all = periodBridge(year);
          const last = ratioBridge(before, now);
          const plan = bench.plan?.value;
          const [peers, once] = await Promise.all([deps.capital.peerHistory(), withoutOneTimes(now)]);
          // A fall is split into its two causes and the larger one named.
          const split = (b: { change: number; fromNetWorth: number; fromAssets: number }) => {
            const parts = `net worth growth ${bp(b.fromNetWorth)}, asset growth ${bp(b.fromAssets)}`;
            if (b.change >= 0) return parts;
            return `${parts}. ${b.fromNetWorth >= 0 ? 'All of the fall is from asset growth' : b.fromAssets >= 0 ? 'All of the fall is from earnings: net worth went down' : Math.abs(b.fromAssets) > Math.abs(b.fromNetWorth) ? 'Most of the fall is from asset growth' : 'Most of the fall is from earnings'}`;
          };
          const headline = last.change < 0
            ? `**Down ${Math.abs(last.change)} bp in ${now.label}, to ${p2(now.ratio)}:** ${split(last)}. Since ${first.label} it is ${all.change >= 0 ? 'up' : 'down'} ${Math.abs(all.change)} bp.`
            : all.change < 0
              ? `**Down ${Math.abs(all.change)} bp since ${first.label}, to ${p2(now.ratio)}:** ${split(all)}. In ${now.label} alone it rose ${last.change} bp.`
              : `**${a.expects ? 'It didn’t drop.' : 'Growth against earnings.'} The ratio is ${p2(now.ratio)}, up ${all.change} bp since ${first.label}:** ${split(all)}. In ${now.label}: ${bp(last.fromNetWorth)} from net worth, ${bp(last.fromAssets)} from assets.`;
          const e = earnings(now, before, ctx.runId);
          const base = projectNetWorth(now, pace, 8);
          const hard = await stressed(q, { lossesUpPct: a.losses_up_pct ?? STRESS.lossesUpPct, ratesBp: a.rates_bp ?? STRESS.ratesBp }, plan);
          const ranked = await options(q);
          const say = advice(q, base, hard.path, plan, bench.peer?.value, ranked[0]);
          const recent = dips(q.slice(-9));
          const older = dips(q.slice(0, -8));
          const history = q.length < 9
            ? `**Trend:** ${quarters(q.length)} on file, ${q[0]!.label} to ${now.label}, not yet two years. ${recent.words}`
            : `**Trend:** over the last two years ${recent.labels.length ? recent.words.replace(/^It /, 'it ') : 'it rose or held in every quarter.'}${older.labels.length ? ` Further back it dipped in ${older.labels.join(' and ')}; the chart shows all ${quarters(q.length)} on file.` : ''}`;
          const turn = course(now.ratio, hard.path, base);
          const each = (path: Projected[]) => path.slice(0, 4).map((x) => `${x.label} ${p2(x.ratio)}`).join(', ');
          const outlook = a.quarters
            ? `**Next four quarters:** at the recent pace ${each(base)}. Under stress (${hard.words}) ${turn.words}: ${each(hard.path)}. ${against(hard.path.slice(0, 4), now.ratio, plan)}${breaking(hard)}${hard.left} The chart runs to ${base[7]!.label}.`
            : `**Next eight quarters:** at the recent pace ${p2(base[3]!.ratio)} by ${base[3]!.label} and ${p2(base[7]!.ratio)} by ${base[7]!.label}. Under stress (${hard.words}) ${turn.words}: ${p2(hard.path[3]!.ratio)} and ${p2(hard.path[7]!.ratio)}. ${against(hard.path, now.ratio, plan)}${breaking(hard)}${hard.left}`;
          const text = [
            headline,
            e ? `**Earnings:** ${e.earned}, ${e.roa}. The largest moves: ${e.moves}.${once}` : `**Earnings:** DI has no quarterly income figures to compare ${now.label} with ${before.label}.`,
            history,
            outlook,
            `**DI’s recommendation:** ${say.text} ALCO and the board decide.`,
            [peers.length ? '' : 'DI has no peer history to compare the trend with.', illustrative(q), peerNote(peers), 'Projections and option sizes are DI’s estimates.'].filter(Boolean).join(' '),
          ].join('\n\n');
          return {
            text,
            blocks: [chart(ctx.runId, q, [{ name: 'Recent pace', path: base }, { name: 'Under stress', path: hard.path }], plan, bench.peer, peers), bridgeTable(q, ctx.runId, 8), ...(e ? [e.table] : []), ...(ranked.length ? [optionsTable(ranked, base[3]!.label, ctx.runId)] : [])],
            suggestions: [...(ranked[0] ? [askOption(ranked[0])] : []), 'How far is our net worth ratio from the thresholds?'],
            sources: [FROM.report, FROM.plan, ...(illustrative(q) ? [FROM.history] : []), ...(peers.length ? [FROM.peers] : []), ...(once ? [FROM.oneTime] : [])],
          };
        },
      },
      {
        name: 'nw_trend',
        description: 'The net worth ratio as filed, quarter by quarter, on one chart, saying how many quarters DI has.',
        input: z.object({ asked_quarters: z.number().int().min(1).max(60).optional() }).strict(),
        run: async (a: { asked_quarters?: number }, ctx) => {
          guard(ctx);
          const { q: all, now, bench } = await load();
          const peers = await deps.capital.peerHistory();
          const q = a.asked_quarters && a.asked_quarters < all.length ? all.slice(-Math.max(2, a.asked_quarters)) : all;
          const first = q[0]!;
          const short = a.asked_quarters !== undefined && a.asked_quarters > all.length;
          const made = illustrative(q);
          return {
            text: [`${short ? `**DI has ${quarters(all.length)} on file, not the ${a.asked_quarters} asked.** ` : ''}${short ? 'The' : '**The'} ratio went from ${p2(first.ratio)} in ${first.label} to ${p2(now.ratio)} in ${now.label}, ${quarters(q.length)}.${short ? '' : '**'} ${dips(q).words}`, [made, peerNote(peers)].filter(Boolean).join(' ')].filter(Boolean).join('\n\n'),
            blocks: [chart(ctx.runId, q, [], bench.plan?.value, peers.length ? undefined : bench.peer, peers.filter((x) => x.end >= first.end)), bridgeTable(q, ctx.runId, q.length - 1)],
            sources: [FROM.report, ...(made ? [FROM.history] : []), ...(peers.length ? [FROM.peers] : [])],
            suggestions: ['How do we compare with peers on net worth, and are they seeing the same pattern?', 'Where is our net worth ratio heading?'],
          };
        },
      },
      {
        name: 'nw_limits',
        description: 'What the rules say about steps below 7% (prompt corrective action) or whether subordinated debt would count, with where we stand. For compliance or counsel to confirm.',
        input: z.object({ topic: z.enum(['below_7', 'sub_debt']) }).strict(),
        run: async (a: { topic: Limit }, ctx) => {
          guard(ctx);
          return limit(a.topic, ctx.runId);
        },
      },
      {
        name: 'nw_drivers',
        description: 'What moved the net worth ratio, quarter by quarter: how much came from net worth growth (earnings) and how much asset growth took back, with the plan and peer figures.',
        input: z.object({ expects: z.enum(['lower']).optional().describe('Set when the question assumes the ratio has been falling.') }).strict(),
        run: async (a: { expects?: 'lower' }, ctx) => {
          guard(ctx);
          const { q, now, before, bench, pace } = await load();
          const year = q.slice(-5);
          const first = year[0]!;
          const all = periodBridge(year);
          const last = ratioBridge(before, now);
          const earned = year.slice(1).reduce((s, x) => s + (x.flows?.netIncome ?? 0), 0);
          const grew = now.netWorth - first.netWorth;
          const tied = Math.abs(grew - earned) < 10_000;
          const way = (n: number) => (n > 0 ? 'up' : n < 0 ? 'down' : 'unchanged at');
          // Said first when the question has it the wrong way round, with what would make it so.
          const falls = q.slice(1).filter((x, i) => x.ratio < q[i]!.ratio).map((x) => x.label);
          const notFalling = a.expects === 'lower' && all.change >= 0 && now.ratio >= before.ratio
            ? `**It isn’t trending lower**${falls.length ? ` (it last dipped in ${falls.at(-1)})` : ': it hasn’t fallen in any quarter on file'}.${pace ? ` It would start to fall if total assets grew faster than ${holdingGrowthPct(now, pace.roaPct).toFixed(1)}% a year, at the last four quarters’ return on assets (${p2(pace.roaPct)}).` : ''} `
            : '';
          return {
            text: `${notFalling}**The net worth ratio is ${p2(now.ratio)}, ${way(all.change)} ${Math.abs(all.change)} bp since ${first.label}.** Net worth growth ${all.fromNetWorth >= 0 ? 'added' : 'took'} ${Math.abs(all.fromNetWorth)} bp and asset growth ${all.fromAssets <= 0 ? 'took back' : 'added'} ${Math.abs(all.fromAssets)} bp: net worth ${times(all.netWorthGrowthPct)} (${signed(grew)}${tied ? ', all of it net income' : `, against ${money(earned)} of net income`}) while total assets ${times(all.assetGrowthPct)}. In ${now.label} alone it moved ${bp(last.change)}: ${bp(last.fromNetWorth)} from net worth, ${bp(last.fromAssets)} from assets. It is ${standing(now.ratio, bench.plan?.value, bench.peer?.value) || 'above NCUA’s 7% well-capitalized line'}.`,
            blocks: [bridgeTable(q, ctx.runId)],
            suggestions: ['Brief me on our net worth ratio', 'Where is our net worth ratio heading?', 'How can we improve our net worth ratio?'],
          };
        },
      },
      {
        name: 'nw_earnings',
        description: 'What earned the net worth in a quarter: each income and expense line against the quarter before, with its effect on net income.',
        input: z.object({ quarter: z.string().max(8).optional() }).strict(),
        run: async (a: { quarter?: string }, ctx) => {
          guard(ctx);
          const { q } = await load();
          const { now, before } = pick(q, a.quarter);
          const e = earnings(now, before, ctx.runId);
          if (!e) return { text: `DI has no quarterly income figures to compare ${now.label} with ${before.label}: the year-to-date lines start with the first quarter on file.` };
          return {
            text: `**${e.earned}**, ${e.roa}. The largest moves: ${e.moves}.${await withoutOneTimes(now)}`,
            blocks: [e.table],
            suggestions: [`What grew our total assets in ${now.label}?`, 'How can we improve our net worth ratio?'],
          };
        },
      },
      {
        name: 'nw_assets',
        description: 'What grew total assets in a quarter and what funded them: loans, investments and cash; shares, borrowings and net worth; and which share products and branches grew.',
        input: z.object({ quarter: z.string().max(8).optional() }).strict(),
        run: async (a: { quarter?: string }, ctx) => {
          guard(ctx);
          const { q } = await load();
          const { now, before } = pick(q, a.quarter);
          const other = (x: CapitalQuarter) => x.assets - x.loans - x.investments - x.cash;
          const owed = (x: CapitalQuarter) => x.assets - x.shares - x.borrowings - x.netWorth;
          const sides = [
            { side: 'Assets', item: 'Loans', was: before.loans, now: now.loans, act: { label: 'By branch', ask: 'Show loan growth by branch' } },
            { side: 'Assets', item: 'Investments', was: before.investments, now: now.investments, act: null },
            { side: 'Assets', item: 'Cash', was: before.cash, now: now.cash, act: { label: 'Liquidity', ask: 'How much could we borrow tomorrow?' } },
            { side: 'Assets', item: 'Other assets', was: other(before), now: other(now), act: null },
            { side: 'Funded by', item: 'Member shares', was: before.shares, now: now.shares, act: { label: 'Rates to change', ask: 'Which deposit rates should we change?' } },
            { side: 'Funded by', item: 'Borrowings', was: before.borrowings, now: now.borrowings, act: { label: 'Options', ask: 'How can we improve our net worth ratio?' } },
            { side: 'Funded by', item: 'Net worth', was: before.netWorth, now: now.netWorth, act: null },
            { side: 'Funded by', item: 'Other liabilities and equity', was: owed(before), now: owed(now), act: null },
          ];
          const table = tableOf(`What grew: ${before.label} to ${now.label}`, ctx.runId, 'networth.assets', [{ field: 'item', headerName: 'Item', type: 'text' }, { field: 'side', headerName: 'Side', type: 'text' }, { field: 'now', headerName: now.label, type: 'text' }, { field: 'change', headerName: 'Change', type: 'text' }], sides.map((s) => ({ item: s.item, side: s.side, now: money(s.now), change: signed(s.now - s.was) })));
          const growth = await deps.capital.shareGrowth(before.end, now.end);
          const blocks: Block[] = [withRowActions(table, sides.map((s) => (s.act ? { actions: [{ label: s.act.label, link: askLink(s.act.ask) }] } : undefined)))];
          if (growth.products.length) blocks.push(tableOf(`Member shares by product, ${before.label} to ${now.label}`, ctx.runId, 'networth.shares', [{ field: 'name', headerName: 'Product', type: 'text' }, { field: 'now', headerName: now.label, type: 'text' }, { field: 'change', headerName: 'Change', type: 'text' }], growth.products.map((p) => ({ name: p.name, now: money(p.now), change: signed(p.now - p.was) }))));
          const diff = now.assets - before.assets;
          const moves = sides.slice(0, 3).map((s) => `${s.item.toLowerCase()} ${signed(s.now - s.was)}`).join(', ');
          const top = growth.products[0];
          const branch = growth.branches[0];
          // So what: where the assets went, and what their growth did to the ratio.
          const rise = sides.filter((s) => s.side === 'Assets').sort((x, y) => y.now - y.was - (x.now - x.was))[0]!;
          const cost = ratioBridge(before, now).fromAssets;
          const soWhat = diff > 0 && rise.now > rise.was ? ` The largest rise was in ${rise.item.toLowerCase()} (${signed(rise.now - rise.was)})${cost < 0 ? `, and asset growth took ${Math.abs(cost)} bp off the ratio` : ''}.` : '';
          return {
            text: `**Total assets ${diff >= 0 ? 'grew' : 'shrank'} ${money(Math.abs(diff))} (${((Math.abs(diff) / before.assets) * 100).toFixed(1)}%) in ${now.label}**: ${moves}. On the funding side, member shares moved ${signed(now.shares - before.shares)} and borrowings ${signed(now.borrowings - before.borrowings)}.${top && top.now > top.was ? ` ${top.name} grew most among share products (${signed(top.now - top.was)})` : ''}${branch && branch.now > branch.was ? `${top && top.now > top.was ? ', and' : ''} ${branch.name} among branches (${signed(branch.now - branch.was)})` : ''}${(top && top.now > top.was) || (branch && branch.now > branch.was) ? '.' : ''}${soWhat}`,
            blocks,
            suggestions: [`What earned our net worth in ${now.label}?`, 'Where is our net worth ratio heading?'],
          };
        },
      },
      {
        name: 'nw_outlook',
        description: 'Where the net worth ratio is heading over eight quarters at the recent pace, the asset growth that would hold it level, a what-if for asset growth or return on assets, and a stress case for loan losses and a rate move.',
        input: z.object({ asset_growth_pct: z.number().min(-30).max(60).optional(), roa_pct: z.number().min(-3).max(5).optional(), of: z.enum(['shares', 'deposits', 'assets']).optional(), question: z.string().max(200).optional(), losses_up_pct: z.number().min(0).max(1000).optional(), rates_bp: z.number().int().min(-400).max(400).optional(), need_roa: z.boolean().optional(), planned: z.boolean().optional(), how_much: z.boolean().optional() }).strict(),
        run: async (a: { need_roa?: boolean; planned?: boolean; how_much?: boolean; asset_growth_pct?: number; roa_pct?: number; of?: 'shares' | 'deposits' | 'assets'; question?: string; losses_up_pct?: number; rates_bp?: number }, ctx) => {
          guard(ctx);
          const { q, now, bench, pace } = await load();
          if (!pace) throw new CoreError('NOT_FOUND', 'DI needs a year’s income figures to project the ratio.');
          if (a.need_roa) {
            const THIS_YEAR = 2026;
            const plannedLine = a.asset_growth_pct === undefined && a.planned && deps.budgetLines ? (await deps.budgetLines(THIS_YEAR).catch(() => [])).find((l) => l.metric === 'deposit_growth') : undefined;
            const rate = a.asset_growth_pct ?? plannedLine?.value ?? pace.growthPct;
            const grows = `${rate.toFixed(1)}%`;
            const need = neededRoa(now, rate);
            const enough = pace.roaPct >= need;
            const gap = `${Math.round(Math.abs(pace.roaPct - need) * 100)} bp ${enough ? 'more than' : 'short of'} that`;
            const path = projectNetWorth(now, { growthPct: rate, roaPct: pace.roaPct }, 8);
            const mark = a.asset_growth_pct !== undefined ? 'asked' : plannedLine ? 'plan' : 'last year';
            const marked = Math.round(rate * 10) / 10;
            const rates = [...new Set([3, 6, 9, marked])].sort((x, y) => x - y);
            const needs = tableOf('Return on assets needed to hold the ratio', ctx.runId, 'networth.needed', [{ field: 'growth', headerName: 'Growth in total assets', type: 'text' }, { field: 'need', headerName: 'Return needed', type: 'text' }, { field: 'spare', headerName: 'Ours against it', type: 'text' }], rates.map((g) => { const r = neededRoa(now, g); const d = Math.round((pace.roaPct - r) * 100); return { growth: `Assets ${g >= 0 ? '+' : ''}${g.toFixed(1)}% a year${g === marked ? ` (${mark})` : ''}`, need: p2(r), spare: `${Math.abs(d)} bp ${d >= 0 ? 'above' : 'short'}` }; }));
            // With no rate named, say which one DI took.
            const unnamed = a.asset_growth_pct === undefined && !plannedLine ? ` ${a.planned ? 'No planned growth rate is on file' : 'You named no growth rate'}, so DI used the last year’s pace; the table shows others.` : '';
            const holding = `hold the net worth ratio at ${p2(now.ratio)}`;
            const lead = a.how_much
              ? `**About ${p2(need)}** is the return on assets that would ${holding} with total assets growing ${grows} a year.${unnamed} Our ROA over the last four quarters was **${p2(pace.roaPct)}**, ${gap}.`
              : `**${enough ? 'Yes' : 'No'}.** ${plannedLine ? `This year’s plan grows shares ${grows} and DI assumes total assets grow with them. To ${holding} at that pace` : `To ${holding} while total assets grow ${grows} a year`}, we need a return on assets of about **${p2(need)}**.${unnamed} Over the last four quarters our ROA was **${p2(pace.roaPct)}**, ${gap}.`;
            return {
              text: `${lead} At our ROA and that growth the ratio goes from ${p2(now.ratio)} to ${p2(path[3]!.ratio)} by ${path[3]!.label}. DI’s estimate, assuming ROA stays at ${p2(pace.roaPct)}.`,
              blocks: [needs, chart(ctx.runId, q, [{ name: `Assets +${grows}`, path }], bench.plan?.value, bench.peer)],
              suggestions: ['What happens to our net worth ratio under a stress case?', 'How can we improve our net worth ratio?'],
            };
          }
          const asked = a.question ? scenarioIn(a.question, pace) : null;
          const growth = a.asset_growth_pct ?? asked?.growthPct;
          const roa = a.roa_pct ?? asked?.roaPct;
          const what = (growth !== undefined && growth !== pace.growthPct) || (roa !== undefined && roa !== pace.roaPct);
          const base = projectNetWorth(now, pace, 8);
          const plan = bench.plan?.value;
          const year = base[3]!;
          const end = base[7]!;
          const columns = [{ field: 'quarter', headerName: 'Quarter', type: 'text' as const }, { field: 'base', headerName: 'At recent pace', type: 'percent' as const }];
          if (a.losses_up_pct || a.rates_bp) {
            const hard = await stressed(q, { lossesUpPct: a.losses_up_pct ?? 0, ratesBp: a.rates_bp ?? 0 }, plan);
            const table = tableOf('Eight quarters under stress', ctx.runId, 'networth.stress', [...columns, { field: 'stress', headerName: 'Under stress', type: 'percent' }, { field: 'assets', headerName: 'Total assets', type: 'text' }], hard.path.map((x, i) => ({ quarter: x.label, base: base[i]!.ratio, stress: x.ratio, assets: money(x.assets) })));
            const turn = course(now.ratio, hard.path, base);
            return {
              text: `**Under stress (${hard.words}) ${turn.words}:** from ${p2(now.ratio)} to ${p2(hard.path[3]!.ratio)} by ${year.label} and ${p2(hard.path[7]!.ratio)} by ${end.label}, against ${p2(year.ratio)} and ${p2(end.ratio)} at the recent pace. ${turn.why ? `${turn.why} ` : ''}${against(hard.path, now.ratio, plan)}${hard.dollars ? ` The stress is ${hard.dollars}.` : ''}${breaking(hard)}${hard.left} Asset growth stays at ${pace.growthPct.toFixed(1)}% a year. DI’s estimate.`,
              blocks: [chart(ctx.runId, q, [{ name: 'Recent pace', path: base }, { name: 'Under stress', path: hard.path }], plan, bench.peer), table],
              suggestions: ['How can we improve our net worth ratio?', 'What happens to our net worth ratio if loan losses triple?'],
            };
          }
          const scenario = what ? projectNetWorth(now, { growthPct: growth ?? pace.growthPct, roaPct: roa ?? pace.roaPct }, 8) : null;
          const path = scenario ?? base;
          const cross = (floor: number) => path.find((x) => x.ratio < floor);
          const crossed = [plan !== undefined && now.ratio >= plan && cross(plan) ? `below the board’s ${p2(plan)} plan in **${cross(plan)!.label}**` : '', cross(NET_WORTH_FLOORS.cculr) ? `below the 9% the CCULR needs in **${cross(NET_WORTH_FLOORS.cculr)!.label}**` : ''].filter(Boolean);
          const holds = holdingGrowthPct(now, roa ?? pace.roaPct);
          const room = plan !== undefined && base[0] ? base[0].netWorth / (plan / 100) - now.assets : null;
          const grows = growth !== undefined && growth !== pace.growthPct;
          const word = a.of ?? 'assets';
          const returns = `return on assets at **${p2(roa ?? pace.roaPct)}**${roa === undefined || roa === pace.roaPct ? ' (the last four quarters’)' : ''}`;
          const how = !what
            ? `At the last year’s pace (total assets growing ${pace.growthPct.toFixed(1)}% a year, return on assets ${p2(pace.roaPct)} over the last four quarters)`
            : grows
              ? `If ${word === 'assets' ? 'total assets' : word} grow **${growth.toFixed(1)}% a year**${word === 'assets' ? '' : ' and total assets grow with them'}, with ${returns}`
              : `With ${returns} and total assets still growing ${pace.growthPct.toFixed(1)}% a year`;
          // The scenario is named wherever its figures stand, so a card on a phone still says which it is.
          const named = grows ? `${capital1(word)} ${growth >= 0 ? '+' : ''}${growth}%` : `Return ${p2(roa ?? pace.roaPct)}`;
          const table = tableOf('The next eight quarters', ctx.runId, 'networth.outlook', [...columns, ...(scenario ? [{ field: 'scenario', headerName: named, type: 'percent' as const }] : []), { field: 'assets', headerName: scenario ? `Assets, ${named}` : 'Total assets', type: 'text' }], path.map((x, i) => ({ quarter: x.label, base: base[i]!.ratio, ...(scenario ? { scenario: x.ratio } : {}), assets: money(x.assets) })));
          return {
            text: `${how}, the ratio goes from ${p2(now.ratio)} to **${p2(path[3]!.ratio)}** by ${year.label} and **${p2(path[7]!.ratio)}** by ${end.label}${what ? `, against ${p2(year.ratio)} and ${p2(end.ratio)} at the recent pace` : ''}. ${crossed.length ? `It would fall ${crossed.join(' and ')}. ` : plan !== undefined && path[7]!.ratio >= plan ? `It stays above the board’s ${p2(plan)} plan. ` : ''}At that return it would stop rising if assets grew faster than **${holds.toFixed(1)}% a year**.${room !== null && room > 0 && !what ? ` Next quarter, assets could grow ${money(room)} before it dropped under plan.` : ''} DI’s estimate: it keeps the rate of return steady.`,
            blocks: [chart(ctx.runId, q, [{ name: 'Recent pace', path: base }, ...(scenario ? [{ name: named, path: scenario }] : [])], plan, bench.peer), table],
            suggestions: what ? ['How can we improve our net worth ratio?', 'Where is our net worth ratio heading?'] : [`What happens to our net worth ratio if assets grow ${Math.ceil(holds) + 3}% a year?`, 'What happens to our net worth ratio under a stress case?', 'How can we improve our net worth ratio?'],
          };
        },
      },
      {
        name: 'nw_target',
        description: 'The net worth ratio against the board’s plan, the peer median and NCUA’s lines, with the room to each in assets.',
        input: z.object({ lines: z.boolean().optional().describe('Set when asked about 7%, well capitalized, a board floor, the CCULR or risk-based capital.'), peer_trend: z.boolean().optional().describe('Set when asked whether peers show the same pattern.') }).strict(),
        run: async (a: { lines?: boolean; peer_trend?: boolean }, ctx) => {
          guard(ctx);
          const { now, bench } = await load();
          const [elected, floor] = await Promise.all([deps.capital.cculrElected(), deps.capital.boardFloor()]);
          if (a.peer_trend) {
            const history = await deps.capital.peerHistory();
            const { q } = await load();
            const both = history.flatMap((p) => {
              const ours = q.find((x) => x.end === p.end);
              return ours ? [{ label: p.label, ours: ours.ratio, peers: p.ratio }] : [];
            });
            if (both.length >= 4) {
              const trough = both.reduce((m, x) => (x.ours < m.ours ? x : m));
              const upTo = both.slice(0, both.indexOf(trough) + 1);
              const peak = upTo.reduce((m, x) => (x.ours > m.ours ? x : m));
              const latest = both.at(-1)!;
              const move = (from: number, to: number) => `${to >= from ? 'up' : 'down'} ${Math.round(Math.abs(to - from) * 100)} bp`;
              const fell = peak.ours > trough.ours;
              const peersFell = trough.peers < peak.peers;
              const head = !fell
                ? `Ours has not fallen over ${both.length} quarters; peers are ${move(both[0]!.peers, latest.peers)} over the same time.`
                : !peersFell
                  ? trough.peers > peak.peers ? 'The dip was ours: peers rose while we fell.' : 'The dip was ours: peers did not fall when we did.'
                  : peak.ours - trough.ours > peak.peers - trough.peers
                    ? 'Peers fell when we did, but less: the dip was partly market-wide and partly ours.'
                    : 'Peers fell as far as we did or further: the dip looks market-wide.';
              const table = tableOf('Ours and the peer median', ctx.runId, 'networth.peers', [{ field: 'quarter', headerName: 'Quarter', type: 'text' }, { field: 'ours', headerName: 'Ours', type: 'percent' }, { field: 'peers', headerName: 'Peer median', type: 'percent' }, { field: 'gap', headerName: 'We are', type: 'text' }], both.map((x) => ({ quarter: x.label, ours: x.ours, peers: x.peers, gap: bp(Math.round((x.ours - x.peers) * 100)) })));
              const gaps = both.map((x) => Math.round((x.ours - x.peers) * 100));
              const behind = gaps.every((g) => g < 0)
                ? `We have been below the peer median in every one of ${both.length} quarters, by ${Math.min(...gaps.map(Math.abs))} to ${Math.max(...gaps.map(Math.abs))} bp.`
                : gaps.every((g) => g >= 0)
                  ? `We have been at or above the peer median in every one of ${both.length} quarters.`
                  : `We have been both above and below the peer median over ${both.length} quarters.`;
              return {
                text: [
                  `**${behind}** ${head}`,
                  `${fell ? `From ${peak.label} to ${trough.label} ours went ${move(peak.ours, trough.ours)} and the peer median ${move(peak.peers, trough.peers)}. From ${trough.label} to ${latest.label} ours is ${move(trough.ours, latest.ours)} and theirs ${move(trough.peers, latest.peers)}. ` : ''}In ${latest.label}, the latest peer figure, we were ${gap(latest.ours, latest.peers)} the median (${p2(latest.ours)} against ${p2(latest.peers)}); ours is now ${p2(now.ratio)} for ${now.label}.`,
                  ...(fromNcua(history) ? [] : [`${peerNote(history)} ${illustrative(q)}`.trim()]),
                ].join('\n\n'),
                blocks: [chart(ctx.runId, q, [], undefined, undefined, history), table],
                sources: [FROM.report, FROM.history, FROM.peers],
                suggestions: ['What moved our net worth ratio?', 'How far is our net worth ratio from the thresholds?'],
              };
            }
            const peer = bench.peer;
            return {
              text: peer
                ? `**${p2(now.ratio)} against the ${p2(peer.value)} peer median, ${gap(now.ratio, peer.value)}.** The peer figure is for ${peerGroup(peer.source)}; ours is ${now.label}. DI has that one figure and no history for it, so it can’t say whether peers show the same pattern.`
                : 'DI has no peer figure for the net worth ratio on file, so it can’t say how peers are doing.',
              suggestions: ['How far is our net worth ratio from the thresholds?', 'What moved our net worth ratio?'],
            };
          }
          const marks = [floor ? { name: 'Board floor', value: floor.value, source: `${floor.note ?? 'Recorded in DI'}${floor.by ? `, by ${floor.by}` : ''}` } : null, bench.plan ? { name: 'Board plan, 2026', value: bench.plan.value, source: bench.plan.source } : null, bench.peer ? { name: 'Peer median', value: bench.peer.value, source: bench.peer.source } : null, { name: 'CCULR minimum', value: NET_WORTH_FLOORS.cculr, source: 'NCUA, 12 CFR 702' }, { name: 'Well capitalized', value: NET_WORTH_FLOORS.wellCapitalized, source: 'NCUA, 12 CFR 702.102' }].filter((x) => x !== null);
          // Asked about the lines, NCUA's come first.
          if (a.lines) marks.sort((x, y) => x.value - y.value);
          const table = tableOf(`The ratio at ${now.label} against its marks`, ctx.runId, 'networth.target', [{ field: 'mark', headerName: 'Mark', type: 'text' }, { field: 'value', headerName: 'At', type: 'percent' }, { field: 'gap', headerName: 'We are', type: 'text' }, { field: 'room', headerName: 'Room in assets', type: 'text' }, { field: 'source', headerName: 'Source', type: 'text' }], marks.map((m) => ({ mark: m.name, value: m.value, gap: bp(Math.round((now.ratio - m.value) * 100)), room: now.ratio >= m.value ? `${signed(assetRoom(now, m.value))}` : 'Already below', source: m.source })));
          const plan = bench.plan?.value;
          const under = plan !== undefined && now.ratio >= plan ? ` With net worth unchanged, ${money(assetRoom(now, plan))} more in total assets would take it under plan.` : '';
          const cculr = `${gap(now.ratio, NET_WORTH_FLOORS.cculr)} the 9% CCULR minimum`;
          const text = a.lines
            ? [
              `**${gap(now.ratio, NET_WORTH_FLOORS.wellCapitalized).replace(/^./, (c) => c.toUpperCase())} NCUA’s 7% well-capitalized line**, at ${p2(now.ratio)} in ${now.label}.`,
              floor ? `**Board floor:** ${p2(floor.value)}; the ratio is ${gap(now.ratio, floor.value)} it${plan !== undefined ? `, and ${gap(now.ratio, plan)} the ${p2(plan)} plan` : ''}.` : `**Board floor:** no separate board floor on file${plan !== undefined ? `; against the ${p2(plan)} plan it is ${gap(now.ratio, plan)}` : ''}.`,
              `**Risk-based capital:** ${elected ? `not filed, as the 5300 shows the CCULR elected; it is ${cculr}` : `ask “What is our risk-based capital ratio?” for DI’s estimate; it is ${cculr}`}.`,
              `${bench.peer ? `It is ${gap(now.ratio, bench.peer.value)} the ${p2(bench.peer.value)} peer median.` : ''}${under}`.trim(),
            ].filter(Boolean).join('\n\n')
            : `**${p2(now.ratio)} at ${now.label}**: ${standing(now.ratio, plan, bench.peer?.value)}. It is ${gap(now.ratio, NET_WORTH_FLOORS.wellCapitalized)} NCUA’s 7% well-capitalized line and ${cculr}.${floor ? ` It is ${gap(now.ratio, floor.value)} the board’s ${p2(floor.value)} floor.` : ''}${under}`;
          return {
            text,
            blocks: [table],
            suggestions: ['Where is our net worth ratio heading?', 'How can we improve our net worth ratio?'],
          };
        },
      },
      {
        name: 'nw_options',
        description: 'Standard moves that would raise the net worth ratio, each sized in basis points a year ahead and in dollars, with what it costs.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          guard(ctx);
          const { q, now, pace, bench } = await load();
          const all = await options(q);
          if (!all.length || !pace) throw new CoreError('NOT_FOUND', 'DI needs a year’s figures to size options.');
          const ahead = projectNetWorth(now, pace).at(-1)!;
          const [first, second] = all;
          return {
            text: `At the recent pace the ratio reaches **${p2(ahead.ratio)}** by ${ahead.label}${bench.peer && ahead.ratio < bench.peer.value ? `, still under the ${p2(bench.peer.value)} peer median` : ''}. The largest move is to **${first!.name}** (${bp(first!.bp)}, ${worth(first!)})${second ? `, then to ${second.name} (${bp(second.bp)})` : ''}. ${second && first!.unit === 'off the balance sheet' && second.unit === 'off the balance sheet' ? 'Both work by shrinking the balance sheet, not by earning more.' : first!.basis} Effects are DI’s estimates, don’t simply add up, and the board or ALCO decides. Sizes assumed: ${OPTION_SIZES.fewerLossesPct}% fewer loan losses, ${OPTION_SIZES.lessExpensePct}% less operating expense, ${OPTION_SIZES.slowerGrowthPoints} point slower growth.`,
            blocks: [optionsTable(all, ahead.label, ctx.runId)],
            suggestions: [askOption(first!), 'Draft a board note on our net worth ratio'],
          };
        },
      },
      {
        name: 'nw_send',
        description: 'Prepare putting one net worth option on the ALCO agenda, with its size, basis and cost. Returns approval_required.',
        input: z.object({ option: z.enum(['rates', 'borrowings', 'losses', 'expense', 'growth']) }).strict(),
        run: async (a: { option: CapitalOption['key'] }, ctx) => {
          guard(ctx);
          const { q, now } = await load();
          const o = (await options(q)).find((x) => x.key === a.option);
          if (!o) throw new CoreError('INVALID', 'That option isn’t available on today’s figures.');
          const title = `Net worth: ${o.name}`;
          const notes = `For ALCO, from ${ctx.user.name}. ${o.name}: about ${bp(o.bp)} on the net worth ratio a year ahead (${worth(o)}). Ratio ${p2(now.ratio)} at ${now.label}. Basis: ${o.basis} Cost: ${o.cost} DI’s estimate; ALCO decides.`;
          const due = inDays(14);
          return { change: task({ owner: ALCO, title, notes, due }, { summary: `Add to the ALCO agenda: ${o.name}`, label: 'ALCO agenda', after: `${capital1(o.name)}, ${bp(o.bp)} · for ALCO to review by ${shortDay(due)}`, text: `I’ve prepared the item for **ALCO**: ${o.name}, about **${bp(o.bp)}** a year ahead. ${o.cost} The decision stays with ALCO.`, done: `On the ALCO agenda: ${o.name}. “What have we done about our net worth ratio?” shows where it stands.`, risk: 'medium' }) };
        },
        apply: applyTask,
      },
      {
        name: 'nw_note',
        description: 'Prepare a short note on the net worth ratio for the board (and the supervisory committee when named): what moved it, where it stands and is heading, with a stress case, and DI’s recommendation, saved as the requester’s task. DI sends nothing. Returns approval_required.',
        input: z.object({ committee: z.boolean().optional().describe('Set when the supervisory committee is named.') }).strict(),
        run: async (a: { committee?: boolean }, ctx) => {
          guard(ctx);
          const { q, now, bench, pace } = await load();
          const year = q.slice(-5);
          const b = periodBridge(year);
          const plan = bench.plan?.value;
          const base = pace ? projectNetWorth(now, pace, 8) : null;
          const hard = pace ? await stressed(q, STRESS, plan) : null;
          const top = (await options(q)).slice(0, 3);
          const say = base && hard ? advice(q, base, hard.path, plan, bench.peer?.value, top[0]) : null;
          const reader = a.committee ? 'board and supervisory committee' : 'board';
          const tied = Math.abs(now.netWorth - year[0]!.netWorth - year.slice(1).reduce((s, x) => s + (x.flows?.netIncome ?? 0), 0)) < 10_000;
          const thin = plan !== undefined && now.ratio >= plan && now.ratio - plan < THIN_PLAN_MARGIN;
          const words = [
            `At ${now.label}: ${p2(now.ratio)}, ${gap(now.ratio, NET_WORTH_FLOORS.wellCapitalized)} the 7% well-capitalized line.`,
            `${b.change >= 0 ? 'Up' : 'Down'} ${Math.abs(b.change)} bp since ${year[0]!.label}: ${tied ? 'earnings' : 'net worth growth'} ${b.fromNetWorth >= 0 ? 'added' : 'took away'} ${Math.abs(b.fromNetWorth)} bp, asset growth ${b.fromAssets <= 0 ? 'took away' : 'added'} ${Math.abs(b.fromAssets)} bp.`,
            [plan !== undefined ? `${gap(now.ratio, plan)} the ${p2(plan)} plan${thin ? ', a thin margin' : ''}` : '', bench.peer ? `${gap(now.ratio, bench.peer.value)} the ${p2(bench.peer.value)} peer median` : ''].filter(Boolean).join('; ').concat('.'),
            base && hard ? `By ${base[7]!.label}: ${p2(base[7]!.ratio)} at recent pace, ${p2(hard.path[7]!.ratio)} if ${hard.words.replace('loan losses', 'losses')}.` : '',
            say ? `DI’s recommendation: ${say.short}.` : '',
            top.length ? `Options: ${top.map((o) => `${o.name.replace(/^slow asset growth (\d+) point$/, 'slow asset growth by $1 point')} (${bp(o.bp)})`).join('; ')}.` : '',
            'DI estimates; board decides.',
          ].filter(Boolean);
          const peers = bench.peer ? `\n\nPeer median${/NCUA/.test(bench.peer.source) ? ' of' : ':'} ${peerGroup(bench.peer.source)}.` : '';
          const due = inDays(7);
          const preview: Block = { id: newBlockId('nw'), type: 'text', version: '1.0.0', title: `Draft note to the ${reader}, not sent`, provenance: { agent: NET_WORTH_AGENT, runId: ctx.runId, operations: ['networth.note'], sources: [] }, freshness: { kind: 'none' }, data: { markdown: `${words.join('\n\n')}${peers}` } };
          return { change: { ...task({ owner: { userId: ctx.user.id, name: ctx.user.name }, title: `Net worth: review the ${a.committee ? 'board and committee' : 'board'} note`, notes: words.join(' '), due }, { summary: `Save the net worth note to the ${reader} to review`, label: `Task for ${ctx.user.name}`, after: `Review the note · due ${shortDay(due)} · text below`, text: `I’ve drafted the note to the ${reader} shown below, to save as your task. DI sends nothing.`, done: `Saved the note as your task, due ${shortDay(due)}.`, risk: 'low' }), blocks: [preview] } };
        },
        apply: applyTask,
      },
      {
        name: 'nw_actions',
        description: 'What has been put in hand about net worth through DI, with who holds each item and whether it is done.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          guard(ctx);
          const [{ now, before }, found] = await Promise.all([load(), deps.capital.actions()]);
          const since = `The ratio is ${p2(now.ratio)} at ${now.label} (${bp(Math.round((now.ratio - before.ratio) * 100))} on ${before.label}); the next 5300 will show whether it moved.`;
          if (!found.length) return { text: `Nothing about net worth has been put in hand through DI yet. ${since}`, suggestions: ['How can we improve our net worth ratio?'] };
          const open = found.filter((t) => t.status === 'Open').length;
          return {
            text: `**${found.length} ${found.length === 1 ? 'item' : 'items'}** about net worth, ${open} still open. ${since}`,
            blocks: [tableOf('Net worth: what’s in hand', ctx.runId, 'networth.actions', [{ field: 'item', headerName: 'Item', type: 'text' }, { field: 'owner', headerName: 'With', type: 'text' }, { field: 'due', headerName: 'Due', type: 'text' }, { field: 'status', headerName: 'Status', type: 'text' }, { field: 'by', headerName: 'Asked by', type: 'text' }], found.map((t) => ({ item: t.title.replace(/^Net worth: /, ''), owner: t.owner, due: t.due ? shortDay(t.due) : '—', status: t.status, by: t.by })))],
          };
        },
      },
    ],
  };
  const kit: NwKit = {
    guard,
    load: async () => {
      const { pace, ...loaded } = await load();
      if (!pace) throw new CoreError('NOT_FOUND', 'DI needs a year’s income figures for this.');
      return { ...loaded, pace };
    },
    table: tableOf,
    apply: applyTask,
    task: (p, say) => task({ owner: p.owner, title: p.title, notes: p.notes, due: inDays(p.dueInDays) }, say),
  };
  spec.tools.push(...whyTools(deps, kit), ...whatIfTools(deps, kit));
  return spec;
}
