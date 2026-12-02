// What a CEO might do about a net worth ratio, sized before anyone decides: certificate rates, costly
// money left to run off, a loan sale, loan and deposit pricing, spending, the budget's growth target and
// the board's floor. DI sizes each on stated assumptions; a move only ever goes to people, on a card.
import { z } from 'zod';
import { certificateMove, CoreError, loanRepricing, loanSale, moveEffect, projectNetWorth, type NetWorthDrillService, type NetWorthService, type RateCut } from '@dinext/di-core';
import { askLink, withRowActions, withTableActions, type ModuleContext, type ModuleTool, type ModuleView } from './moduleAgent.ts';
import { bp, col, FROM, gap, money, p1, p2, signed, type NwKit, type Scorecard } from './netWorthKit.ts';
import { DISCRETIONARY } from './netWorthWhy.ts';

/** The sizes a what-if starts from when the question gives none. */
export const WHAT_IF = { cutBp: 25, leavePct: 5, amount: 50e6, runoff: 25e6, pricePct: 100, raiseBp: 25 };
/** Asset growth rates a target is compared at, beside the recent pace and the plan. */
const TARGETS = [2, 6];
const NEXT_YEAR = 2027;

export const Move = z.object({
  move: z.enum(['certificates', 'runoff', 'loan_sale', 'loan_rates', 'deposit_rate', 'spending']),
  category: z.string().min(3).max(30).optional(),
  cut_bp: z.number().int().min(1).max(300).optional(),
  leave_pct: z.number().min(0).max(100).optional(),
  amount: z.number().positive().max(1e10).optional(),
  price: z.number().min(50).max(120).optional(),
  raise_bp: z.number().int().min(1).max(300).optional(),
}).strict();
export type Move = z.infer<typeof Move>;

export interface WhatIfDeps {
  capital: NetWorthService;
  drill?: NetWorthDrillService;
  /** The deposit rate cuts the beta analysis offers, largest first. */
  depositMoves?: () => Promise<RateCut[]>;
  /** A budget year's targets, as drafted or approved. */
  budgetLines?: (year: number) => Promise<{ metric: string; value: number; status: string }[]>;
  /** The scorecard, for the margin against its plan and trend. */
  scorecard?: Scorecard;
}

const millions = (v: number) => `$${(v / 1e6).toFixed(1)}M`;
/** Said when more money would leave than there is cash to pay it with. */
const short = (leaving: number, cash: number) => (leaving > cash ? ` That is more than the ${money(cash)} of cash on hand, so it would need other funding.` : '');

/** A move in the words its card and its ALCO item carry. */
export function moveName(m: Move) {
  switch (m.move) {
    case 'certificates':
      return `lower certificate rates ${m.cut_bp ?? WHAT_IF.cutBp} bp with ${m.leave_pct ?? WHAT_IF.leavePct}% leaving`;
    case 'runoff':
      return `let ${millions(m.amount ?? WHAT_IF.runoff)} of certificates leave`;
    case 'loan_sale':
      return `sell ${millions(m.amount ?? WHAT_IF.amount)} of loans at ${m.price ?? WHAT_IF.pricePct}`;
    case 'loan_rates':
      return `price new loans ${m.raise_bp ?? WHAT_IF.raiseBp} bp higher`;
    case 'deposit_rate':
      return `lower ${(m.category ?? '').toLowerCase()} rates ${m.cut_bp ?? WHAT_IF.cutBp} bp`;
    case 'spending':
      return 'bring discretionary spending back to budget';
  }
}

