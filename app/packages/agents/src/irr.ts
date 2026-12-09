// Interest rate risk on the shared module agent: NII at risk, economic value and the repricing gap
// under rate shocks, what drives them and the assumptions. A bank hears EVE (economic value of equity)
// against a limit for each shock, what a gradual Fed move does to NII over two years, and what a rise
// does to tangible book value; a credit union hears NEV and the NEV ratio. Read-only, and honest that it
// is DI's estimate from core data, not the ALM model of record.
import { z } from 'zod';
import { CoreError, RAMPS_BP, REPLACEMENT_SPREAD_PCT, SHOCKS_BP, depositRateMoves, type AlcoService, type IrrService, type PerShareService } from '@dinext/di-core';
import type { TableBlock } from '@dinext/block-schemas';
import { askLink, moduleTable, withRowActions, type ModuleContext, type ModuleSpec } from './moduleAgent.ts';

/** "How do we get EVE back inside its limit?", "fix the breach": the breach response (E1). */
export const BREACH_REQUEST = /\bback (?:inside|within|under) (?:the |its |our )?limits?\b|\b(?:fix|cure|resolve|close|address) (?:the |our |this )?(?:breach|limit breach)\b|\bbreach(?:ed)? (?:response|limit)\b|\bbring\b[^.?!]*\b(?:back )?(?:inside|within) (?:the |its |our )?limits?\b|\boutside (?:of )?(?:the |its |our )?(?:limit|policy)\b[^.?!]*\b(?:what|how)\b|\bhow (?:do|can|could) we (?:get|bring)\b[^.?!]*\b(?:inside|within)\b|\bmore room\b[^.?!]*\b(?:limits?|eve|nev)\b/i;

