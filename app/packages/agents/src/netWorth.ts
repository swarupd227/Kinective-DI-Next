// Net Worth: the credit union's capital ratio from insight to action. It says what moved the ratio
// (earnings against asset growth), opens either side, looks a year ahead, compares it with the board's
// plan and peers, and sizes standard moves. A move is only ever handed to people: an ALCO item, a
// board note or a task, each on an approval card. DI sizes; the board or ALCO decides.
import { z } from 'zod';
import type { Block, ListBlock } from '@dinext/block-schemas';
import { assetRoom, capitalOptions, CoreError, holdingGrowthPct, NET_WORTH_FLOORS, OPTION_SIZES, periodBridge, projectNetWorth, ratioBridge, recentPace, shortDay, type CapitalOption, type CapitalQuarter, type NetWorthService, type RateCut, type TaskService } from '@dinext/di-core';
import { newBlockId } from './answer.ts';
import { askLink, moduleTable, withRowActions, withTableActions, type ModuleContext, type ModuleSpec } from './moduleAgent.ts';

export const NET_WORTH_AGENT = 'Net Worth';
const NO_ACCESS = 'Net worth planning is for leadership and finance.';
const ALCO = { userId: 'team:alco', name: 'ALCO' };
/** A margin over the plan thinner than this is worth a place on Home, in percentage points. */
const THIN_PLAN_MARGIN = 0.25;