/** The move a card's words name, or null. */
export function moveFrom(name: string): Move | null {
  let m = /^lower certificate rates (\d+) bp with (\d+(?:\.\d+)?)% leaving$/i.exec(name);
  if (m) return { move: 'certificates', cut_bp: Number(m[1]), leave_pct: Number(m[2]) };
  m = /^let \$(\d+(?:\.\d+)?)M of certificates leave$/i.exec(name);
  if (m) return { move: 'runoff', amount: Number(m[1]) * 1e6 };
  m = /^sell \$(\d+(?:\.\d+)?)M of loans at (\d+(?:\.\d+)?)$/i.exec(name);
  if (m) return { move: 'loan_sale', amount: Number(m[1]) * 1e6, price: Number(m[2]) };
  m = /^price new loans (\d+) bp higher$/i.exec(name);
  if (m) return { move: 'loan_rates', raise_bp: Number(m[1]) };
  m = /^lower ([a-z ]{3,30}) rates (\d+) bp$/i.exec(name);
  if (m) return { move: 'deposit_rate', category: m[1]!.toLowerCase(), cut_bp: Number(m[2]) };
  return /^bring discretionary spending back to budget$/i.test(name) ? { move: 'spending' } : null;
}

/** Spending is management's; the rest go to ALCO. */
const agendaOf = (m: Move) => (m.move === 'spending' ? 'management' : 'ALCO');
const onAgenda = (m: Move) => `Put the net worth what-if “${moveName(m)}” on the ${agendaOf(m)} agenda`;