const NO_ACCESS = 'Interest rate risk isn’t part of your DI access. It is for the finance team and executives.';
const guard = (ctx: ModuleContext) => {
  if (!ctx.modules.includes('irr')) throw new CoreError('NO_ACCESS', NO_ACCESS);
};
const m = (n: number) => `${n < 0 ? '−' : ''}$${(Math.abs(n) / 1e6).toFixed(1)}M`;
const pc = (n: number) => `${n > 0 ? '+' : n < 0 ? '−' : ''}${Math.abs(n).toFixed(1)}%`;
const bp = (s: number) => (s === 0 ? 'base' : `${s > 0 ? '+' : ''}${s} bp`);
const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);
/** A 12-month income change as basis points of margin: on earning assets for a bank, total assets for a credit union. */
const marginBp = (a: Analysis, niiChange: number) => {
  const base = a.bank ? a.drivers.filter((d) => d.side === 'asset').reduce((t, d) => t + d.balance, 0) : a.totalAssets;
  return base ? (niiChange / base) * 1e4 : null;
};
const bpSize = (x: number) => (Math.abs(x) < 10 ? Math.abs(x).toFixed(1) : String(Math.round(Math.abs(x))));
const marginPart = (a: Analysis, niiChange: number) => {
  const x = marginBp(a, niiChange);
  if (x === null) return '';
  if (Math.abs(x) < 0.05) return 'That leaves the margin about where it is.';
  return `That ${x < 0 ? 'trims' : 'lifts'} the margin by about **${bpSize(x)} bp**.`;
};
const moveSize = (shock: number) => `${Math.abs(shock)} bp (${Math.abs(shock) / 100} point${Math.abs(shock) === 100 ? '' : 's'})`;
/** An income change as the table shows it, so the sentence and the row agree. */
const incomeMove = (a: Analysis, s: Analysis['scenarios'][number]) => moneyCells(a.base.nii, s.nii, s.niiPct).change.replace(/^[+−]| \(.*$/g, '');
const marginMove = (x: number) => (Math.abs(x) < 0.05 ? 'unchanged' : `${x > 0 ? 'up' : 'down'} about **${bpSize(x)} bp**`);
/** The answer to "how sensitive is the margin?": the effect of the move itself, before anything else. */
const sensitivityLead = (a: Analysis, s: Analysis['scenarios'][number]) => {
  const x = marginBp(a, s.niiChange) ?? 0;
  const year = a.bank ? ' in the first year' : '';
  const move = `A ${moveSize(s.shockBp)} ${s.shockBp > 0 ? 'rise' : 'fall'} in rates`;
  const income = `(net interest income ${s.niiChange < 0 ? '−' : '+'}${incomeMove(a, s)}, ${pc(s.niiPct)})`;
  if (Math.abs(x) < 0.05) return `${move} leaves our margin about where it is${year} ${income}.`;
  const way = x > 0 ? 'up' : 'down';
  return Math.abs(x) < 2
    ? `${move} barely moves our margin${year}: ${way} about **${bpSize(x)} bp** ${income}.`
    : `${move} moves our margin ${way} about **${bpSize(x)} bp**${year} ${income}.`;
};
/** Driver amounts in one style: millions, thousands under $100K, and nothing under $1K. */
const driverMoney = (n: number) => (Math.abs(n) < 1000 ? '~$0' : Math.abs(n) < 1e5 ? `${n < 0 ? '−' : ''}$${Math.round(Math.abs(n) / 1e3)}K` : m(n));
/** A table's money cells: one decimal, or two where one would show no change or a change that doesn't add up. */
const moneyCells = (today: number, after: number, pct: number) => {
  const tenth = (n: number) => Math.round(n / 1e5);
  const places = tenth(after) - tenth(today) === tenth(after - today) && (tenth(after) !== tenth(today) || after === today) ? 1 : 2;
  const show = (n: number) => `${n < 0 ? '−' : ''}$${(Math.abs(n) / 1e6).toFixed(places)}M`;
  const move = after - today;
  return { today: show(today), after: show(after), change: `${move > 0 ? '+' : ''}${show(move)} (${pc(pct)})` };
};
const CAVEAT = 'DI’s figures are an estimate from core data; the ALM vendor’s model remains the one of record.';
const paragraphs = (...parts: string[]) => parts.map((p) => p.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n\n');
const usd = (n: number | null | undefined) => (n === null || n === undefined ? '—' : `${n < 0 ? '−' : ''}$${Math.abs(n).toFixed(2)}`);
type Analysis = Awaited<ReturnType<IrrService['analysis']>>;
/** The filed net interest margin by quarter, oldest first. */
type Margins = () => Promise<{ period: string; value: number }[]>;
const quarterOf = (p: string) => {
  const d = /^(\d{4})-(\d{2})/.exec(p);
  if (d) return `Q${Math.ceil(Number(d[2]) / 3)} ${d[1]}`;
  const q = /^(\d{4})\D*Q([1-4])/.exec(p);
  return q ? `Q${q[2]} ${q[1]}` : p;
};
/** Where the margin stands and how it moved, for a question that asks about the margin as well as a rate move. */
export function marginHistory(rows: { period: string; value: number }[]) {
  const now = rows.at(-1);
  if (!now) return '';
  const move = (from: { value: number }) => {
    const x = Math.round((now.value - from.value) * 100);
    return x === 0 ? 'level with' : `${x > 0 ? 'up' : 'down'} ${Math.abs(x)} bp from`;
  };
  const year = rows.length >= 5 ? rows.at(-5)! : null;
  const prior = rows.at(-2);
  const parts = [year ? `${move(year)} ${year.value.toFixed(2)}% in ${quarterOf(year.period)}` : '', prior ? `${move(prior)} ${quarterOf(prior.period)}` : ''].filter(Boolean);
  return `Net interest margin was **${now.value.toFixed(2)}%** in ${quarterOf(now.period)}${parts.length ? `, ${parts.join(' and ')}` : ''}.`;
}

/** The margin today and over the year, for an answer that leads with its sensitivity. */
export function marginStanding(rows: { period: string; value: number }[]) {
  const now = rows.at(-1);
  if (!now) return '';
  const from = rows.length >= 5 ? rows.at(-5)! : rows.at(-2);
  if (!from) return `The margin is **${now.value.toFixed(2)}%**.`;
  const x = Math.round((now.value - from.value) * 100);
  const when = rows.length >= 5 ? 'in a year' : 'on the quarter';
  return `The margin is **${now.value.toFixed(2)}%**, ${x === 0 ? `unchanged ${when}` : `${x > 0 ? 'up' : 'down'} ${Math.abs(x)} bp ${when}`}.`;
}

/** Net interest income over two years, with rates moving at once or gradually over a year. */
export function rampRows(a: Analysis) {
  return RAMPS_BP.map((shock) => {
    const at = a.ramps.find((r) => r.shockBp === shock && !r.ramp)!;
    const ramp = a.ramps.find((r) => r.shockBp === shock && r.ramp)!;
    return { move: `${shock > 0 ? '+' : ''}${shock} bp`, instant1: pc(at.year1Pct), instant2: pc(at.year2Pct), ramp1: pc(ramp.year1Pct), ramp2: pc(ramp.year2Pct) };
  });
}
export const RAMP_COLUMNS = [
  { field: 'move', headerName: 'Rates move', type: 'text' as const },
  { field: 'instant1', headerName: 'At once: year 1', type: 'text' as const },
  { field: 'instant2', headerName: 'At once: year 2', type: 'text' as const },
  { field: 'ramp1', headerName: 'Over a year: year 1', type: 'text' as const },
  { field: 'ramp2', headerName: 'Over a year: year 2', type: 'text' as const },
];
/** "rise 200 bp", "plus 300 basis points", "down 1%", "-100": the shock in basis points, nearest modelled. */
export function shockFrom(text: string): number | null {
  const t = text.toLowerCase();
  const n = /([+-]?\d+(?:\.\d+)?)\s*(bp|bps|basis points?|%|percent)?/.exec(t.replace(/\bplus\s+/g, '+').replace(/\bminus\s+/g, '-'));
  if (!n) return null;
  let v = Number(n[1]);
  if (n[2] === '%' || n[2] === 'percent' || (!n[2] && Math.abs(v) <= 5)) v *= 100;
  if (/\b(fall|falls|fell|drop|drops|down|decline|declines|lower|lowers|cut|cuts|ease|eases|easing)\b/.test(t) && v > 0) v = -v;
  return SHOCKS_BP.filter((s) => s).reduce((best, s) => (Math.abs(s - v) < Math.abs(best - v) ? s : best), 300);
}

/** Fixed or variable loans and what reprices soon, from each loan's terms (ESP phase 1). */
export const RATE_TYPE_REQUEST = /\bfixed (?:vs\.?|versus|or|and) variable\b|\bvariable[- ]rate (?:loans?|share|balances?)\b|\bhow much (?:of our loans )?(?:is|are) (?:variable|floating|adjustable)\b|\bfloating[- ]rate loans?\b|\badjustable[- ]rate loans?\b|\b(?:next|upcoming) rate changes?\b|\breprice (?:by|next|this) (?:the )?quarter\b/i;
const pct1 = (n: number) => `${n.toFixed(1)}%`;

/** Deposit pricing through the rate cycle, from the ALCO service: betas and new-loan yield. */
type Pricing = () => ReturnType<AlcoService['pricing']>;

/** "Which deposit rates should we change?" (E6), or "What if certificate renewals were priced 25 bp lower?" (D5). */
export const RATE_MOVES = /\bwhich (?:deposit )?(?:rates?|products?)\b[^.?!]*\b(?:change|lower|cut|reprice|too high|above)\b|\b(?:are we|we['’]re) (?:paying|overpaying) too much\b|\bwhat if\b[^.?!]*\b(?:renewals?|certificates?|money market|savings|checking|deposits?|share)\b[^.?!]*\b\d{1,3} ?(?:bp|basis points?) lower\b|\bpriced \d{1,3} ?(?:bp|basis points?) lower\b|\bdeposit rates? to change\b/i;
const CUT_BP = /\b(\d{1,3}) ?(?:bp|basis points?) lower\b/i;
const PRODUCT_WORD = /\b(certificates?|money market|savings|checking|share savings|IRAs?)\b/i;

/** "Are members moving into certificates and squeezing our margin?", "why did our cost of funds change?" */
export const FUNDING_COST = /\b(?:members?|customers?|depositors?|money|deposits?|shares?|balances)\b[^.?!]*\b(?:mov|shift|migrat|rotat|flow)\w*\b[\s\S]*\b(?:margins?|nim|squeez\w*|cost of (?:funds|deposits|shares)|funding costs?)\b|\bsqueez\w*\b[^.?!]*\b(?:margins?|nim)\b|\b(?:margins?|nim)\b[^.?!]*\bsqueez\w*|\b(?:certificates?|CDs?|time deposits?|mix)\b[^.?!]*\b(?:hurt|cost|pressur|push|rais|compress)\w*\b[^.?!]*\b(?:margins?|nim|cost of (?:funds|deposits|shares)|funding costs?)\b|\bwhy\b[^.?!]*\b(?:cost of (?:funds|deposits|shares)|funding costs?)\b|\b(?:cost of (?:funds|deposits|shares)|funding costs?)\b[^.?!]*\b(?:why|driv\w*|certificates?|rate or mix|mix or rate)\b/i;

/** "Gradually", "over a year\", "step by step", "next year": the shock as a ramp over 12 months, with NII for two years. */
const RAMP = /\bgradual\w*|\bramps?\b|\bover (?:the next |a |one )?(?:12 months|year)\b|\bstep by step\b|\bslowly\b|\bsecond year\b|\byear two\b|\b24 months\b|\btwo years\b/i;

export function irrModule(irr: IrrService, pricing?: Pricing, perShare?: PerShareService | null, margins?: Margins, costs?: Margins): ModuleSpec {
  const MARGIN = /\bnim\b|\b(?:net interest|our|the) margin\b/i;
  const filed = async () => (margins ? margins().catch(() => []) : []);
  const history = async (asked: boolean | undefined, question = '') => (asked || MARGIN.test(question) ? marginHistory(await filed()) : '');
  const asksSensitivity = (q = '') => MARGIN.test(q) && /\bsensitiv/i.test(q) && !/\btrend|\bchang(?:ed|ing)\b|\bhistory\b/i.test(q);
  const rampTable = (a: Analysis, runId: string) => moduleTable(spec, 'Net interest income over two years: rates moving at once or over a year', runId, 'irr.ramps', RAMP_COLUMNS, rampRows(a));
  const fundingCost = (ctx: ModuleContext) => spec.tools.find((t) => t.name === 'irr_funding_cost')!.run({} as never, ctx);
  const spec: ModuleSpec = {
    id: 'irr',
    prefix: 'irr',
    agent: 'Interest Rate Risk',
    request: /^(?![\s\S]*\b(?:leave|leaving|left|outflows?|run ?off|runoff|flight|uninsured|deposit mix|unrealized|aoci|accumulated other comprehensive|underwater|bond portfolio|securities portfolio|fee income|non-?interest income|noninterest income|mortgage banking|diversif\w*)\b)[\s\S]*(?:\b(?:eve|nev)\b[^.?!]*\b(?:back (?:inside|within|under)|inside (?:the |its )?limit)|\bmore room\b[^.?!]*\b(?:eve|nev)\b|\b(?:fix|cure|resolve) the (?:eve |nev )?breach\b|\bfixed (?:vs\.?|versus|or|and) variable\b|\bvariable[- ]rate (?:loans?|share|balances?)\b|\bfloating[- ]rate loans?\b|\badjustable[- ]rate loans?\b|\b(?:next|upcoming) rate changes?\b|\bdeposit betas?\b|\bbetas? on (deposits|shares)\b|\bdeposit pricing\b|\bpassed on (the|rate)|\byield on new loans\b|\bnew loan yield\b|\binterest rate risk\b|\birr\b|\bnev\b|\beve\b|economic value of equity|net economic value|\bnii at risk\b|net interest income at risk|rate shocks?|\bif rates (rise|fall|go up|go down|drop|increase|decrease)|repricing gap|\brate sensitivity\b|\b(alm|asset.liability)\b|\bthe fed\b[^.?!]*\b(?:hikes?|hiking|raises?|raising|cuts?|cutting|lowers?|eases?|moves?)\b|\bfed (?:hikes?|raises?|cuts?|lowers?|eases?)\b|\brate (?:hikes?|cuts?|ramps?)\b|\brates? (?:go|goes|went|move|moves|moved) (?:up|down)\b|\b(?:nii|eve|nev|earnings) sensitivity\b|\bwhat happens to (?:our|the bank'?s?|the credit union'?s?) value\b|\brate risk\b|\b(?:nim|net interest margin)\b[^.?!]*\b(?:sensitiv\w*|rate (?:changes?|moves?|hikes?|cuts?|shocks?))\b|\bsensitiv\w*\b[^.?!]*\b(?:nim|net interest margin)\b)/i,
    noAccess: NO_ACCESS,
    sources: [{ kind: 'table', label: 'Loans, deposits and certificates', ref: 'table:cdm_loan' }],
    prompt: ({ tenant, user, title }) => `You are the Interest Rate Risk agent inside Kinective Data Intelligence (DI) for ${tenant}. ${user} (${title}) reviews interest rate risk for the ALCO. DI estimates it from core data: 12-month net interest income (NII) at risk and economic value under parallel shocks of ${SHOCKS_BP.filter((s) => s).join(', ')} bp, gradual ramps over 12 months with NII for two years, and the repricing gap. A bank's economic value is EVE (economic value of equity), judged against a limit for each shock; a credit union's is NEV (net economic value) with the NEV ratio. The ALM vendor's model remains the one of record; say so when asked about filing or exams.

- "What's our interest rate risk?", "are we within limits?", "IRR / EVE and NII sensitivity": irr_summary.
- "How sensitive is our net interest margin to rates?" and "what happens to NIM if rates rise?": irr_scenario (with shock_bp 100 when none is named) or irr_summary; the answer states the margin change in basis points. Set margin true whenever the question names the margin, so the answer also says where the margin stands and how it has moved.
- "What happens to our value if the Fed hikes 200 bp?", "NII if rates rise 200 bp?", "EVE at minus 100?": irr_scenario with shock_bp; ramp true when the move is gradual ("over a year").
- "What drives our rate risk?", "why does EVE fall?": irr_drivers with shock_bp (default 300).
- "Show the repricing gap": irr_gap.
- "How much of our loans are fixed vs variable?", "which loans reprice next quarter?": irr_rate_types.
- "What assumptions does the model use?": irr_assumptions.
- "Are members moving money into certificates, and is that squeezing our margin?", "why did our cost of funds change?", "is it rate or mix?": irr_funding_cost.
- "What's our deposit beta?", "how much of the rate cuts did we pass on?", "what do new loans yield against the book?": irr_pricing.
- "How do we get EVE back inside its limit?", "fix the breach": irr_breach_response. It sizes standard balance-sheet moves with the model; present them as options for the committee, never as a recommendation.
- You are read-only and do not give investment or hedging advice; describe the exposure and let the ALCO decide.`,
    plan: (text) => {
      const t = text.toLowerCase();
      if (pricing && FUNDING_COST.test(text)) return { tool: 'irr_funding_cost', args: {} };
      if (pricing && RATE_MOVES.test(text)) {
        const cut = CUT_BP.exec(text);
        const product = PRODUCT_WORD.exec(text)?.[1] ?? (/\brenewals?\b/i.test(text) ? 'Certificates' : undefined);
        return { tool: 'irr_rate_moves', args: { ...(product ? { product } : {}), ...(cut ? { cut_bp: Number(cut[1]) } : {}) } };
      }
      if (BREACH_REQUEST.test(t)) return { tool: 'irr_breach_response', args: {} };
      if (pricing && !/assum|model/.test(t) && /\bbetas?\b|deposit pricing|passed on|pass[- ]through|cost of (deposits|shares)|new loan yield|yield on new loans|new loans (yield|price)/.test(t)) return { tool: 'irr_pricing', args: {} };
      if (/assumption|how (is|does) (this|it|the model)|prepay|beta|decay/.test(t)) return { tool: 'irr_assumptions', args: {} };
      if (RATE_TYPE_REQUEST.test(t)) return { tool: 'irr_rate_types', args: {} };
      if (/\bgap\b|reprice|repricing|maturit/.test(t)) return { tool: 'irr_gap', args: {} };
      if (/drive|driver|\bwhy\b|which products|what causes/.test(t)) return { tool: 'irr_drivers', args: { shock_bp: shockFrom(t) ?? 300 } };
      const s = shockFrom(t);
      const ramp = RAMP.test(t);
      const margin = /\bnim\b|\bnet interest margin\b/.test(t) ? { margin: true } : {};
      if (s !== null && /\d/.test(t)) return { tool: 'irr_scenario', args: { shock_bp: s, ...(ramp ? { ramp: true } : {}), ...margin } };
      if (ramp) return { tool: 'irr_scenario', args: { shock_bp: /\b(fall|falls|drop|down|cut|cuts|lower|ease)\b/.test(t) ? -200 : 200, ramp: true, ...margin } };
      return { tool: 'irr_summary', args: margin };
    },
    tools: [
      ...(pricing
        ? [
            {
              name: 'irr_funding_cost',
              description: 'Whether money moving into certificates is raising what we pay and squeezing the margin: certificates’ share then and now, how much of the change in the cost is our rates and how much the mix, what the shift costs a year and in margin, and how the filed cost of funds differs. For why the cost of funds changed.',
              input: z.object({}).strict(),
              run: async (_: unknown, ctx: ModuleContext) => {
                guard(ctx);
                const pr = await pricing();
                if (!pr) return { text: 'No market rate history is loaded, so DI can’t separate what rates did from what the mix did yet.' };
                const a = await irr.analysis();
                const who = a.bank ? 'Customers' : 'Members';
                const funds = a.bank ? 'deposits' : 'shares';
                const when = (day: string) => new Date(`${day}T00:00:00Z`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
                const all = pr.products.reduce((t, p) => t + p.balance, 0);
                const allThen = pr.products.reduce((t, p) => t + p.balanceThen, 0);
                const shareThen = (n: number) => (allThen ? (n / allThen) * 100 : 0);
                const shareNow = (n: number) => (all ? (n / all) * 100 : 0);
                const certs = pr.products.find((p) => /certificate|time deposit/i.test(p.category));
                const then = certs ? shareThen(certs.balanceThen) : 0;
                const now = certs ? shareNow(certs.balance) : 0;
                const { mixBp, repricingBp } = pr.total;
                const moved = `${pct1(then)} of ${funds} in ${when(pr.start)}, before the latest round of rate ${repricingBp < 0 ? 'cuts' : repricingBp > 0 ? 'increases' : 'changes'}, and ${pct1(now)} in ${when(pr.end)}`;
                const yes = /^\s*why\b/i.test(ctx.question ?? '') ? '' : 'Yes. ';
                const headline =
                  mixBp > 0 && now - then >= 0.5
                    ? `${yes}${who} are moving into certificates: ${moved}.`
                    : mixBp > 0
                      ? `The mix has moved toward higher-rate products, though certificates are about where they were: ${moved}.`
                      : `No. The change in mix has not raised what we pay. Certificates were ${moved}.`;
                const net = repricingBp + mixBp;
                const to = `${pr.total.rateNow.toFixed(2)}%`;
                const ended = net === 0 ? `so it is unchanged at ${to}` : `so it ${net < 0 ? 'fell only' : 'rose'} ${Math.abs(net)} bp, to ${to}`;
                const story =
                  repricingBp < 0 && mixBp > 0
                    ? `Our rate cuts would have lowered the cost of ${funds} **${-repricingBp} bp**; the shift ${net < 0 ? `gave back **${mixBp} bp** of that` : `added **${mixBp} bp**`}, ${ended}.`
                    : `Our own rate changes moved the cost of ${funds} ${repricingBp > 0 ? '+' : repricingBp < 0 ? '−' : ''}${Math.abs(repricingBp)} bp and the mix ${mixBp > 0 ? '+' : mixBp < 0 ? '−' : ''}${Math.abs(mixBp)} bp, to ${to}.`;
                const quarters = await filed();
                const yearly = mixBp > 0 ? (mixBp / 1e4) * all : 0;
                const x = yearly ? marginBp(a, yearly) : null;
                const squeeze = yearly ? `The shift costs about **${m(yearly)} a year** at today’s balances${x === null ? '' : `, roughly **${bpSize(x)} bp** of margin`}.` : '';
                const cost = costs ? await costs().catch(() => []) : [];
                const last = cost.at(-1);
                const before = cost.length >= 5 ? cost.at(-5) : undefined;
                const change = last && before ? Math.round((last.value - before.value) * 100) : null;
                const reported = last
                  ? `The call report’s cost of funds, ${last.value.toFixed(2)}%${change === null ? '' : change === 0 ? ' (unchanged in a year)' : ` (${change > 0 ? 'up' : 'down'} ${Math.abs(change)} bp in a year)`}, is a year-to-date average that includes borrowings, so it can move differently.`
                  : '';
                return {
                  text: paragraphs(headline, story, `${squeeze} ${marginStanding(quarters)}`, reported),
                  blocks: [
                    moduleTable(spec, `Where the money moved, ${when(pr.start)} to ${when(pr.end)}`, ctx.runId, 'irr.funding_cost', [{ field: 'product', headerName: 'Product', type: 'text' }, { field: 'mixThen', headerName: 'Mix then', type: 'text' }, { field: 'mixNow', headerName: 'Mix now', type: 'text' }, { field: 'moved', headerName: 'Change', type: 'text' }, { field: 'rateThen', headerName: 'Rate then', type: 'text' }, { field: 'rateNow', headerName: 'Rate now', type: 'text' }], pr.products.map((p) => {
                      const points = Number(shareNow(p.balance).toFixed(1)) - Number(shareThen(p.balanceThen).toFixed(1));
                      // Core names in one case: "Money market", with IRA and HSA left as they are.
                      const product = cap(p.category.replace(/\b[A-Z][a-z]+\b/g, (w) => w.toLowerCase()));
                      return { product, mixThen: pct1(shareThen(p.balanceThen)), mixNow: pct1(shareNow(p.balance)), moved: `${points > 0.05 ? '+' : points < -0.05 ? '−' : ''}${Math.abs(points).toFixed(1)} pts`, rateThen: `${p.rateThen.toFixed(2)}%`, rateNow: `${p.rateNow.toFixed(2)}%` };
                    })),
                  ],
                  suggestions: ['Which deposit rates should we change?', 'Which certificates mature in the next 90 days and are at risk?'],
                };
              },
            },
            {
              name: 'irr_rate_moves',
              description: 'Which deposit rates to change: each product against the rate the deposit beta says it would pay now, the NII a cut gains in a year, and the break-even runoff (how much could leave, replaced at wholesale cost, before the cut stops paying). Pass product and cut_bp for a what-if, such as certificate renewals 25 bp lower.',
              input: z.object({ product: z.string().max(40).optional(), cut_bp: z.number().int().min(1).max(300).optional() }).strict(),
              run: async (a: { product?: string; cut_bp?: number }, ctx: ModuleContext) => {
                guard(ctx);
                const pr = await pricing();
                if (!pr) return { text: 'No market rate history is loaded, so DI can’t say where deposit rates should be yet.' };
                const r = depositRateMoves(pr, { category: a.product, cutBp: a.cut_bp });
                if (!r.moves.length) throw new CoreError('NOT_FOUND', `There’s no deposit product called ${a.product}.`);
                const k = (n: number) => (Math.abs(n) >= 1e6 ? `$${(n / 1e6).toFixed(2)}M` : `$${Math.round(n / 1e3).toLocaleString('en-US')}K`);
                const pct = (n: number) => `${n.toFixed(2)}%`;
                const above = r.moves.filter((m) => m.cutBp > 0);
                const what = a.cut_bp !== undefined;
                const lead = above[0];
                const assume = `Lost balances are assumed replaced at the federal funds rate plus ${REPLACEMENT_SPREAD_PCT.toFixed(2)}% (${pct(r.replacementPct)}); DI’s estimate, not a forecast of who leaves.`;
                const text = !lead
                  ? `Every deposit product pays at or under where our deposit beta of ${r.beta?.toFixed(2) ?? 'n/a'} says it would now, so there’s no rate to lower on that basis. ${assume}`
                  : what
                    ? `Pricing **${lead.category.toLowerCase()}** ${lead.cutBp} bp lower (${pct(lead.rateNow)} to ${pct(lead.newRate)}) would add about **${k(lead.niiGain)} a year** to net interest income on ${k(lead.balance)}${/certificate/i.test(lead.category) ? ', once all of it has renewed at the new rate' : ''}.${lead.excessBp > 0 ? ` We pay ${lead.excessBp} bp more than our usual pass-through of market rates would suggest.` : lead.implied !== null ? ` We already pay ${Math.abs(lead.excessBp)} bp less than our usual pass-through of market rates would suggest, so a further cut risks more balances leaving.` : ''} Even replacing what leaves at ${pct(r.replacementPct)} (the federal funds rate plus ${REPLACEMENT_SPREAD_PCT.toFixed(2)}%), the cut pays unless more than **${lead.breakEvenPct}%** (${k(lead.breakEvenDollars)}) leaves. That is DI’s estimate, not a forecast of who leaves.`
                    : `${above.length} of ${r.moves.length} deposit products pay above where our deposit beta of ${r.beta?.toFixed(2)} says they would now. Lowering **${lead.category.toLowerCase()}** ${lead.cutBp} bp to ${pct(lead.newRate)} adds about **${k(lead.niiGain)} a year**, and pays as long as fewer than **${lead.breakEvenPct}%** (${k(lead.breakEvenDollars)}) leave because of it.${above[1] ? ` Next: ${above[1].category.toLowerCase()}, ${above[1].cutBp} bp for ${k(above[1].niiGain)}.` : ''} ${assume}`;
                const shown = what ? r.moves.slice(0, 1) : r.moves;
                const table = moduleTable(spec, what ? 'The what-if' : 'Deposit rates against the beta', ctx.runId, 'alco.rate.moves', [{ field: 'product', headerName: 'Product', type: 'text' }, { field: 'balance', headerName: 'Balance', type: 'currency' }, { field: 'now', headerName: 'Pays now', type: 'text' }, { field: 'beta', headerName: 'Beta says', type: 'text' }, { field: 'cut', headerName: 'Cut', type: 'text' }, { field: 'gain', headerName: 'NII a year', type: 'currency' }, { field: 'even', headerName: 'Pays unless more than', type: 'text' }].filter((c) => !what || (c.field !== 'beta' && c.field !== 'balance')) as TableBlock['data']['columns'], shown.map((m) => ({ product: m.category, balance: Math.round(m.balance), now: pct(m.rateNow), beta: m.implied === null ? '—' : pct(m.implied), cut: m.cutBp ? `${m.cutBp} bp` : '—', gain: m.niiGain, even: m.cutBp ? `${m.breakEvenPct}% leave` : '—' })));
                return {
                  text,
                  blocks: [withRowActions(table, shown.map((m) => (m.cutBp ? { actions: [{ label: 'Add to the ALCO agenda', link: askLink(`Create a task to propose pricing ${m.category.toLowerCase()} ${m.cutBp} bp lower at the next ALCO: about ${k(m.niiGain)} a year, pays unless more than ${m.breakEvenPct}% leave`) }, ...(what ? [] : [{ label: 'Try 25 bp', link: askLink(`What if ${m.category.toLowerCase()} were priced 25 bp lower?`) }])] } : undefined)))],
                  suggestions: what ? ['Which deposit rates should we change?', 'What’s our deposit beta?'] : lead ? [`What if ${lead.category.toLowerCase()} were priced 25 bp lower?`, 'What’s our deposit beta?'] : ['What’s our deposit beta?'],
                };
              },
            },
            {
              name: 'irr_pricing',
              description: 'Deposit pricing through the rate cycle: each product’s rate paid then and now, its beta against the federal funds rate, the effect of the mix, and the yield on new loans against the book.',
              input: z.object({}).strict(),
              run: async (_: unknown, ctx: ModuleContext) => {
                guard(ctx);
                if (FUNDING_COST.test(ctx.question ?? '')) return fundingCost(ctx);
                const pr = await pricing();
                if (!pr) return { text: 'No market rate history is loaded, so DI can’t measure deposit betas yet.' };
                const b2 = (n: number | null) => (n === null ? 'n/a' : n.toFixed(2));
                const bps = (n: number) => `${n > 0 ? '+' : n < 0 ? '−' : ''}${Math.abs(n)} bp`;
                const when = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
                const top = [...pr.products].filter((p) => p.beta !== null).slice(0, 2);
                return {
                  text: `Since ${when(pr.start)} the federal funds rate has moved **${bps(pr.marketMoveBp)}**. Rates paid repriced **${bps(pr.total.repricingBp)}**, a deposit beta of **${b2(pr.total.repricingBeta)}**: ${top.map((p) => `${p.category.toLowerCase()} ${b2(p.beta)}`).join(', ')}. The shift toward higher-rate products ${pr.total.mixBp > 0 ? 'took back' : 'added'} ${Math.abs(pr.total.mixBp)} bp, so the all-in cost moved ${bps(pr.total.changeBp)}, to ${pr.total.rateNow.toFixed(2)}%.${pr.newYield !== null && pr.likeForLikeBp !== null ? ` New loans over the last three months yield ${pr.newYield.toFixed(2)}% against ${pr.bookYield.toFixed(2)}% on the book; type for type they price ${bps(pr.likeForLikeBp)} against it, so the gap is mix.` : ''} The market path is illustrative; the betas are DI’s measure from rates paid, not the ALM model’s assumptions.`,
                  blocks: [moduleTable(spec, 'Deposit pricing and beta', ctx.runId, 'alco.pricing', [{ field: 'item', headerName: 'Product', type: 'text' }, { field: 'balance', headerName: 'Balance', type: 'currency' }, { field: 'then', headerName: `Rate, ${when(pr.start)}`, type: 'text' }, { field: 'now', headerName: `Rate, ${when(pr.end)}`, type: 'text' }, { field: 'beta', headerName: 'Beta', type: 'text' }], pr.products.map((p) => ({ item: p.category, balance: Math.round(p.balance), then: `${p.rateThen.toFixed(2)}%`, now: `${p.rateNow.toFixed(2)}%`, beta: b2(p.beta) })))],
                  suggestions: ['Which deposit rates should we change?', 'What’s our interest rate risk?', 'What assumptions does the model use?'],
                };
              },
            },
          ]
        : []),
      {
        name: 'irr_breach_response',
        description: 'For an economic-value limit that is breached: the shock, what loses most value there, and three balance-sheet moves (selling or no longer booking the fixed-rate loans losing most value, five-year fixed funding, shorter investments), each sized by the model to bring that shock just inside the limit, with its cost in NII. DI’s estimates; the ALCO decides.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          guard(ctx);
          const r = await irr.breachResponse();
          if (!r) return { text: 'Economic value is well inside its limit at every shock: none uses as much as 85% of its limit, so there’s nothing to bring back.', suggestions: ['What’s our interest rate risk?'] };
          const at = bp(r.shockBp);
          const reach = r.options.filter((o) => o.reaches);
          const where = r.breached ? `just inside the limit` : `to ${pc(r.targetPct)}, three quarters of the limit`;
          const lead = `${r.ev} at ${at} is **${pc(r.nowPct)}**, ${r.breached ? `against a limit of −${r.limitPct}%` : `inside its −${r.limitPct}% limit but using ${Math.round(r.usedPct)}% of it`}. What loses most value there: ${r.drivers.map((d) => `${d.name.toLowerCase()} (${m(d.nevChange)})`).join(', ')}.`;
          const opts = reach.length
            ? ` ${reach.length === 1 ? 'One move' : `${reach.length} moves`} the committee could weigh, each sized by DI’s model to bring ${r.ev} at ${at} ${where}: ${reach.map((o) => `${o.title.toLowerCase()}, about **${m(o.amount)}** (NII ${o.niiChange >= 0 ? 'up' : 'down'} ${m(Math.abs(o.niiChange)).replace('−', '')} a year)`).join('; ')}.`
            : ` None of the three moves gets it ${where} on its own at a sensible size.`;
          const rows = r.options.map((o) => ({ option: o.title, size: Math.round(o.amount), after: pc(o.evPct), nii: Math.round(o.niiChange), all: o.withinAll ? 'Yes' : 'No', how: o.detail }));
          return {
            text: `${lead}${opts} These are DI’s estimates on a static balance sheet; the ALM vendor’s model is the one of record, and the choice is the ALCO’s.`,
            blocks: [
              withRowActions(
                moduleTable(spec, r.breached ? `Bringing ${r.ev} at ${at} back inside its limit` : `More room under the ${r.ev} limit at ${at}`, ctx.runId, 'irr.breach_response', [{ field: 'option', headerName: 'Move', type: 'text' }, { field: 'size', headerName: 'Size', type: 'currency' }, { field: 'after', headerName: `${r.ev} at ${at} after`, type: 'text' }, { field: 'nii', headerName: 'NII, next 12 months', type: 'currency' }, { field: 'all', headerName: 'Every limit met', type: 'text' }, { field: 'how', headerName: 'How it works', type: 'text' }], rows, r.asOf),
                r.options.map((o) => (o.reaches ? { actions: [{ label: 'Propose to ALCO', link: askLink(`Create a task to propose to ALCO: ${o.title.toLowerCase()}, about ${m(o.amount)}`) }] } : undefined)),
              ),
              moduleTable(spec, `What loses most value at ${at}`, ctx.runId, 'irr.drivers', [{ field: 'name', headerName: 'Position', type: 'text' }, { field: 'balance', headerName: 'Balance', type: 'currency' }, { field: 'rate', headerName: 'Rate', type: 'text' }, { field: 'change', headerName: `Value change at ${at}`, type: 'currency' }], r.drivers.map((d) => ({ name: d.name, balance: Math.round(d.balance), rate: `${d.rate.toFixed(2)}%`, change: Math.round(d.nevChange) })), r.asOf),
            ],
            suggestions: [`What drives our interest rate risk at ${r.shockBp > 0 ? 'plus' : 'minus'} ${Math.abs(r.shockBp)} basis points?`, 'What assumptions does the model use?'],
          };
        },
      },
      {
        name: 'irr_summary',
        description: 'NII at risk and economic value (EVE for a bank, NEV for a credit union) under every rate shock, against the board’s limits, with the worst case for each; for a bank, NII over two years with rates moving at once or gradually.',
        input: z.object({ margin: z.boolean().optional() }).strict(),
        run: async (a1: { margin?: boolean }, ctx) => {
          guard(ctx);
          if (pricing && FUNDING_COST.test(ctx.question ?? '')) return fundingCost(ctx);
          if (asksSensitivity(ctx.question)) {
            const named = /\d/.test(ctx.question!) ? shockFrom(ctx.question!) : null;
            return spec.tools.find((t) => t.name === 'irr_scenario')!.run({ shock_bp: named ?? 100 } as never, ctx);
          }
          const a = await irr.analysis();
          const was = await history(a1.margin, ctx.question);
          const ev = a.ev;
          const worstNii = [...a.scenarios].sort((x, y) => x.niiPct - y.niiPct)[0]!;
          const worstNev = [...a.scenarios].sort((x, y) => x.nevPct - y.nevPct)[0]!;
          const breaches = a.scenarios.filter((x) => x.status === 'Breach');
          const watch = a.scenarios.filter((x) => x.status === 'Watch');
          const shocks = (xs: typeof breaches) => { const l = xs.map((b) => bp(b.shockBp)); return l.length > 1 ? `${l.slice(0, -1).join(', ')} and ${l.at(-1)}` : (l[0] ?? ''); };
          if (a.bank) {
            const up2 = a.scenarios.find((x) => x.shockBp === 200)!;
            const ramp2 = a.ramps.find((r) => r.shockBp === 200 && r.ramp);
            const limits = `${breaches.length ? `${shocks(breaches)} ${breaches.length === 1 ? 'breaches' : 'breach'} the board’s limits${breaches.map((b) => ` (EVE ${pc(b.nevPct)} against −${b.nevLimitPct}%)`).join('')}.` : 'Every shock is within the board’s limits.'}${watch.length ? ` ${shocks(watch)} ${watch.length === 1 ? 'is' : 'are'} close to ${watch.length === 1 ? 'its limit' : 'their limits'}.` : ''}`;
            return {
              text: `${was ? `${was} ` : ''}Net interest income over the next 12 months is **${m(a.base.nii)}** at today’s rates, and the bank’s economic value of equity (EVE) is **${m(a.base.nev)}**. Both fall as rates rise: at +200 bp, NII falls **${pc(up2.niiPct)}** (limit −${up2.niiLimitPct}%) and EVE **${pc(up2.nevPct)}** (limit −${up2.nevLimitPct}%); the worst case is ${bp(worstNev.shockBp)}, EVE **${pc(worstNev.nevPct)}**. ${limits}${ramp2 ? ` If the Fed moved 200 bp gradually over a year instead, NII would be ${pc(ramp2.year1Pct)} in the first year and ${pc(ramp2.year2Pct)} in the second.` : ''} This is DI’s estimate from core data; the ALM vendor’s model is the one of record.`,
              blocks: [
                moduleTable(spec, 'Rate shocks against the board’s limits', ctx.runId, 'irr.scenarios', [{ field: 'shock', headerName: 'Rate shock', type: 'text' }, { field: 'nii', headerName: 'NII, next 12 months', type: 'currency' }, { field: 'niiPct', headerName: 'NII change', type: 'text' }, { field: 'niiLimit', headerName: 'NII limit', type: 'text' }, { field: 'nev', headerName: 'EVE', type: 'currency' }, { field: 'nevPct', headerName: 'EVE change', type: 'text' }, { field: 'nevLimit', headerName: 'EVE limit', type: 'text' }, { field: 'limits', headerName: 'Status', type: 'text' }], a.scenarios.map((x) => ({ shock: x.shockBp ? bp(x.shockBp) : 'Base', nii: Math.round(x.nii), niiPct: x.shockBp ? pc(x.niiPct) : '', niiLimit: x.shockBp ? `−${x.niiLimitPct}%` : '', nev: Math.round(x.nev), nevPct: x.shockBp ? pc(x.nevPct) : '', nevLimit: x.shockBp ? `−${x.nevLimitPct}%` : '', limits: x.shockBp ? x.status : '' }))),
                rampTable(a, ctx.runId),
              ],
              suggestions: ['What happens to our value if the Fed hikes 200 bp?', 'What drives our interest rate risk at plus 300 basis points?', 'Show the repricing gap'],
            };
          }
          return {
            text: `${was ? `${was} ` : ''}Net interest income over the next 12 months is **${m(a.base.nii)}** at today’s rates. The worst case is ${bp(worstNii.shockBp)}, **${pc(worstNii.niiPct)}**. Net economic value (NEV) is **${m(a.base.nev)}** (an NEV ratio of ${a.base.nevRatio.toFixed(1)}%); its worst case is ${bp(worstNev.shockBp)}, **${pc(worstNev.nevPct)}**, leaving an NEV ratio of ${worstNev.nevRatio.toFixed(1)}%. ${breaches.length ? `${shocks(breaches)} ${breaches.length === 1 ? 'breaches' : 'breach'} the board’s limits.` : `Every scenario is within the board’s limits (NII down at most ${a.limits.niiDeclinePct}%, NEV down at most ${a.limits.nevDeclinePct}%, NEV ratio at least ${a.limits.nevRatioMinPct}%).`} ${marginPart(a, worstNii.niiChange).replace(/^That/, 'That worst case for income')} This is DI’s estimate from core data; the ALM vendor’s model is the one of record.`,
            blocks: [moduleTable(spec, 'Rate shocks', ctx.runId, 'irr.scenarios', [{ field: 'shock', headerName: 'Rate shock', type: 'text' }, { field: 'nii', headerName: 'NII, next 12 months', type: 'currency' }, { field: 'niiPct', headerName: 'NII change', type: 'text' }, { field: 'nev', headerName: ev, type: 'currency' }, { field: 'nevPct', headerName: `${ev} change`, type: 'text' }, { field: 'ratio', headerName: 'NEV ratio', type: 'text' }, { field: 'limits', headerName: 'Board limits', type: 'text' }], a.scenarios.map((x) => ({ shock: x.shockBp ? bp(x.shockBp) : 'Base', nii: Math.round(x.nii), niiPct: x.shockBp ? pc(x.niiPct) : '', nev: Math.round(x.nev), nevPct: x.shockBp ? pc(x.nevPct) : '', ratio: `${x.nevRatio.toFixed(2)}%`, limits: x.withinLimits ? 'Within' : 'Breach' })))],
            suggestions: ['What drives our interest rate risk at plus 300 basis points?', 'Show the repricing gap'],
          };
        },
      },
      {
        name: 'irr_scenario',
        description: 'One rate move: the change in economic value (EVE for a bank, NEV for a credit union) and in NII over 12 months against the board’s limits; for a bank, NII in the second year, the same move made gradually over a year, what drives it, and what it does to tangible book value per share.',
        input: z.object({ shock_bp: z.number().int().min(-400).max(400), ramp: z.boolean().optional(), margin: z.boolean().optional() }).strict(),
        run: async (a0: { shock_bp: number; ramp?: boolean; margin?: boolean }, ctx) => {
          guard(ctx);
          const a = await irr.analysis();
          const s = a.scenarios.find((x) => x.shockBp === a0.shock_bp) ?? a.scenarios.find((x) => x.shockBp === 300)!;
          const dir = s.shockBp > 0 ? 'rise' : 'fall';
          const sensitivity = asksSensitivity(ctx.question);
          const quarters = await filed();
          const was = !sensitivity && (a0.margin || MARGIN.test(ctx.question ?? '')) ? marginHistory(quarters) : '';
          const marginNow = quarters.at(-1)?.value;
          const x = marginBp(a, s.niiChange);
          const marginRow = marginNow === undefined || x === null ? [] : [{ measure: a.bank ? 'NIM' : 'Margin', today: `${marginNow.toFixed(2)}%`, after: `${(marginNow + x / 100).toFixed(2) === marginNow.toFixed(2) && Math.abs(x) >= 0.05 ? '≈ ' : ''}${(marginNow + x / 100).toFixed(2)}%`, change: `${Math.abs(x) < 0.05 ? '' : x > 0 ? '+' : '−'}${bpSize(x)} bp`, limit: '', status: '' }];
          const lead = `If rates ${dir} ${moveSize(s.shockBp)} at once, `;
          const income = `net interest income over the next 12 months ${s.niiChange < 0 ? 'falls' : 'rises'} **${incomeMove(a, s)} (${pc(s.niiPct)})** to ${m(s.nii)}`;
          // A question about value hears value first; every other one hears income and margin first.
          const valueFirst = !a0.ramp && !sensitivity && !MARGIN.test(ctx.question ?? '') && /\bvalue\b|\b[en]ev\b/i.test(ctx.question ?? '');
          const col = (field: string, headerName: string) => ({ field, headerName, type: 'text' as const });
          const moveTable = (rows: Record<string, string>[]) => moduleTable(spec, `If rates ${dir} ${Math.abs(s.shockBp)} bp${a.bank && a0.ramp ? ' gradually' : ''}`, ctx.runId, 'irr.scenario', [col('measure', 'Measure'), col('today', 'Today'), col('after', `At ${bp(s.shockBp)}`), col('change', 'Change'), col('limit', 'Board limit'), col('status', 'Status')], rows);
          if (!a.bank) {
            const hit = [...(a.driversByShock?.[s.shockBp] ?? a.drivers)].sort((p, q) => p.nevChange - q.nevChange).filter((v) => v.nevChange < 0).slice(0, 2);
            const offset = (a.driversByShock?.[s.shockBp] ?? a.drivers).filter((v) => v.side !== 'asset' && v.nevChange > 0).reduce((t, v) => t + v.nevChange, 0);
            const why = s.shockBp > 0 && hit.length ? ` NEV falls mostly through ${hit.map((v) => `${v.name.toLowerCase()} (${m(v.nevChange)})`).join(' and ')}${offset ? `; deposits and other funding are worth more to us, offsetting ${m(offset)}` : ''}.` : '';
            const nev = `${valueFirst ? `${lead}net` : 'Net'} economic value (NEV) ${s.nevChange < 0 ? 'falls' : 'rises'} **${m(Math.abs(s.nevChange))} (${pc(s.nevPct)})** to ${m(s.nev)} (limit −${a.limits.nevDeclinePct}%), leaving an NEV ratio of ${s.nevRatio.toFixed(1)}% (limit: at least ${a.limits.nevRatioMinPct}%). ${s.withinLimits ? 'Both are within' : 'That is **outside**'} the board’s limits.${why}`;
            const ratioMove = Number(s.nevRatio.toFixed(1)) - Number(a.base.nevRatio.toFixed(1));
            return {
              text: paragraphs(was, ...(valueFirst ? [nev, `${cap(income)}. ${marginPart(a, s.niiChange)}`] : [sensitivity ? `${sensitivityLead(a, s)} ${marginStanding(quarters)}` : `${lead}${income}. ${marginPart(a, s.niiChange)}`, nev]), CAVEAT),
              blocks: [
                moveTable([
                  { measure: 'Net int. income', ...moneyCells(a.base.nii, s.nii, s.niiPct), limit: `−${a.limits.niiDeclinePct}%`, status: s.niiPct < -a.limits.niiDeclinePct ? 'Breach' : 'Within' },
                  ...marginRow,
                  { measure: 'Net econ. value', ...moneyCells(a.base.nev, s.nev, s.nevPct), limit: `−${a.limits.nevDeclinePct}%`, status: s.nevPct < -a.limits.nevDeclinePct ? 'Breach' : 'Within' },
                  { measure: 'NEV ratio', today: `${a.base.nevRatio.toFixed(1)}%`, after: `${s.nevRatio.toFixed(1)}%`, change: `${ratioMove > 0 ? '+' : ratioMove < 0 ? '−' : ''}${Math.abs(ratioMove).toFixed(1)} points`, limit: `min ${a.limits.nevRatioMinPct}%`, status: s.nevRatio < a.limits.nevRatioMinPct ? 'Breach' : 'Within' },
                ]),
              ],
              suggestions: [`What drives our interest rate risk at ${s.shockBp > 0 ? 'plus' : 'minus'} ${Math.abs(s.shockBp)} basis points?`],
            };
          }
          const instant = a.ramps.find((r) => r.shockBp === s.shockBp && !r.ramp);
          const ramp = a.ramps.find((r) => r.shockBp === s.shockBp && r.ramp);
          const limit = `the board’s −${s.nevLimitPct}% limit`;
          const status = s.status === 'Breach' ? `**outside** ${limit}` : s.status === 'Watch' ? `within ${limit}, but close` : `within ${limit}`;
          const evePart = `the bank’s economic value of equity (EVE) ${s.nevChange < 0 ? 'falls' : 'rises'} **${m(Math.abs(s.nevChange))} (${pc(s.nevPct)})** to ${m(s.nev)}, ${status}`;
          const niiLimit = ` (limit −${s.niiLimitPct}%)`;
          const secondYear = (): string => {
            if (!instant) return '';
            const amount = instant.year2 - a.niiFlat.year2;
            const size = `${Math.abs(instant.year2Pct).toFixed(1)}% (${m(Math.abs(amount))})`;
            if (Math.abs(instant.year2Pct) <= Math.abs(s.niiPct)) return `In the second year it is ${amount < 0 ? 'down' : 'up'} ${size}.`;
            return sensitivity
              ? `The bigger effect comes in the second year, when net interest income ${amount < 0 ? 'falls' : 'rises'} ${size} as more of the book reprices.`
              : `In the second year it is ${amount < 0 ? 'down' : 'up'} ${size} as more of the book reprices.`;
          };
          const sameByYearTwo = ramp && instant && Math.abs(ramp.year2Pct - instant.year2Pct) < 0.05;
          const gradualNote = sameByYearTwo ? 'Moving gradually over a year, as the Fed usually does, ends at the same second-year figure.' : '';
          const rampFirst = ramp
            ? `If the Fed ${s.shockBp > 0 ? 'raised' : 'cut'} rates ${moveSize(s.shockBp)} gradually over a year, net interest income would be ${pc(ramp.year1Pct)} (${m(ramp.year1 - a.niiFlat.year1)}) in the first year and ${pc(ramp.year2Pct)} (${m(ramp.year2 - a.niiFlat.year2)}) in the second${sameByYearTwo ? ', the same as an immediate move by then' : ''}.${instant && s.shockBp > 0 && ramp.year1Pct < instant.year1Pct - 0.05 ? ' The first year is a little worse than with an immediate rise.' : ''}`
            : '';
          const d = [...(a.driversByShock[s.shockBp] ?? a.drivers)].sort((p, q) => p.nevChange - q.nevChange);
          const hurt = d.filter((v) => v.nevChange < 0).slice(0, 2);
          const help = d.filter((v) => v.nevChange > 0).slice(-2).reverse();
          const driverPart = s.shockBp > 0 && hurt.length ? `EVE falls mostly through ${hurt.map((v) => `${v.name.toLowerCase()} (${m(v.nevChange)})`).join(' and ')}, fixed-rate assets worth less as rates rise${help.length ? `; ${help.map((v) => v.name.toLowerCase()).join(' and ')} offset ${m(help.reduce((t, v) => t + v.nevChange, 0))}, because low-rate deposits are worth more to the bank` : ''}.` : '';
          // On the books: the available-for-sale loss moves AOCI, and tangible book value per share with it.
          const f = perShare && s.shockBp > 0 ? await perShare.figures().catch(() => null) : null;
          const tbv = f && !f.missing ? f.rates.find((r) => r.bp === s.shockBp) : undefined;
          // The drop is taken from the two figures as shown, so they subtract to it.
          const drop = tbv && f && f.now.tbvps !== null && tbv.tbvps !== null ? (Math.round(f.now.tbvps * 100) - Math.round(tbv.tbvps * 100)) / 100 : null;
          const bookPart = tbv && f && drop !== null ? `Higher rates cut the value of our available-for-sale bonds: AOCI falls ${m(Math.abs(tbv.aociChange))} after tax, and tangible book value **${usd(drop)} a share** (${usd(f.now.tbvps)} to ${usd(tbv.tbvps)}). Regulatory capital is unaffected (AOCI opt-out).` : '';
          // A gradual move asked about the margin: the margin on that path leads, and the trend follows it.
          const g1 = a0.ramp && ramp ? marginBp(a, ramp.year1 - a.niiFlat.year1) : null;
          const g2 = a0.ramp && ramp ? marginBp(a, ramp.year2 - a.niiFlat.year2) : null;
          const marginAsked = !sensitivity && (a0.margin || MARGIN.test(ctx.question ?? ''));
          const gradualLead = marginAsked && g1 !== null && g2 !== null ? `If the Fed ${s.shockBp > 0 ? 'raised' : 'cut'} rates ${moveSize(s.shockBp)} gradually over a year, our margin would be ${marginMove(g1)} in the first year and ${marginMove(g2)} in the second, compared with rates staying where they are.` : '';
          const atOnceText = income.replace(/ (falls|rises) /, (_, v: string) => ` would ${v.slice(0, -1)} `);
          const incomePart = sensitivity
            ? `${sensitivityLead(a, s)} ${secondYear()} ${marginStanding(quarters)}`
            : a0.ramp && ramp
              ? `${gradualLead ? rampFirst.replace(/^If the Fed .*? over a year, net/, 'Net') : rampFirst} If it all came at once instead, ${atOnceText}${niiLimit}. ${gradualLead ? '' : marginPart(a, s.niiChange).replace(/^That (trim|lift|leave)s/, 'That would $1')}`
              : `${valueFirst ? cap(income) : `${lead}${income}`}${niiLimit}. ${marginPart(a, s.niiChange)} ${secondYear()} ${gradualNote}`;
          const valuePart = `${valueFirst ? `${lead}${evePart}` : a0.ramp && ramp ? `Value moves at once whatever the pace: ${evePart}` : cap(evePart)}. ${driverPart}`;
          const marginAt = (measure: string, bps: number | null) => (marginNow === undefined || bps === null ? [] : [{ measure, today: `${marginNow.toFixed(2)}%`, after: `${(marginNow + bps / 100).toFixed(2)}%`, change: `${Math.abs(bps) < 0.05 ? '' : bps > 0 ? '+' : '−'}${bpSize(bps)} bp`, limit: '', status: '' }]);
          const gradual: Record<string, string>[] = ramp ? [
            { measure: 'NII, gradual yr 1', ...moneyCells(a.niiFlat.year1, ramp.year1, ramp.year1Pct), limit: '', status: '' },
            { measure: 'NII, gradual yr 2', ...moneyCells(a.niiFlat.year2, ramp.year2, ramp.year2Pct), limit: '', status: '' },
            ...(a0.ramp ? [...marginAt('NIM, gradual yr 1', marginBp(a, ramp.year1 - a.niiFlat.year1)), ...marginAt('NIM, gradual yr 2', marginBp(a, ramp.year2 - a.niiFlat.year2))] : []),
          ] : [];
          const atOnce: Record<string, string>[] = [
            { measure: a0.ramp ? 'NII at once' : 'NII, 12 months', ...moneyCells(a.base.nii, s.nii, s.niiPct), limit: `−${s.niiLimitPct}%`, status: s.niiPct < -s.niiLimitPct ? 'Breach' : -s.niiPct >= s.niiLimitPct * 0.85 ? 'Watch' : 'Within' },
            ...marginRow.map((r) => (a0.ramp ? { ...r, measure: 'NIM at once' } : r)),
            // By the second year a gradual move and an immediate one are the same figure: shown once.
            ...(instant && !(a0.ramp && sameByYearTwo) ? [{ measure: 'NII, year 2', ...moneyCells(a.niiFlat.year2, instant.year2, instant.year2Pct), limit: '', status: '' }] : []),
          ];
          const value = { measure: 'EVE', ...moneyCells(a.base.nev, s.nev, s.nevPct), limit: `−${s.nevLimitPct}%`, status: s.status };
          const book = tbv && f && drop !== null ? [{ measure: 'Tang. book/share', today: usd(f.now.tbvps), after: usd(tbv.tbvps), change: `${usd(-drop)} (${pc(tbv.pct)})`, limit: '', status: '' }] : [];
          const income2 = a0.ramp ? [...gradual, ...atOnce] : [...atOnce, ...gradual];
          const rows: Record<string, string>[] = valueFirst ? [value, ...income2, ...book] : [...income2, value, ...book];
          return {
            text: paragraphs(...(gradualLead ? [gradualLead, was] : [was]), ...(valueFirst ? [valuePart, incomePart] : [incomePart, valuePart]), bookPart, CAVEAT),
            blocks: [
              moveTable(rows),
              moduleTable(spec, `What drives the change in EVE at ${bp(s.shockBp)}`, ctx.runId, 'irr.drivers', [{ field: 'name', headerName: 'Product', type: 'text' }, { field: 'balance', headerName: 'Balance', type: 'currency' }, { field: 'rate', headerName: 'Rate', type: 'text' }, { field: 'nii', headerName: 'NII change', type: 'text' }, { field: 'nev', headerName: 'EVE change', type: 'text' }], [...(a.driversByShock[s.shockBp] ?? a.drivers)].sort((x, y) => Math.abs(y.nevChange) - Math.abs(x.nevChange)).map((x) => ({ name: x.name, balance: Math.round(x.balance), rate: `${x.rate.toFixed(2)}%`, nii: driverMoney(x.niiChange), nev: driverMoney(x.nevChange) }))),
            ],
            suggestions: [`What drives our interest rate risk at ${s.shockBp > 0 ? 'plus' : 'minus'} ${Math.abs(s.shockBp)} basis points?`, 'Are we within our rate risk limits?', 'What assumptions does the model use?'],
          };
        },
      },
      {
        name: 'irr_drivers',
        description: 'Each product’s contribution to the change in NII and in economic value at a shock: which loans, investments and deposits drive the risk.',
        input: z.object({ shock_bp: z.number().int().min(-400).max(400).default(300) }).strict(),
        run: async (a0: { shock_bp: number }, ctx) => {
          guard(ctx);
          const a = await irr.analysis();
          const ev = a.ev;
          const shock = a.driversByShock[a0.shock_bp] ? a0.shock_bp : 300;
          const drivers = a.driversByShock[shock] ?? a.drivers;
          const d = [...drivers].sort((x, y) => x.nevChange - y.nevChange);
          const up = shock > 0;
          const hurt = (up ? d.filter((x) => x.nevChange < 0) : [...d].reverse().filter((x) => x.nevChange > 0)).slice(0, 2);
          const help = (up ? d.filter((x) => x.nevChange > 0).reverse() : d.filter((x) => x.nevChange < 0)).slice(0, 2);
          const funds = a.bank ? 'deposits' : 'deposits and shares';
          return {
            text: up
              ? `At ${bp(shock)}, ${ev} falls mostly through ${hurt.map((x) => `**${x.name.toLowerCase()}** (${m(x.nevChange)}, ${m(x.balance)} at ${x.rate.toFixed(2)}%)`).join(' and ')}: fixed-rate assets lose value as rates rise. ${help.length ? `${cap(help.map((x) => x.name.toLowerCase()).join(' and '))} offset part of it, because low-rate ${funds} are worth more as rates rise.` : ''} For income, ${a.bank ? 'time deposits' : 'certificates'} and money market repricing up cost more than variable-rate loans and maturing investments earn back.`
              : `At ${bp(shock)}, ${ev} rises mostly through ${hurt.map((x) => `**${x.name.toLowerCase()}** (+${m(x.nevChange)})`).join(' and ')}: fixed-rate assets gain value as rates fall. ${help.length ? `${cap(help.map((x) => x.name.toLowerCase()).join(' and '))} give back part of it, because low-rate ${funds} are worth less when rates fall.` : ''}`,
            blocks: [moduleTable(spec, `What drives the change at ${bp(shock)}`, ctx.runId, 'irr.drivers', [{ field: 'name', headerName: 'Product', type: 'text' }, { field: 'balance', headerName: 'Balance', type: 'currency' }, { field: 'rate', headerName: 'Rate', type: 'text' }, { field: 'nii', headerName: 'NII change', type: 'text' }, { field: 'nev', headerName: `${ev} change`, type: 'text' }], [...drivers].sort((x, y) => Math.abs(y.nevChange) - Math.abs(x.nevChange)).map((x) => ({ name: x.name, balance: Math.round(x.balance), rate: `${x.rate.toFixed(2)}%`, nii: driverMoney(x.niiChange), nev: driverMoney(x.nevChange) })))],
          };
        },
      },
      {
        name: 'irr_gap',
        description: 'The repricing gap: assets and liabilities that reprice or mature in each band, the gap and the cumulative gap as a share of assets.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          guard(ctx);
          const a = await irr.analysis();
          const year = a.gap.find((g) => g.label === '3–12 months')!;
          return {
            text: `Within a year, **${m(a.gap[0]!.assets + year.assets)}** of assets and **${m(a.gap[0]!.liabilities + year.liabilities)}** of liabilities reprice or mature, a cumulative gap of **${m(year.cumulative)}** (${year.cumulativePct.toFixed(1)}% of assets). ${year.cumulative < 0 ? 'More liabilities than assets reprice in the year, so rising rates squeeze income.' : 'More assets than liabilities reprice in the year, so income benefits a little from rising rates, before NEV is considered.'}`,
            blocks: [moduleTable(spec, 'Repricing gap', ctx.runId, 'irr.gap', [{ field: 'band', headerName: 'Reprices or matures in', type: 'text' }, { field: 'assets', headerName: 'Assets', type: 'currency' }, { field: 'liabilities', headerName: 'Liabilities', type: 'currency' }, { field: 'gap', headerName: 'Gap', type: 'currency' }, { field: 'pct', headerName: 'Cumulative, % of assets', type: 'text' }], a.gap.map((g) => ({ band: g.label, assets: Math.round(g.assets), liabilities: Math.round(g.liabilities), gap: Math.round(g.gap), pct: `${g.cumulativePct.toFixed(1)}%` })))],
          };
        },
      },
      {
        name: 'irr_rate_types',
        description: 'Fixed and variable loan balances by category from each loan’s terms, and what reprices by the next quarter. The rate-risk model uses the same split.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          guard(ctx);
          const r = await irr.rateTypes();
          if (!r) return { text: 'Loan terms aren’t loaded for this institution yet, so DI can’t split loans into fixed and variable.', blocks: [] };
          const lower = (c: string) => (c === 'HELOC' ? 'home equity lines' : c === 'Credit Card' ? 'credit cards' : c.toLowerCase());
          const mixed = r.byCategory.filter((x) => x.variableShare > 0.5 && x.variableShare < 99.5);
          return {
            text: `**${pct1(r.variableShare)}** of open loans, ${m(r.variable)} of ${m(r.total)}, carry a variable rate; **${m(r.repricesSoon)}** has a rate change due by the next quarter.${mixed.length ? ` ${mixed.map((x) => `${pct1(x.variableShare)} of ${lower(x.category)} loans are variable`).join('; ')}.` : ''} The rate-risk model uses each loan’s own rate type, so its income and value sensitivity reflect this split.`,
            blocks: [moduleTable(spec, 'Fixed and variable loans', ctx.runId, 'irr.ratetypes', [{ field: 'category', headerName: 'Loan category', type: 'text' }, { field: 'fixed', headerName: 'Fixed', type: 'currency' }, { field: 'variable', headerName: 'Variable', type: 'currency' }, { field: 'share', headerName: 'Variable share', type: 'text' }, { field: 'soon', headerName: 'Rate changes by next quarter', type: 'currency' }], r.byCategory.map((x) => ({ category: x.category, fixed: Math.round(x.fixed), variable: Math.round(x.variable), share: pct1(x.variableShare), soon: Math.round(x.repricesSoon) })))],
            suggestions: ['What’s our interest rate risk?', 'Show the repricing gap'],
          };
        },
      },
      {
        name: 'irr_assumptions',
        description: 'The modelling assumptions: balance sheet, shocks, market rate, prepayments, variable-rate loans, share decay and betas, investments and borrowings.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          guard(ctx);
          const a = await irr.analysis();
          return {
            text: `DI models a static balance sheet under instantaneous parallel shocks${a.bank ? ' and gradual ramps over a year, with net interest income for two years' : ''}. The behaviour the data can’t show is assumed, the way an ALM model does: prepayment speeds, how fast non-maturity ${a.bank ? 'deposits' : 'shares'} leave and how much of a rate move each product follows. Your ALM vendor’s assumptions may differ.`,
            blocks: [moduleTable(spec, 'Assumptions', ctx.runId, 'irr.assumptions', [{ field: 'item', headerName: 'Assumption', type: 'text' }, { field: 'detail', headerName: 'What DI uses', type: 'text' }], a.assumptions.map(([item, detail]) => ({ item, detail })))],
          };
        },
      },
    ],
  };
  // "Which deposit rates should we change?" is rate risk's too (E6, D5).
  if (pricing) {
    spec.request = new RegExp(`${RATE_MOVES.source}|${FUNDING_COST.source}|${spec.request.source}`, spec.request.flags);
    // Ahead of any other module the words might also suit.
    spec.exact = FUNDING_COST;
  }
  return spec;
}