const NW = String.raw`(?:net[ -]worth(?: ratio)?|\bnwr\b)`;
const re = (...parts: string[]) => new RegExp(parts.join('|'), 'i');
const DONE = re(String.raw`\bwhat (?:have we done|is being done|did we do|are we doing)\b[^.?!]*${NW}`, String.raw`${NW} actions?\b[^.?!]*\b(?:so far|status|taken|open)\b`);
// A row's button says “Put “repay borrowings from cash” on the ALCO agenda”; the longer wording works too.
const SEND = /\b(?:add the net worth option to |put [“"](?=lower [a-z ]+ rates|repay borrowings|cut loan losses|trim operating expense|slow asset growth))([a-z0-9 %.-]{4,80}?)[”"]? (?:to|on) the alco agenda\b/i;
const NOTE = re(String.raw`\bdraft (?:a |the )?board note (?:on|about) (?:our |the )?${NW}`);
const OPTIONS = re(String.raw`\b(?:how (?:can|do|could|should|would) (?:we|i)|what (?:can|should) (?:we|i) do|options|levers|actions)\b[^.?!]*${NW}`, String.raw`\b(?:improve|raise|lift|protect|increase|defend|strengthen) (?:our |the )?${NW}`);
const OUTLOOK = re(String.raw`${NW}[^.?!]*\b(?:if|heading|outlook|projected|projection|next year|next (?:four|4) quarters)\b`, String.raw`\bif\b[^.?!]*\b(?:shares?|deposits?|assets?|earnings|net income|roa|return on assets)\b[^.?!]*${NW}`, String.raw`\bwhen (?:would|could|will|does) [^.?!]*${NW}[^.?!]*\b(?:below|under|cross)`);
const TARGET = re(String.raw`${NW}[^.?!]*\b(?:target|plan|peers?|budget|benchmark)\b`, String.raw`\b(?:target|plan|peers?)\b[^.?!]*${NW}`);
const EARNED = /\bwhat earned (?:our )?net worth\b/i;
const GREW = /\bwhat (?:grew|drove|changed) (?:our )?(?:total )?assets?(?: growth)?\b|\btotal assets? growth\b/i;
const MOVED = re(String.raw`\b(?:what|why)\b[^.?!]*${NW}[^.?!]*\b(?:mov|chang|fall|fell|drop|declin|trend|rose|ris|go(?:ing|ne)? (?:up|down)|went|lower|higher|slip)\w*`, String.raw`\bwhat(?: has)? (?:moved|drove|changed|lowered|raised) (?:our |the )?${NW}`,String.raw`\bwhat(?:['’]s| is| has been)? (?:driving|moving|behind) (?:our |the )?${NW}`, String.raw`${NW} (?:drivers?|bridge)\b`, String.raw`\bnet worth and total assets\b`);
const ANY = [DONE, SEND, NOTE, OPTIONS, OUTLOOK, TARGET, EARNED, GREW, MOVED];
/** Odds belong to the simulation, which draws thousands of paths. */
export const NET_WORTH_REQUEST = new RegExp(String.raw`^(?![^]*\b(?:how likely|chance|odds|probability)\b)[^]*(?:${ANY.map((r) => r.source).join('|')})`, 'i');

const money = (n: number) => {
  const a = Math.abs(n);
  const s = a >= 1e9 ? `$${(a / 1e9).toFixed(2)}B` : a >= 1e6 ? `$${(a / 1e6).toFixed(a >= 1e8 ? 1 : 2)}M` : `$${Math.round(a / 1e3).toLocaleString('en-US')}K`;
  return n < 0 ? `−${s}` : s;
};
const signed = (n: number) => `${n >= 0 ? '+' : ''}${money(n)}`;
const bp = (n: number) => `${n > 0 ? '+' : n < 0 ? '−' : ''}${Math.abs(n)} bp`;
const p2 = (n: number) => `${n.toFixed(2)}%`;
const times = (n: number) => `${n >= 0 ? 'grew' : 'shrank'} ${Math.abs(n).toFixed(1)}%`;

const worth = (o: CapitalOption) => `${money(o.dollars)} ${o.unit}`;
const capital1 = (s: string) => `${s.charAt(0).toUpperCase()}${s.slice(1)}`;
/** The peer group and quarter a median stands for, from where it was loaded. */
const peerGroup = (source: string) => source.replace(/^Peer median:\s*/i, '').replace(/ \(illustrative\)$/i, ', illustrative');
const askOption = (o: CapitalOption) => `Put “${o.name}” on the ALCO agenda`;
/** What a what-if said would grow, in the question's own word. */
const growingIn = (text: string) => /\b(share|deposit|asset)s?\b[^.?!]{0,30}?\b(?:grow|rise|increase|fall|drop|shrink)/i.exec(text)?.[1]?.toLowerCase();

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
  /** The work day. */
  today: () => string;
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

  const spec: ModuleSpec = {
    id: 'networth',
    prefix: 'nw',
    agent: NET_WORTH_AGENT,
    request: NET_WORTH_REQUEST,
    shared: NET_WORTH_REQUEST,
    noAccess: NO_ACCESS,
    complete: true,
    sources,
    prompt: ({ tenant, user, title }) => `You are the Net Worth agent inside Kinective Data Intelligence (DI) for ${tenant}. ${user} (${title}) watches the net worth ratio. You never decide: the board or ALCO does.

- nw_drivers: what moved the ratio, quarter by quarter, earnings against asset growth. "Why is it trending lower?"
- nw_earnings (quarter, such as "Q3 2026"): what earned the net worth, line by line against the quarter before.
- nw_assets (quarter): what grew total assets and what funded them.
- nw_outlook (asset_growth_pct, roa_pct, both optional; of: shares, deposits or assets, the word the question used for what grows): where the ratio is heading in a year, and a what-if.
- nw_target: the ratio against the board's plan, peers and NCUA's lines.
- nw_options: standard moves sized in basis points, largest first. "How can we improve it?"
- nw_send (option: rates, borrowings, losses, expense or growth): put an option on the ALCO agenda. Returns approval_required.
- nw_note: draft a board note. Returns approval_required.
- nw_actions: what has been put in hand.
Projections and option sizes are DI's estimates, not forecasts or advice.`,
    plan: (t) => {
      const quarter = /\bQ([1-4]) (20\d{2})\b/i.exec(t);
      const asked = quarter ? { quarter: `Q${quarter[1]} ${quarter[2]}` } : {};
      const m = SEND.exec(t);
      if (m) {
        const said = m[1]!.toLowerCase();
        return { tool: 'nw_send', args: { option: /rate special|growth/.test(said) ? 'growth' : /rates/.test(said) ? 'rates' : /borrow/.test(said) ? 'borrowings' : /loss/.test(said) ? 'losses' : 'expense' } };
      }
      if (DONE.test(t)) return { tool: 'nw_actions', args: {} };
      if (NOTE.test(t)) return { tool: 'nw_note', args: {} };
      if (OPTIONS.test(t)) return { tool: 'nw_options', args: {} };
      if (OUTLOOK.test(t)) {
        const s = scenarioIn(t, { roaPct: Number.NaN, growthPct: Number.NaN });
        const word = growingIn(t);
        return { tool: 'nw_outlook', args: s ? { ...(Number.isNaN(s.growthPct) ? {} : { asset_growth_pct: s.growthPct, ...(word ? { of: `${word}s` } : {}) }), ...(Number.isNaN(s.roaPct) ? {} : { roa_pct: s.roaPct }), ...(/\b(?:earnings|net income)\b/i.test(t) && Number.isNaN(s.roaPct) ? { question: t.slice(0, 200) } : {}) } : {} };
      }
      if (TARGET.test(t)) return { tool: 'nw_target', args: {} };
      if (EARNED.test(t)) return { tool: 'nw_earnings', args: asked };
      if (GREW.test(t)) return { tool: 'nw_assets', args: asked };
      return { tool: 'nw_drivers', args: /\b(?:lower|fall\w*|fell|drop\w*|declin\w*|slipp?\w*|down|trending down)\b/i.test(t) ? { expects: 'lower' } : {} };
    },
    tools: [
      {
        name: 'nw_drivers',
        description: 'What moved the net worth ratio, quarter by quarter: how much came from net worth growth (earnings) and how much asset growth took back, with the plan and peer figures.',
        input: z.object({ expects: z.enum(['lower']).optional().describe('Set when the question assumes the ratio has been falling.') }).strict(),
        run: async (a: { expects?: 'lower' }, ctx) => {
          guard(ctx);
          const { q, now, before, bench, pace } = await load();
          const first = q[0]!;
          const all = periodBridge(q);
          const last = ratioBridge(before, now);
          const earned = q.slice(1).reduce((s, x) => s + (x.flows?.netIncome ?? 0), 0);
          const grew = now.netWorth - first.netWorth;
          const tied = Math.abs(grew - earned) < 10_000;
          const way = (n: number) => (n > 0 ? 'up' : n < 0 ? 'down' : 'unchanged at');
          const table = tableOf('What moved the ratio, quarter by quarter', ctx.runId, 'networth.bridge', [{ field: 'quarter', headerName: 'Quarter', type: 'text' }, { field: 'ratio', headerName: 'Ratio', type: 'percent' }, { field: 'change', headerName: 'Change', type: 'text' }, { field: 'earned', headerName: 'From net worth growth', type: 'text' }, { field: 'assets', headerName: 'From asset growth', type: 'text' }], q.slice(1).map((x, i) => {
            const b = ratioBridge(q[i]!, x);
            return { quarter: x.label, ratio: x.ratio, change: bp(b.change), earned: bp(b.fromNetWorth), assets: bp(b.fromAssets) };
          }));
          // Said first when the question has it the wrong way round, with what would make it so.
          const falls = q.slice(1).filter((x, i) => x.ratio < q[i]!.ratio).map((x) => x.label);
          const notFalling = a.expects === 'lower' && all.change >= 0 && now.ratio >= before.ratio
            ? `**It isn’t trending lower on the filed 5300s**${falls.length ? ` (it dipped in ${falls.join(' and ')})` : ': it hasn’t fallen in any quarter on file'}.${pace ? ` It would start to fall if total assets grew faster than ${holdingGrowthPct(now, pace.roaPct).toFixed(1)}% a year, at the last four quarters’ return on assets (${p2(pace.roaPct)}).` : ''} `
            : '';
          return {
            text: `${notFalling}**The net worth ratio is ${p2(now.ratio)}, ${way(all.change)} ${Math.abs(all.change)} bp since ${first.label}.** Net worth growth ${all.fromNetWorth >= 0 ? 'added' : 'took'} ${Math.abs(all.fromNetWorth)} bp and asset growth ${all.fromAssets <= 0 ? 'took back' : 'added'} ${Math.abs(all.fromAssets)} bp: net worth ${times(all.netWorthGrowthPct)} (${signed(grew)}${tied ? ', all of it net income' : `, against ${money(earned)} of net income`}) while total assets ${times(all.assetGrowthPct)}. In ${now.label} alone it moved ${bp(last.change)}: ${bp(last.fromNetWorth)} from net worth, ${bp(last.fromAssets)} from assets. It is ${standing(now.ratio, bench.plan?.value, bench.peer?.value) || 'above NCUA’s 7% well-capitalized line'}.`,
            blocks: [withRowActions(table, q.slice(1).map((x) => ({ actions: [{ label: 'What earned it?', link: askLink(`What earned our net worth in ${x.label}?`) }, { label: 'What grew?', link: askLink(`What grew our total assets in ${x.label}?`) }] })))],
            suggestions: ['Where is our net worth ratio heading?', 'How can we improve our net worth ratio?'],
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
          if (!now.flows || !before.flows) return { text: `DI has no quarterly income figures to compare ${now.label} with ${before.label}: the year-to-date lines start with the first quarter on file.` };
          const f = now.flows;
          const g = before.flows;
          // A cost's rise lowers net income.
          const lines = [
            { name: 'Interest income', now: f.interestIncome, was: g.interestIncome, sign: 1, act: null },
            { name: 'Dividends and interest paid', now: f.interestCost, was: g.interestCost, sign: -1, act: { label: 'Rates to change', ask: 'Which deposit rates should we change?' } },
            { name: 'Credit loss expense', now: f.creditLoss, was: g.creditLoss, sign: -1, act: { label: 'Late loans', ask: 'Show delinquency 60+ by branch' } },
            { name: 'Other income', now: f.otherIncome, was: g.otherIncome, sign: 1, act: null },
            { name: 'Operating expense', now: f.expense, was: g.expense, sign: -1, act: { label: 'Ask why', ask: `Create a task for Priya Shah to explain the change in operating expense in ${now.label}` } },
            { name: 'Net income', now: f.netIncome, was: g.netIncome, sign: 1, act: null },
          ];
          const effects = lines.slice(0, -1).map((l) => ({ name: `${l.now >= l.was ? 'higher' : 'lower'} ${l.name.toLowerCase()}`, effect: (l.now - l.was) * l.sign })).sort((x, y) => Math.abs(y.effect) - Math.abs(x.effect));
          const diff = f.netIncome - g.netIncome;
          const roa = ((f.netIncome * 4) / ((now.assets + before.assets) / 2)) * 100;
          const table = tableOf(`What earned it: ${now.label} against ${before.label}`, ctx.runId, 'networth.earnings', [{ field: 'line', headerName: 'Line', type: 'text' }, { field: 'now', headerName: now.label, type: 'text' }, { field: 'was', headerName: before.label, type: 'text' }, { field: 'effect', headerName: 'Effect on net income', type: 'text' }], lines.map((l) => ({ line: l.name, now: money(l.now), was: money(l.was), effect: signed((l.now - l.was) * l.sign) })));
          return {
            text: `**${now.label} earned ${money(f.netIncome)}, ${diff >= 0 ? 'up' : 'down'} ${money(Math.abs(diff))} on ${before.label}**, a return on assets of ${p2(roa)}, that quarter’s alone at an annual rate. The largest moves: ${effects.slice(0, 3).map((e) => `${e.name} ${e.effect >= 0 ? 'added' : 'took'} ${money(Math.abs(e.effect))}`).join('; ')}.`,
            blocks: [withRowActions(table, lines.map((l) => (l.act ? { actions: [{ label: l.act.label, link: askLink(l.act.ask) }] } : undefined)))],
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
        description: 'Where the net worth ratio is heading over four quarters at the recent pace, the asset growth that would hold it level, and a what-if for asset growth or return on assets.',
        input: z.object({ asset_growth_pct: z.number().min(-30).max(60).optional(), roa_pct: z.number().min(-3).max(5).optional(), of: z.enum(['shares', 'deposits', 'assets']).optional(), question: z.string().max(200).optional() }).strict(),
        run: async (a: { asset_growth_pct?: number; roa_pct?: number; of?: 'shares' | 'deposits' | 'assets'; question?: string }, ctx) => {
          guard(ctx);
          const { now, bench, pace } = await load();
          if (!pace) throw new CoreError('NOT_FOUND', 'DI needs a year’s income figures to project the ratio.');
          const asked = a.question ? scenarioIn(a.question, pace) : null;
          const growth = a.asset_growth_pct ?? asked?.growthPct;
          const roa = a.roa_pct ?? asked?.roaPct;
          const what = (growth !== undefined && growth !== pace.growthPct) || (roa !== undefined && roa !== pace.roaPct);
          const base = projectNetWorth(now, pace);
          const scenario = what ? projectNetWorth(now, { growthPct: growth ?? pace.growthPct, roaPct: roa ?? pace.roaPct }) : null;
          const path = scenario ?? base;
          const plan = bench.plan?.value;
          const end = path.at(-1)!;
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
          const table = tableOf('The next four quarters', ctx.runId, 'networth.outlook', [{ field: 'quarter', headerName: 'Quarter', type: 'text' }, { field: 'base', headerName: 'At recent pace', type: 'percent' }, ...(scenario ? [{ field: 'scenario', headerName: named, type: 'percent' as const }] : []), { field: 'assets', headerName: scenario ? `Assets, ${named}` : 'Total assets', type: 'text' }], path.map((x, i) => ({ quarter: x.label, base: base[i]!.ratio, ...(scenario ? { scenario: x.ratio } : {}), assets: money(x.assets) })));
          return {
            text: `${how}, the ratio goes from ${p2(now.ratio)} to **${p2(end.ratio)}** by ${end.label}${what ? `, against ${p2(base.at(-1)!.ratio)} at the recent pace` : ''}. ${crossed.length ? `It would fall ${crossed.join(' and ')}. ` : plan !== undefined && end.ratio >= plan ? `It stays above the board’s ${p2(plan)} plan. ` : ''}At that return it would stop rising if assets grew faster than **${holds.toFixed(1)}% a year**.${room !== null && room > 0 && !what ? ` Next quarter, assets could grow ${money(room)} before it dropped under plan.` : ''} DI’s projection, not a forecast: it keeps the rate of return steady.`,
            blocks: [table],
            suggestions: what ? ['How can we improve our net worth ratio?', 'Where is our net worth ratio heading?'] : [`What happens to our net worth ratio if assets grow ${Math.ceil(holds) + 3}% a year?`, 'How can we improve our net worth ratio?'],
          };
        },
      },
      {
        name: 'nw_target',
        description: 'The net worth ratio against the board’s plan, the peer median and NCUA’s lines, with the room to each in assets.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          guard(ctx);
          const { now, bench } = await load();
          const marks = [bench.plan ? { name: 'Board plan, 2026', value: bench.plan.value, source: bench.plan.source } : null, bench.peer ? { name: 'Peer median', value: bench.peer.value, source: bench.peer.source } : null, { name: 'CCULR minimum', value: NET_WORTH_FLOORS.cculr, source: 'NCUA, 12 CFR 702' }, { name: 'Well capitalized', value: NET_WORTH_FLOORS.wellCapitalized, source: 'NCUA, 12 CFR 702.102' }].filter((x) => x !== null);
          const table = tableOf(`The ratio at ${now.label} against its marks`, ctx.runId, 'networth.target', [{ field: 'mark', headerName: 'Mark', type: 'text' }, { field: 'value', headerName: 'At', type: 'percent' }, { field: 'gap', headerName: 'We are', type: 'text' }, { field: 'room', headerName: 'Room in assets', type: 'text' }, { field: 'source', headerName: 'Source', type: 'text' }], marks.map((m) => ({ mark: m.name, value: m.value, gap: bp(Math.round((now.ratio - m.value) * 100)), room: now.ratio >= m.value ? `${signed(assetRoom(now, m.value))}` : 'Already below', source: m.source })));
          const plan = bench.plan?.value;
          return {
            text: `**${p2(now.ratio)} at ${now.label}**: ${standing(now.ratio, plan, bench.peer?.value)}. It is far above NCUA’s 7% well-capitalized line and the 9% the CCULR needs.${plan !== undefined && now.ratio >= plan ? ` With net worth unchanged, ${money(assetRoom(now, plan))} more in total assets would take it under plan.` : ''}`,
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
          const table = tableOf(`Options, sized for ${ahead.label}`, ctx.runId, 'networth.options', [{ field: 'option', headerName: 'Option', type: 'text' }, { field: 'effect', headerName: 'Ratio effect', type: 'text' }, { field: 'cost', headerName: 'What it costs', type: 'text' }], all.map((o) => ({ option: `${capital1(o.name)}: ${worth(o)}`, effect: bp(o.bp), cost: o.cost })));
          const acted = withRowActions(table, all.map((o) => ({ actions: [{ label: 'Add to ALCO', link: askLink(askOption(o)) }] })));
          return {
            text: `At the recent pace the ratio reaches **${p2(ahead.ratio)}** by ${ahead.label}${bench.peer && ahead.ratio < bench.peer.value ? `, still under the ${p2(bench.peer.value)} peer median` : ''}. The largest move is to **${first!.name}** (${bp(first!.bp)}, ${worth(first!)})${second ? `, then to ${second.name} (${bp(second.bp)})` : ''}. ${second && first!.unit === 'off the balance sheet' && second.unit === 'off the balance sheet' ? 'Both work by shrinking the balance sheet, not by earning more.' : first!.basis} Effects are DI’s estimates, don’t simply add up, and the board or ALCO decides. Sizes assumed: ${OPTION_SIZES.fewerLossesPct}% fewer loan losses, ${OPTION_SIZES.lessExpensePct}% less operating expense, ${OPTION_SIZES.slowerGrowthPoints} point slower growth.`,
            blocks: [withTableActions(acted, [{ label: 'Draft a board note', ask: 'Draft a board note on our net worth ratio' }])],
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
        description: 'Prepare a short board note on the net worth ratio: what moved it, where it is heading and the options, saved as the requester’s task. DI sends nothing. Returns approval_required.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          guard(ctx);
          const { q, now, bench, pace } = await load();
          const b = periodBridge(q);
          const ahead = pace ? projectNetWorth(now, pace).at(-1)! : null;
          const top = (await options(q)).slice(0, 3);
          const words = [
            `At ${now.label} the ratio is ${p2(now.ratio)}, ${b.change >= 0 ? 'up' : 'down'} ${Math.abs(b.change)} bp since ${q[0]!.label}: net worth growth ${bp(b.fromNetWorth)}, asset growth ${bp(b.fromAssets)}.`,
            `It is ${standing(now.ratio, bench.plan?.value, bench.peer?.value, bench.peer ? peerGroup(bench.peer.source) : undefined)}.`,
            ahead && pace ? `At the recent pace it reaches ${p2(ahead.ratio)} by ${ahead.label}, and would stop rising if assets grew faster than ${holdingGrowthPct(now, pace.roaPct).toFixed(1)}% a year.` : '',
            top.length ? `Options for ALCO: ${top.map((o) => `${o.name} (${bp(o.bp)})`).join('; ')}.` : '',
            'Projections and option sizes are DI’s estimates.',
          ].filter(Boolean);
          const text = words.join('\n\n');
          const due = inDays(7);
          const preview: Block = { id: newBlockId('nw'), type: 'text', version: '1.0.0', title: 'Draft board note, not sent', provenance: { agent: NET_WORTH_AGENT, runId: ctx.runId, operations: ['networth.note'], sources: [] }, freshness: { kind: 'none' }, data: { markdown: text } };
          return { change: { ...task({ owner: { userId: ctx.user.id, name: ctx.user.name }, title: 'Net worth: review the board note', notes: words.join(' '), due }, { summary: 'Save the net worth board note to review', label: `Task for ${ctx.user.name}`, after: `Review the board note · due ${shortDay(due)} · text below`, text: 'I’ve drafted the board note shown below, to save as your task. DI sends nothing.', done: `Saved the board note as your task, due ${shortDay(due)}.`, risk: 'low' }), blocks: [preview] } };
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
  return spec;
}