export function whatIfTools(deps: WhatIfDeps, kit: NwKit): ModuleTool[] {
  const open = async (ctx: ModuleContext) => {
    kit.guard(ctx);
    if (!deps.drill) throw new CoreError('NOT_FOUND', 'DI doesn’t hold the account and ledger detail for this yet.');
    const loaded = await kit.load();
    return { ...loaded, d: deps.drill };
  };
  type Open = Awaited<ReturnType<typeof open>>;
  /** What the book's balances earned or cost in the latest quarter, at an annual rate, in percent. */
  const rates = async ({ now, before, d }: Open) => {
    const lines = await d.ledger(['4010', '4060', '5100'], now.end);
    const of = (gl: string, a: number, b: number) => {
      const earned = lines.find((l) => l.gl === gl)?.now ?? 0;
      return a + b ? ((earned * 4) / ((a + b) / 2)) * 100 : 0;
    };
    const book = await d.certificateBook();
    // Where the ledger's figure for borrowings isn't usable, they are taken to cost what certificates do.
    const owed = of('5100', now.borrowings, before.borrowings);
    return { loans: of('4010', now.loans, before.loans), cash: of('4060', now.cash, before.cash), borrowing: owed > 0 ? owed : book.ratePct, assumed: !(owed > 0), certificates: book.ratePct };
  };

  /** One move, worked: its headline, a table of the cases around it and what DI assumed. */
  const work = async (m: Move, ctx: ModuleContext, o: Open): Promise<{ text: string; effect: string; table: ReturnType<NwKit['table']> }> => {
    const { q, now, pace, d } = o;
    const ahead = projectNetWorth(now, pace).at(-1)!;
    const by = `by ${ahead.label}`;
    if (m.move === 'certificates' || m.move === 'runoff') {
      const r = await rates(o);
      const due = (await d.maturities(now.end)).map((x) => x.balance);
      const year = due.reduce((s, v) => s + v, 0);
      if (m.move === 'certificates') {
        const cut = m.cut_bp ?? WHAT_IF.cutBp;
        const asked = m.leave_pct ?? WHAT_IF.leavePct;
        const cases = [...new Set([0, asked, Math.min(100, asked * 2)])].sort((a, b) => a - b).map((leave) => {
          const x = certificateMove(due, { cutBp: cut, leavePct: leave, ratePct: r.certificates, cashYieldPct: r.cash });
          return { leave, ...x, e: moveEffect(q, pace, x.income, x.gone) };
        });
        const main = cases.find((c) => c.leave === asked)!;
        const slower = (main.gone / now.shares) * 100;
        return {
          effect: `${bp(main.e.bp)} ${by}`,
          text: `**Lowering certificate rates ${cut} bp as they renew, with ${asked}% of the maturing money leaving, moves the ratio ${bp(main.e.bp)} ${by}:** about ${money(main.income)} more income in the year, and deposits ${money(main.gone)} lower (${p1(slower)} less share growth).\n\n${money(year)} of certificates mature in the four quarters. DI assumes money that leaves is paid from cash earning ${p2(r.cash)} against the ${p2(r.certificates)} certificates cost; how many would leave is your assumption, not DI’s forecast.${short(main.gone, now.cash)}`,
          table: kit.table(`Certificate rates ${cut} bp lower, ${by}`, ctx.runId, 'networth.certificates', [col('leave', 'Share leaving'), col('income', 'Income in the year'), col('off', 'Deposits lower'), col('effect', 'Ratio effect')], cases.map((c) => ({ leave: `${c.leave}% leave`, income: signed(c.income), off: c.gone ? money(c.gone) : 'No change', effect: bp(c.e.bp) }))),
        };
      }
      const amount = Math.min(m.amount ?? WHAT_IF.runoff, due.reduce((s, v) => s + v, 0));
      const spread = (r.certificates - r.cash) / 100;
      // Leaving evenly through the year: half a year's saving.
      const size = (a: number) => moveEffect(q, pace, (a * spread) / 2, a);
      const repay = Math.min(now.borrowings, now.cash);
      const repaid = moveEffect(q, pace, (repay * (r.borrowing - r.cash)) / 100, repay);
      const e = size(amount);
      return {
        effect: `${bp(e.bp)} ${by}`,
        text: `**Letting ${money(amount)} of certificates leave as they mature moves the ratio ${bp(e.bp)} ${by}**, mostly by shrinking assets; repaying the ${money(repay)} of borrowings from cash moves it ${bp(repaid.bp)}.\n\n${m.amount === undefined ? `${money(amount)} is DI’s example: say another amount to size it. ` : ''}Borrowings are the wholesale funding DI sees; it doesn’t mark brokered or other high-cost deposits apart from certificates. DI assumes the money leaves evenly through the year and is paid from cash (${p2(r.cash)} earned against ${p2(r.certificates)} paid on certificates), and that borrowings cost ${p2(r.borrowing)}${r.assumed ? ', the same as certificates' : ''}. Both use cash: check liquidity first.${short(amount, now.cash)} These count the interest saved and the cash income given up; the options list sizes a repayment on the smaller balance sheet alone, so its figure differs slightly.`,
        table: kit.table(`Letting costly money run off, ${by}`, ctx.runId, 'networth.runoff', [col('what', 'What leaves'), col('off', 'Off the balance sheet'), col('cost', 'Rate'), col('effect', 'Ratio effect')], [
          { what: 'Certificates, as they mature', off: money(amount), cost: `${p2(r.certificates)} average paid`, effect: bp(e.bp) },
          { what: 'Borrowings, repaid from cash', off: money(repay), cost: `${p2(r.borrowing)} ${r.assumed ? 'assumed' : 'per the ledger'}`, effect: bp(repaid.bp) },
        ]),
      };
    }
    if (m.move === 'loan_sale') {
      const r = await rates(o);
      const amount = Math.min(m.amount ?? WHAT_IF.amount, now.loans);
      const price = m.price ?? WHAT_IF.pricePct;
      const sell = (pct: number) => loanSale(amount, { pricePct: pct, loanYieldPct: r.loans, cashYieldPct: r.cash, borrowings: now.borrowings, borrowingRatePct: r.borrowing, depositRatePct: r.certificates });
      const s = sell(price);
      const kept = moveEffect(q, pace, s.kept.income, s.kept.assetsOff);
      const paid = moveEffect(q, pace, s.paidOut.income, s.paidOut.assetsOff);
      const point = moveEffect(q, pace, sell(price - 1).paidOut.income, sell(price - 1).paidOut.assetsOff).bp - paid.bp;
      return {
        effect: `${bp(paid.bp)} ${by} if the cash pays off funding, ${bp(kept.bp)} if kept`,
        text: `**Selling ${money(amount)} of loans at ${price} moves the ratio ${bp(paid.bp)} ${by} if the cash repays borrowings and lets certificates go, and ${bp(kept.bp)} if it is kept as cash.**\n\nPaying it out repays ${money(s.repaid)} of borrowings and lets ${money(s.rest)} of certificates go. The loans earned ${p2(r.loans)} and borrowings cost ${p2(r.borrowing)}; each point below ${price} costs about ${Math.abs(point)} bp. ${s.gain === 0 ? 'At 100 there is no gain or loss on the sale' : `The sale books a ${s.gain > 0 ? 'gain' : 'loss'} of ${money(Math.abs(s.gain))}`}.${m.price === undefined ? ' DI has no buyer’s price: say one, as in “sell $50M of loans at 98”.' : ' The price is yours: DI has no buyer’s price.'}`,
        table: kit.table(`Selling ${money(amount)} of loans at ${price}, ${by}`, ctx.runId, 'networth.loansale', [col('use', 'The cash'), col('income', 'Income in the year'), col('off', 'Assets lower'), col('effect', 'Ratio effect')], [
          { use: 'Repays borrowings, then certificates go', income: signed(s.paidOut.income), off: money(s.paidOut.assetsOff), effect: bp(paid.bp) },
          { use: 'Kept as cash', income: signed(s.kept.income), off: s.kept.assetsOff ? money(s.kept.assetsOff) : 'No change', effect: bp(kept.bp) },
        ]),
      };
    }
    if (m.move === 'deposit_rate') {
      const offered = deps.depositMoves ? await deps.depositMoves().catch(() => []) : [];
      const c = offered.find((x) => x.category.toLowerCase() === m.category?.toLowerCase());
      if (!c) throw new CoreError('NOT_FOUND', `DI’s deposit analysis offers no rate change for ${m.category ?? 'that product'}.`);
      const cut = m.cut_bp ?? c.cutBp;
      const income = (c.niiGain * cut) / c.cutBp;
      const e = moveEffect(q, pace, income, 0);
      return {
        effect: `${bp(e.bp)} ${by}`,
        text: `**Lowering ${c.category.toLowerCase()} rates ${cut} bp is worth about ${money(income)} a year, ${bp(e.bp)} on the ratio ${by}.** It stops paying if more than ${c.breakEvenPct}% of those balances leave.`,
        table: kit.table(`Lower ${c.category.toLowerCase()} rates ${cut} bp, ${by}`, ctx.runId, 'networth.depositrate', [col('name', 'Change'), col('income', 'Income a year'), col('effect', 'Ratio effect')], [{ name: `${c.category} ${cut} bp lower`, income: signed(income), effect: bp(e.bp) }]),
      };
    }
    if (m.move === 'loan_rates') {
      const lending = await d.newLending(now.end);
      const raise = m.raise_bp ?? WHAT_IF.raiseBp;
      const cases = [...new Set([raise, raise * 2])].map((r) => ({ r, income: loanRepricing(lending, r), e: moveEffect(q, pace, loanRepricing(lending, r), 0) }));
      const main = cases[0]!;
      return {
        effect: `${bp(main.e.bp)} ${by}`,
        text: `**Pricing new loans ${raise} bp higher adds about ${money(main.income)} in the first year, ${bp(main.e.bp)} on the ratio ${by}.** It assumes the same ${money(lending)} of new lending as the last twelve months; higher rates may win fewer loans, which DI doesn’t estimate.`,
        table: kit.table(`New loans priced higher, ${by}`, ctx.runId, 'networth.loanrates', [col('rise', 'Rise'), col('income', 'First-year income'), col('effect', 'Ratio effect')], cases.map((c) => ({ rise: `${c.r} bp`, income: signed(c.income), effect: bp(c.e.bp) }))),
      };
    }
    const lines = await d.ledger(DISCRETIONARY, now.end);
    const over = lines.filter((l) => l.ytd > l.budget);
    const back = (over.reduce((s, l) => s + l.ytd - l.budget, 0) * 12) / Number(now.end.slice(5, 7));
    const e = moveEffect(q, pace, back, 0);
    return {
      effect: `${bp(e.bp)} ${by}`,
      text: `**Bringing discretionary spending back to budget is worth about ${money(back)} a year, ${bp(e.bp)} on the ratio ${by}.**`,
      table: kit.table('Over budget, year to date', ctx.runId, 'networth.spending', [col('line', 'Line'), col('gap', 'Over budget')], over.map((l) => ({ line: l.name, gap: money(l.ytd - l.budget) }))),
    };
  };

  /** Where each move's figures come from. */
  const behind: Record<Move['move'], ModuleView['sources']> = {
    certificates: [FROM.accounts, FROM.ledger, FROM.report],
    runoff: [FROM.accounts, FROM.ledger, FROM.report],
    loan_sale: [FROM.ledger, FROM.accounts, FROM.report],
    loan_rates: [FROM.loans, FROM.report],
    deposit_rate: [FROM.rates, FROM.report],
    spending: [FROM.ledger, FROM.report],
  };

  const view = async (m: Move, ctx: ModuleContext): Promise<ModuleView> => {
    const o = await open(ctx);
    const w = await work(m, ctx, o);
    return { text: `${w.text}\n\nDI’s estimate; ALCO and the board decide.`, blocks: [withTableActions(w.table, [{ label: m.move === 'spending' ? 'Take to management' : 'Add to ALCO', ask: onAgenda(m) }])], suggestions: ['How can we improve our net worth ratio?', 'Where is our net worth ratio heading?'], sources: behind[m.move] };
  };

  return [
    {
      name: 'nw_whatif',
      description: 'Size one move’s effect on the net worth ratio a year ahead: lower certificate renewal rates (cut_bp, leave_pct), let certificates or borrowings run off (amount), sell loans (amount, price), or price new loans higher (raise_bp).',
      input: Move,
      run: async (m: Move, ctx) => view(m, ctx),
    },
    {
      name: 'nw_agenda',
      description: 'Prepare putting a sized what-if on the ALCO agenda. Returns approval_required.',
      input: Move,
      run: async (m: Move, ctx) => {
        const o = await open(ctx);
        const w = await work(m, ctx, o);
        const name = moveName(m);
        const to = agendaOf(m);
        const who = to === 'ALCO' ? 'ALCO' : 'Management';
        const notes = `For ${to}, from ${ctx.user.name}. ${name}: ${w.effect}. Ratio ${p2(o.now.ratio)} at ${o.now.label}. DI’s estimate on stated assumptions; ${to} decides.`;
        return { change: kit.task({ owner: { userId: `team:${to.toLowerCase()}`, name: who }, title: `Net worth: ${name}`, notes, dueInDays: 14 }, { summary: `Add to the ${to} agenda: ${name}`, label: `${who} agenda`, after: `${name}, ${w.effect}`, text: `I’ve prepared the item for **${to}**: ${name}, ${w.effect}. The decision stays with ${to}.`, done: `On the ${to} agenda: ${name}.`, risk: 'medium' }) };
      },
      apply: kit.apply,
    },
    {
      name: 'nw_reprice',
      description: 'Repricing to protect the margin: the deposit rate changes the beta analysis offers and new loans priced higher, each sized on the net worth ratio.',
      input: z.object({}).strict(),
      run: async (_: unknown, ctx) => {
        const { q, now, pace, d } = await open(ctx);
        const cuts = deps.depositMoves ? (await deps.depositMoves().catch(() => [])).filter((c) => c.niiGain > 0).slice(0, 3) : [];
        const lending = await d.newLending(now.end);
        const raise = loanRepricing(lending, WHAT_IF.raiseBp);
        const loanMove: Move = { move: 'loan_rates', raise_bp: WHAT_IF.raiseBp };
        const found = [
          ...cuts.map((c) => ({ side: 'Deposits', name: `Lower ${c.category.toLowerCase()} rates ${c.cutBp} bp`, income: c.niiGain, risk: `Stops paying if more than ${c.breakEvenPct}% leaves`, move: { move: 'deposit_rate', category: c.category.toLowerCase(), cut_bp: c.cutBp } as Move })),
          { side: 'Loans', name: `Price new loans ${WHAT_IF.raiseBp} bp higher`, income: raise, risk: 'May win fewer loans', move: loanMove },
        ].map((x) => ({ ...x, e: moveEffect(q, pace, x.income, 0) })).sort((a, b) => b.income - a.income);
        const nim = deps.scorecard ? (await deps.scorecard().catch(() => [])).find((r) => r.key === 'net_interest_margin') : undefined;
        let margin = '';
        if (nim && nim.actual !== null) {
          const [yearAgo, last] = [nim.trend[0], nim.trend.at(-2)];
          const since = (then: number | null | undefined, when: string) => (then === null || then === undefined ? '' : `${Math.abs(nim.actual! - then) < 0.005 ? 'unchanged' : `${nim.actual! > then ? 'up' : 'down'} ${Math.round(Math.abs(nim.actual! - then) * 100)} bp`} ${when}`);
          margin = `**The net interest margin is ${p2(nim.actual)}${nim.plan !== null ? `, ${gap(nim.actual, nim.plan)} the ${p2(nim.plan)} plan` : ''}**${[since(last, 'on the quarter'), since(yearAgo, 'on a year ago')].filter(Boolean).length ? `: ${[since(last, 'on the quarter'), since(yearAgo, 'on a year ago')].filter(Boolean).join(' and ')}` : ''}.`;
        }
        const table = kit.table('Repricing, a year ahead', ctx.runId, 'networth.reprice', [col('name', 'Change'), col('side', 'Side'), col('income', 'Income a year'), col('effect', 'Ratio effect'), col('risk', 'Watch')], found.map((x) => ({ name: x.name, side: x.side, income: signed(x.income), effect: bp(x.e.bp), risk: x.risk })));
        const best = found[0]!;
        return {
          text: [
            margin,
            `${margin ? 'The' : '**The'} largest move is to ${best.name.toLowerCase()}: about ${money(best.income)} a year, ${bp(best.e.bp)} on the ratio.${margin ? '' : '**'}`,
            `The deposit figures compare what each product pays now with what it has tended to pay as market rates moved. The loan figure assumes last year’s ${money(lending)} of new lending; variable-rate loans move with the market and aren’t a choice here. DI’s estimate; ALCO decides.`,
          ].filter(Boolean).join('\n\n'),
          blocks: [withRowActions(table, found.map((x) => ({ actions: [{ label: 'Add to ALCO', link: askLink(onAgenda(x.move)) }] })))],
          suggestions: ['What would lowering certificate rates do to our net worth ratio?', 'How can we improve our net worth ratio?'],
          sources: [FROM.rates, FROM.loans, FROM.report],
        };
      },
    },
    {
      name: 'nw_growth',
      description: 'What the budget’s asset growth target would do to the net worth ratio a year ahead, at several rates, with next year’s drafted share growth target.',
      input: z.object({}).strict(),
      run: async (_: unknown, ctx) => {
        kit.guard(ctx);
        const { now, bench, pace } = await kit.load();
        const draft = deps.budgetLines ? (await deps.budgetLines(NEXT_YEAR).catch(() => [])).find((l) => l.metric === 'deposit_growth') : undefined;
        const planned = deps.budgetLines ? (await deps.budgetLines(NEXT_YEAR - 1).catch(() => [])).find((l) => l.metric === 'deposit_growth') : undefined;
        const at = (growthPct: number) => projectNetWorth(now, { ...pace, growthPct }).at(-1)!;
        const cases = [
          ...TARGETS.map((g) => ({ name: `${g}%`, g })),
          { name: `${p1(pace.growthPct)}, the recent pace`, g: pace.growthPct },
          ...(planned ? [{ name: `${p1(planned.value)}, this year’s share growth plan`, g: planned.value }] : []),
          ...(draft ? [{ name: `${p1(draft.value)}, ${NEXT_YEAR} share growth ${draft.status.toLowerCase()}`, g: draft.value }] : []),
        ].sort((a, b) => a.g - b.g);
        const base = at(pace.growthPct);
        const point = Math.round((at(pace.growthPct - 1).ratio - base.ratio) * 100);
        const plan = bench.plan?.value;
        const lower = Math.max(0, Math.floor(pace.growthPct));
        const ask = `In the ${NEXT_YEAR} budget, set the share growth target to ${lower}%`;
        const table = kit.table(`The ratio at ${base.label} by asset growth`, ctx.runId, 'networth.growth', [col('growth', 'Asset growth'), col('ratio', 'Ratio'), col('plan', 'Against plan')], cases.map((c) => ({ growth: c.name, ratio: p2(at(c.g).ratio), plan: plan !== undefined ? bp(Math.round((at(c.g).ratio - plan) * 100)) : '—' })));
        return {
          text: [
            `**Each point less asset growth adds about ${Math.abs(point)} bp to the ratio a year ahead.** At the recent ${p1(pace.growthPct)} it reaches ${p2(base.ratio)} by ${base.label}${plan !== undefined && base.ratio >= plan ? `, already above the ${p2(plan)} plan, so the ratio alone doesn’t call for a lower target` : ''}.`,
            `The budget targets share growth, not total assets; DI assumes assets grow with shares. ${draft ? `The ${NEXT_YEAR} ${draft.status.toLowerCase()} has ${p1(draft.value)}.` : `The ${NEXT_YEAR} target isn’t drafted yet.`} A lower target means paying less to bring money in. The target is the budget’s to set.`,
          ].join('\n\n'),
          // Offered only when the ratio is under plan: otherwise the button would argue with the answer.
          blocks: [ctx.modules.includes('budget') && plan !== undefined && base.ratio < plan ? withTableActions(table, [{ label: `Target ${lower}% in ${NEXT_YEAR}`, ask }]) : table],
          suggestions: ['What would lowering certificate rates do to our net worth ratio?', 'Where is our net worth ratio heading?'],
          sources: [FROM.report, FROM.plan],
        };
      },
    },
    {
      name: 'nw_floor',
      description: 'Prepare recording the board’s own floor for the net worth ratio, as the board adopted it. DI measures against it; it doesn’t decide it. Returns approval_required.',
      input: z.object({ value: z.number().min(7).max(15) }).strict(),
      run: async (a: { value: number }, ctx) => {
        kit.guard(ctx);
        const [{ now }, floor] = await Promise.all([kit.load(), deps.capital.boardFloor()]);
        const value = Math.round(a.value * 100) / 100;
        return { change: { summary: `Record the board’s net worth floor: ${p2(value)}`, changes: [{ label: 'Board net worth floor', before: floor ? p2(floor.value) : 'Not recorded', after: p2(value) }], text: `I’ve prepared a record of the board’s **${p2(value)}** net worth floor. At ${now.label} the ratio is ${p2(now.ratio)}. Record only a floor the board has adopted.`, done: `Recorded the board’s net worth floor, ${p2(value)}. DI now measures the ratio against it.`, risk: 'medium' as const, apply: { value } } };
      },
      apply: async (p: { value: number }, meta, ctx) => deps.capital.setBoardFloor(p.value, { approvalId: meta.approvalId, by: ctx.user.name }),
    },
  ];
}
