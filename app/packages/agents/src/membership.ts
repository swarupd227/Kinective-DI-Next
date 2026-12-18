// Membership growth and penetration on the shared module agent: net growth and attrition, why members
// leave, growth by branch, relationship depth by branch and age band, and how new members are doing.
// Read-only and under the viewer's purview.
import { z } from 'zod';
import { BRANCH_TARGETS, CoreError, MEMBER_AGE_BANDS, MEMBERSHIP_BENCHMARKS, targetStatus, type EngagementService, type MembershipService } from '@dinext/di-core';
import { aboutPeople, askLink, moduleTable, withRowActions, type ModuleContext, type ModuleSpec } from './moduleAgent.ts';

const NO_ACCESS = 'Membership growth isn’t part of your DI access. It is for executives, the finance and marketing teams and branch managers.';
const guard = (ctx: ModuleContext) => {
  if (!ctx.modules.includes('membership')) throw new CoreError('NO_ACCESS', NO_ACCESS);
};
const p1 = (n: number) => `${n.toFixed(1)}%`;
const n0 = (n: number) => Math.round(n).toLocaleString('en-US');
const signed = (n: number) => `${n >= 0 ? '+' : '−'}${n0(Math.abs(n))}`;

/**
 * Applications to join or to open a first account (ESP phase 7): the funnel, where they drop out, how long
 * opening takes, and applicants who are already members. Loan applications stay with the loan pipeline.
 */
export const APPLICATION_REQUEST =
  /\b(?:membership|member|account[- ]opening|new[- ]account|new[- ]member|new[- ]customer) applications?\b|\bapplications? to (?:join|open an account|become a (?:member|customer))\b|\b(?:membership|account[- ]opening|application) funnel\b|\babandoned (?:online |membership )?applications?\b|\bapplicants? (?:who |that )?(?:are |were )?already (?:members|customers)\b|\bduplicate (?:members|customers|applicants|applications)\b|\bhow (?:long|many days) (?:does it take )?to (?:open an account|join|become a (?:member|customer))\b/i;

/**
 * A row of any membership answer opens the next level: a branch (its months, why its members leave, its age
 * bands), a reason (where, and who left most recently), a month (which branches, which reasons) or an age band
 * (by branch, and from there the members at one branch with no loan).
 */
export const MEM_DRILL = /^show (?:membership at (.+?)|members who left: (.+?)|membership changes in (.+?)|members aged (.+?) by branch|members aged (.+?) at (.+?) without a loan|nps and detractors at (.+?))[.?]?$/i;

/** The band someone means by "65+", "65 and over", "over 65" or "18 to 24"; null when it isn't one DI keeps. */
export function ageBand(said: string) {
  const t = said.toLowerCase().trim();
  const range = /^(\d{2})\s*(?:-|–|to)\s*(\d{2})$/.exec(t);
  const up = /^(\d{2})\s*(?:\+|plus|(?:and|or) (?:over|older|up|above))$/.exec(t) ?? /^(?:over|above) (\d{2})$/.exec(t);
  const wanted = range ? `${range[1]}–${range[2]}` : up ? `${up[1]}+` : t;
  return MEMBER_AGE_BANDS.find((b) => b === wanted) ?? null;
}

/** The band a single age falls in ("65" is in 65+), or null below the youngest band. */
export function bandHolding(said: string) {
  if (!/^\d{2,3}$/.test(said.trim())) return null;
  const age = Number(said);
  return MEMBER_AGE_BANDS.find((b) => age >= parseInt(b, 10) && (b.endsWith('+') || age <= Number(b.split('–')[1]))) ?? null;
}
/**
 * The CEO's questions about whether members are choosing us (the questions that follow the numbers): one
 * view of all of them, the age mix and new members under 35, who uses us as their main bank, NPS, and where
 * members go when they leave. Read by code, so each lands here whatever else its words mention.
 */
export const GROWTH_VIEW_ASK = /^(?!.*\b(?:loans?|deposits?|assets?|revenue|income|profit|earnings)\b).*(?:(?<!how fast )\bare we (?:really )?growing\b|\b(?:are|do) (?:members|customers) (?:choosing|choose|picking) us\b|\bgrowing and\b[^.?!]*\bchoosing us\b|\b(?:membership|member) (?:health|scorecard|report card|overview)\b|\bhow (?:healthy|strong) is (?:our )?(?:membership|member base)\b|\bdoes the credit union have a future\b)/i;
export const AGE_MIX_ASK = /\b(?:member|membership|customer) age (?:mix|profile|makeup|breakdown|distribution)\b|\bage (?:mix|profile|makeup) of (?:our )?(?:members|membership|customers)\b|\b(?:new|young|younger|joining) (?:members|customers)\b[^.?!]*\bunder 35\b|\bunder 35\b[^.?!]*\b(?:members|customers|joining|joiners|share)\b|\b(?:ageing|aging) (?:membership|member base|customer base)\b|\bare we (?:attracting|getting|signing|bringing in) (?:younger|young)\b|\bhow old are our (?:members|customers)\b/i;
export const PRIMARY_ASK = /\bprimary financial institution\b|\bpfi\b|\b(?:primary|main) (?:bank|financial institution|relationship)\b|\bas their (?:primary|main) (?:bank|institution)\b|\bwho (?:uses|use) us as\b/i;
export const NPS_ASK = /^(?!.*\b(?:targets?|goals?)\b).*(?:\bnps\b|\bnet promoter(?: score)?\b|\bmember satisfaction\b|\bcustomer satisfaction\b|\bsatisfaction (?:scores?|surveys?)\b|\bare (?:members|customers) (?:happy|satisfied)\b|\bdetractors?\b)/i;
export const DESTINATION_ASK = /\bwhere (?:do|did|are|have|will) (?:(?:our|the) )?(?:departing |leaving |former |lost )?(?:members|customers)\b[^.?!]*\b(?:go|went|going|gone|move|moved|moving|leave|left|leaving)\b|\bwhere (?:are|is) (?:the money|our members|our customers) going\b|\b(?:members|customers) (?:who )?(?:left|leave|leaving|moved) (?:for|to)\b[^.?!]*\b(?:fintechs?|banks?|credit unions?)\b|\b(?:losing|lost|leaving) (?:members |customers )?to (?:fintechs?|big banks?|banks?|other credit unions?|competitors?)\b|\bwhich (?:banks?|institutions?|competitors?) (?:are )?(?:taking|winning|getting)\b|\bwhere (?:they|members|customers) go\b/i;
const NEW_ASKS = [GROWTH_VIEW_ASK, AGE_MIX_ASK, PRIMARY_ASK, NPS_ASK, DESTINATION_ASK];

const branchAsk = (b: string) => askLink(`Show membership at ${b}`);
const reasonAsk = (r: string) => askLink(`Show members who left: ${r.toLowerCase()}`);
const monthAsk = (m: string) => askLink(`Show membership changes in ${m}`);
const ageAsk = (a: string) => askLink(`Show members aged ${a} by branch`);
const noLoanAsk = (a: string, b: string) => askLink(`Show members aged ${a} at ${b} without a loan`);
const col = (field: string, headerName: string, type: 'text' | 'count' = 'text') => ({ field, headerName, type });
/** A column with a width, for the answers that must fit beside the panel at 1024 pixels. */
const colw = (field: string, headerName: string, width: number, type: 'text' | 'count' = 'text') => ({ field, headerName, type, width });
/** Name the lowest only when it is clearly apart: otherwise the figures are even and saying so is the finding. */
const YOUNG: string[] = ['18–24', '25–34'];
const apart = <T,>(rows: T[], by: (r: T) => number, gap: number) => {
  const sorted = [...rows].sort((a, b) => by(a) - by(b));
  return sorted.length > 1 && by(sorted[1]!) - by(sorted[0]!) >= gap ? sorted[0]! : null;
};

/** apps: membership applications (ESP phase 7), where loaded. */
export function membershipModule(svc: MembershipService, apps: EngagementService | null = null): ModuleSpec {
  const scope = (ctx: ModuleContext) => ({ purviewBranches: ctx.purviewBranches });
  const spec: ModuleSpec = {
    id: 'membership',
    prefix: 'mem',
    agent: 'Membership',
    request: new RegExp(`${MEM_DRILL.source}|${APPLICATION_REQUEST.source}|${NEW_ASKS.map((r) => r.source).join('|')}|${/\b(member|customer|membership) (attrition|churn|growth|exits?)\b|\battrition rate\b|\bchurn rate\b|\b(members|customers) (who )?(left|leave|leaving|closed)\b(?!.*\b(follow-?ups?|draft|at risk)\b)|\bwhy (did|do|are) (members|customers) (leave|leaving)|\bclosed memberships?\b|\bnet (member |customer )?growth\b|\bhow fast are we (really )?growing\b|\bbranch(es)? (are |is )?(growing|shrinking)( fastest| most)?\s*\??\s*$|\bpenetration\b|\bproducts? per (member|customer)\b|\bcross-?sell ratio\b|\brelationship depth\b|\b(members|customers) (with|have|has) (checking|a loan|loans|direct deposit)\b|\bshare of (members|customers) with\b|\bdigital (adoption|penetration)\b|\bnew (members|customers) (stay|stick|staying|leave|leaving|doing)\b/.source}`, 'i'),
    exact: new RegExp([MEM_DRILL, ...NEW_ASKS].map((r) => `(?:${r.source})`).join('|'), 'i'),
    noAccess: NO_ACCESS,
    sources: [
      { kind: 'table', label: 'Member history (month-end)', ref: 'table:hist_party_month' },
      { kind: 'table', label: 'Member penetration (month-end)', ref: 'table:hist_member_month' },
    ],
    prompt: ({ tenant, user, title }) => `You are the Membership agent inside Kinective Data Intelligence (DI) for ${tenant}. ${user} (${title}) looks after membership growth. DI has who joined, who left (from the core's closed-membership extract, with the reason recorded), the member count at each month-end, and how many members hold checking, a loan, direct deposit and active digital banking, by branch and age band. Most credit unions lose ${MEMBERSHIP_BENCHMARKS.attritionPct[0]}% to ${MEMBERSHIP_BENCHMARKS.attritionPct[1]}% of members a year and grow ${MEMBERSHIP_BENCHMARKS.netGrowthPct[0]}% to ${MEMBERSHIP_BENCHMARKS.netGrowthPct[1]}% net.

- "How fast are we growing?", "what's our attrition rate?", "net member growth": mem_growth.
- "Why are members leaving?", "closed memberships": mem_exits.
- "Which branches are growing?", "attrition by branch": mem_branches.
- "What share of members have checking?", "products per member", "penetration by age": mem_penetration with focus.
- "Are new members staying?": mem_new_members.
- "Are we growing and are members choosing us?", "how healthy is our membership": mem_overview (growth, age of new members, products per member, primary bank, attrition and where members go, NPS in one table).
- "What is our member age mix?", "are we getting younger members?", "how many new members are under 35?": mem_age_mix.
- "What is our PFI rate?", "how many members use us as their main bank?": mem_primary.
- "What is our NPS?", "are members satisfied?", "what do detractors say?": mem_nps.
- "Where do members go when they leave?", "are we losing members to fintechs?": mem_destinations.
- "How many membership applications did we get?", "where do applications drop out?", "abandoned online applications", "are any applicants already members?": mem_applications.
- You only read. For named members at risk of leaving, offer the Relationship Manager's at-risk list.`,
    plan: (text) => {
      const t = text.toLowerCase();
      const asked = MEM_DRILL.exec(text.trim());
      if (asked?.[7]) return { tool: 'mem_nps', args: { branch: asked[7] } };
      if (asked) return { tool: 'mem_drill', args: { branch: asked[1], reason: asked[2], month: asked[3], age: asked[4] ?? asked[5], no_loan_at: asked[6] } };
      if (APPLICATION_REQUEST.test(text)) return { tool: 'mem_applications', args: {} };
      if (NPS_ASK.test(text)) return { tool: 'mem_nps', args: {} };
      if (PRIMARY_ASK.test(text)) return { tool: 'mem_primary', args: {} };
      if (DESTINATION_ASK.test(text)) return { tool: 'mem_destinations', args: {} };
      if (AGE_MIX_ASK.test(text)) return { tool: 'mem_age_mix', args: {} };
      if (GROWTH_VIEW_ASK.test(text)) return { tool: 'mem_overview', args: {} };
      if (/\bnew (members|customers)\b.*\b(stay|stick|leav|doing)|first year/.test(t)) return { tool: 'mem_new_members', args: {} };
      if (/why|reason|closed memberships?/.test(t)) return { tool: 'mem_exits', args: {} };
      if (/penetration|products? per|cross-?sell|depth|(with|have|has) (checking|a loan|loans|direct deposit)|share of (members|customers)|digital/.test(t)) return { tool: 'mem_penetration', args: { focus: /\bage|young|older|generation|senior/.test(t) ? 'age' : /branch/.test(t) ? 'branch' : 'overall' } };
      if (/branch/.test(t)) return { tool: 'mem_branches', args: {} };
      return { tool: 'mem_growth', args: {} };
    },
    tools: [
      {
        name: 'mem_drill',
        description: 'The next level of a membership answer: pass one of branch (a branch’s months, reasons for leaving and age bands), reason (where members left for that reason, and who left most recently), month (such as Sep 2026: joins and exits by branch and the reasons) or age (an age band such as 25–34, by branch). Pass age with no_loan_at, a branch, to list that branch’s members of that age who have no loan.',
        input: z.object({ branch: z.string().max(60).optional(), reason: z.string().max(60).optional(), month: z.string().max(20).optional(), age: z.string().max(40).optional(), no_loan_at: z.string().max(60).optional() }).strict(),
        run: async (a: { branch?: string; reason?: string; month?: string; age?: string; no_loan_at?: string }, ctx: ModuleContext) => {
          guard(ctx);
          const mine = ctx.purviewBranches;
          if (a.branch) {
            const name = (await svc.branches(scope(ctx))).find((b) => b.branch.toLowerCase() === a.branch!.toLowerCase())?.branch;
            if (!name) return { text: `${a.branch} isn’t one of your branches.` };
            const one = { purviewBranches: [name] };
            const [g, x, p, all, row, pAll] = await Promise.all([svc.growth(one), svc.exits(one), svc.penetration(one), svc.growth(scope(ctx)), svc.branches(one), svc.penetration(scope(ctx))]);
            const top = x.reasons[0];
            const b = row[0]!;
            const cols = [col('checking', 'Checking'), col('loan', 'A loan'), col('ppm', 'Products each')];
            return {
              text: `**${name}** ${b.net >= 0 ? 'grew' : 'shrank'} **${p1(Math.abs(b.netGrowthPct))}** over the year (${signed(b.net)} members, to ${n0(b.members)}), with attrition of **${p1(b.attritionPct)}** against ${p1(all.attritionPct)} across ${mine ? 'your branches' : 'the credit union'}.${top ? ` The most common reason recorded was **${top.reason.toLowerCase()}** (${p1(top.pct)}), and ${p1(x.firstYearPct)} had been members under a year.` : ''} Members here hold ${p.now.productsPerMember.toFixed(2)} products each, against ${pAll.now.productsPerMember.toFixed(2)} overall.`,
              blocks: [
                moduleTable(spec, `${name} by month`, ctx.runId, 'mem.branch.months', [col('month', 'Month'), col('joined', 'Joined', 'count'), col('left', 'Left', 'count'), col('net', 'Net'), col('members', 'Members', 'count')], g.months.slice(-12).map((m) => ({ month: m.label, joined: m.joined, left: m.left, net: signed(m.net), members: m.members }))),
                withRowActions(moduleTable(spec, `Why members left ${name}`, ctx.runId, 'mem.branch.exits', [col('reason', 'Reason'), col('count', 'Members', 'count'), col('pct', 'Share')], x.reasons.map((r) => ({ reason: r.reason, count: r.count, pct: p1(r.pct) }))), x.reasons.map((r) => ({ link: reasonAsk(r.reason) }))),
                withRowActions(moduleTable(spec, `${name} by age band`, ctx.runId, 'mem.branch.age', [col('band', 'Age'), col('members', 'Members', 'count'), ...cols], p.ages.map((r) => ({ band: r.band, members: r.members, checking: p1(r.checking), loan: p1(r.loan), ppm: r.productsPerMember.toFixed(2) }))), p.ages.map((r) => ({ link: ageAsk(r.band) }))),
              ],
              suggestions: ['Show members at risk of leaving', 'Are new members staying?'],
            };
          }
          if (a.reason) {
            const d = await svc.exitDetail(a.reason, scope(ctx));
            if (!d) return { text: `No members in your view left for “${a.reason}” in the last twelve months.` };
            const young = [...d.byBranch].filter((r) => r.count >= 20).sort((x, y) => y.firstYearPct - x.firstYearPct)[0];
            return {
              text: `**${n0(d.total)}** memberships closed in the last twelve months with the reason **${d.reason.toLowerCase()}**; ${p1(d.firstYearPct)} had been members under a year.${young && d.byBranch.length > 1 ? ` **${young.branch}** has the highest under-a-year share (${p1(young.firstYearPct)}), which points at onboarding there.` : ''}`,
              blocks: [
                withRowActions(moduleTable(spec, `Left for ${d.reason.toLowerCase()}, by branch`, ctx.runId, 'mem.reason.branches', [col('branch', 'Branch'), col('count', 'Members', 'count'), col('pct', 'Share'), col('first', 'Under a year')], d.byBranch.map((r) => ({ branch: r.branch, count: r.count, pct: p1(r.pct), first: p1(r.firstYearPct) }))), d.byBranch.map((r) => ({ link: branchAsk(r.branch) }))),
                moduleTable(spec, `How long they had been members`, ctx.runId, 'mem.reason.tenure', [col('band', 'Member for'), col('count', 'Members', 'count'), col('pct', 'Share')], d.tenure.map((r) => ({ band: r.band, count: r.count, pct: p1(r.pct) }))),
              ],
              suggestions: ['Show members at risk of leaving', 'Are new members staying?'],
            };
          }
          if (a.month) {
            const g = await svc.growth(scope(ctx));
            const m = g.months.find((x) => x.label.toLowerCase() === a.month!.toLowerCase());
            const d = m ? await svc.monthDetail(m.month, scope(ctx)) : null;
            if (!m || !d) return { text: `DI has no membership history for ${a.month}.` };
            const worst = [...d.branches].sort((x, y) => x.net - y.net)[0]!;
            return {
              text: `In **${d.label}** ${n0(m.joined)} members joined and ${n0(m.left)} left, a net ${signed(m.net)}, to ${n0(m.members)}.${d.branches.length > 1 ? ` ${worst.branch} was the weakest branch (${signed(worst.net)}).` : ''}${d.reasons[0] ? ` The most common reason recorded was ${d.reasons[0].reason.toLowerCase()} (${n0(d.reasons[0].count)}).` : ''}`,
              blocks: [
                withRowActions(moduleTable(spec, `${d.label} by branch`, ctx.runId, 'mem.month.branches', [col('branch', 'Branch'), col('joined', 'Joined', 'count'), col('left', 'Left', 'count'), col('net', 'Net'), col('members', 'Members', 'count')], d.branches.map((r) => ({ branch: r.branch, joined: r.joined, left: r.left, net: signed(r.net), members: r.members }))), d.branches.map((r) => ({ link: branchAsk(r.branch) }))),
                ...(d.reasons.length ? [withRowActions(moduleTable(spec, `Why members left in ${d.label}`, ctx.runId, 'mem.month.exits', [col('reason', 'Reason'), col('count', 'Members', 'count'), col('pct', 'Share')], d.reasons.map((r) => ({ reason: r.reason, count: r.count, pct: p1(r.pct) }))), d.reasons.map((r) => ({ link: reasonAsk(r.reason) })))] : []),
              ],
              suggestions: [`Show membership at ${worst.branch}`, 'Why are members leaving?'],
            };
          }
          const exact = a.age ? ageBand(a.age) : null;
          const band = exact ?? (a.age ? bandHolding(a.age) : null);
          const falls = band && !exact ? `${a.age!.trim()} falls in the ${band} band. ` : '';
          if (a.age && !band) {
            return { text: `DI groups members by age as ${MEMBER_AGE_BANDS.slice(0, -1).join(', ')} and ${MEMBER_AGE_BANDS.at(-1)}. Which one do you mean?`, suggestions: MEMBER_AGE_BANDS.map((b) => `Show members aged ${b} by branch`) };
          }
          if (band && a.no_loan_at) {
            const name = (await svc.branches(scope(ctx))).find((b) => b.branch.toLowerCase() === a.no_loan_at!.toLowerCase())?.branch;
            const d = name ? await svc.withoutLoan(band, name, scope(ctx)) : null;
            if (!name || !d) return { text: `${a.no_loan_at} isn’t one of your branches.` };
            const held = d.total - d.reachable;
            return {
              text: `**${n0(d.total)}** members aged ${band} at **${name}** have no loan.${held ? ` ${n0(held)} shouldn’t be contacted now (they opted out or were contacted recently), which leaves ${n0(d.reachable)}.` : ''}${d.members.length ? ` ${d.members.length < d.reachable ? `Here are the ${d.members.length} with the most on deposit` : 'Here they are'}; open one to see their record.` : ''} Counted from today’s records, so it can differ slightly from the month-end table.`,
              blocks: d.members.length ? [aboutPeople(moduleTable(spec, `Aged ${band} at ${name}, no loan`, ctx.runId, 'mem.age.noloan', [col('name', 'Member'), col('age', 'Age', 'count'), col('since', 'Member since'), col('accounts', 'Deposit accounts', 'count'), { field: 'balance', headerName: 'On deposit', type: 'currency' as const }], d.members.map((m) => ({ name: m.name, age: m.age, since: m.since, accounts: m.accounts, balance: Math.round(m.balance) }))), d.members.map((m) => m.partyId))] : [],
              suggestions: [`Show membership at ${name}`, `Show members aged ${band} by branch`],
            };
          }
          if (band) {
            const [p, all] = await Promise.all([svc.penetration(scope(ctx), band), svc.penetration(scope(ctx))]);
            if (!p.now.members) return { text: `DI has no members aged ${band} in your view.` };
            const thin = [...p.branches].sort((x, y) => x.loan - y.loan)[0]!;
            return {
              text: `${falls}Members aged **${band}** number ${n0(p.now.members)}: ${p1(p.now.checking)} have checking, ${p1(p.now.loan)} a loan and ${p1(p.now.digital)} are active on digital banking, with ${p.now.productsPerMember.toFixed(2)} products each against ${all.now.productsPerMember.toFixed(2)} for all members.${p.branches.length > 1 ? ` ${thin.branch} has the fewest with a loan (${p1(thin.loan)}).` : ''} Open a branch to see who has no loan.`,
              blocks: [withRowActions(moduleTable(spec, `Members aged ${band}, by branch`, ctx.runId, 'mem.age.branches', [col('branch', 'Branch'), col('members', 'Members', 'count'), col('checking', 'Checking'), col('loan', 'A loan'), col('digital', 'Digital, active'), col('ppm', 'Products each')], p.branches.map((r) => ({ branch: r.branch, members: r.members, checking: p1(r.checking), loan: p1(r.loan), digital: p1(r.digital), ppm: r.productsPerMember.toFixed(2) }))), p.branches.map((r) => ({ link: noLoanAsk(band, r.branch) })))],
              suggestions: ctx.modules.includes('campaigns') ? [`Build an audience of members aged ${band} without a loan`] : [],
            };
          }
          return { text: 'Say which branch, reason, month or age band to look at.' };
        },
      },
      {
        name: 'mem_applications',
        description: 'Applications to join (a bank: to open a first account) over the last 12 months: started, opened and the share opened, by channel and branch; denials by reason; online applications abandoned; the median days from applying to opening; applications still waiting; and applicants who are already members.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx: ModuleContext) => {
          guard(ctx);
          if (!apps) return { text: 'Membership applications aren’t loaded for this institution yet.' };
          const a = await apps.applications(12, ctx.purviewBranches ?? undefined);
          if (!a) return { text: 'Membership applications aren’t loaded for this institution yet.' };
          const online = a.byChannel.find((c) => c.name === 'Online');
          const branch = a.byChannel.find((c) => c.name === 'Branch');
          const denied = a.byChannel.reduce((s, c) => s + c.denied, 0);
          const dup = (a.alreadyMembers['Confirmed'] ?? 0) + (a.alreadyMembers['Possible match'] ?? 0);
          return {
            text: [
              `Over the 12 months to ${new Date(`${a.asOf}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })}, **${n0(a.total)} applications** were started and **${n0(a.opened)} opened (${p1(a.openedPct)})**${a.medianDays === 0 ? ', most the day they applied' : a.medianDays !== null ? `, a median of ${a.medianDays} ${a.medianDays === 1 ? 'day' : 'days'} after applying` : ''}.`,
              online && branch ? `Online, ${p1(online.openedPct)} opened and ${n0(online.abandoned)} were abandoned part-way; in the branches, ${p1(branch.openedPct)} opened.` : '',
              denied ? `${n0(denied)} were denied${a.denials[0] ? `, most for ${a.denials[0].reason.charAt(0).toLowerCase()}${a.denials[0].reason.slice(1)} (${n0(a.denials[0].count)})` : ''}.` : '',
              a.waiting.length ? `${n0(a.waiting.length)} ${a.waiting.length === 1 ? 'is' : 'are'} still waiting, the oldest since ${new Date(`${a.waiting[0]!.applied}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })}.` : '',
              dup ? `${n0(dup)} applicants matched someone already on file${a.alreadyMembers['Possible match'] ? `, ${n0(a.alreadyMembers['Possible match'])} under a familiar form of their name to review` : ''}.` : '',
            ].filter(Boolean).join(' '),
            blocks: [
              moduleTable(spec, 'Applications by channel, last 12 months', ctx.runId, 'membership.applications.channel', [{ field: 'name', headerName: 'Channel', type: 'text' }, { field: 'started', headerName: 'Started', type: 'count' }, { field: 'opened', headerName: 'Opened', type: 'count' }, { field: 'rate', headerName: 'Share opened', type: 'text' }, { field: 'abandoned', headerName: 'Abandoned', type: 'count' }, { field: 'denied', headerName: 'Denied', type: 'count' }, { field: 'withdrawn', headerName: 'Withdrawn', type: 'count' }, { field: 'waiting', headerName: 'Waiting', type: 'count' }], a.byChannel.map((c) => ({ ...c, rate: p1(c.openedPct) }))),
              moduleTable(spec, 'Applications by branch, last 12 months', ctx.runId, 'membership.applications.branch', [{ field: 'name', headerName: 'Branch', type: 'text' }, { field: 'started', headerName: 'Started', type: 'count' }, { field: 'opened', headerName: 'Opened', type: 'count' }, { field: 'rate', headerName: 'Share opened', type: 'text' }, { field: 'denied', headerName: 'Denied', type: 'count' }], a.byBranch.map((c) => ({ ...c, rate: p1(c.openedPct) }))),
              ...(a.denials.length ? [moduleTable(spec, 'Denied, by reason', ctx.runId, 'membership.applications.denials', [{ field: 'reason', headerName: 'Reason', type: 'text' }, { field: 'count', headerName: 'Applications', type: 'count' }], a.denials)] : []),
            ],
            sources: [{ kind: 'table', label: 'Membership applications', ref: 'table:cdm_membership_application' }],
          };
        },
      },
      {
        name: 'mem_growth',
        description: 'Net member growth and the annual attrition rate over the last twelve months, with joins and exits by month.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          guard(ctx);
          const g = await svc.growth(scope(ctx));
          const [lo, hi] = MEMBERSHIP_BENCHMARKS.attritionPct;
          const pace = g.priorNet === null ? '' : g.net > g.priorNet * 1.1 ? ` Growth is faster than the year before (${signed(g.net)}, from ${signed(g.priorNet)}).` : g.net < g.priorNet * 0.9 ? ` Growth is slower than the year before (${signed(g.net)}, from ${signed(g.priorNet)}).` : '';
          return {
            text: `Membership grew **${p1(g.netGrowthPct)}** over the year to ${g.latest.label}, to **${n0(g.members)}** members: **${n0(g.joined)}** joined and **${n0(g.left)}** left. Annual attrition is **${p1(g.attritionPct)}**, ${g.attritionPct < lo ? 'below' : g.attritionPct > hi ? 'above' : 'within'} the ${lo}–${hi}% most credit unions see.${pace}`,
            blocks: [withRowActions(moduleTable(spec, 'Joins, exits and members by month', ctx.runId, 'mem.growth', [{ field: 'month', headerName: 'Month', type: 'text' }, { field: 'joined', headerName: 'Joined', type: 'count' }, { field: 'left', headerName: 'Left', type: 'count' }, { field: 'net', headerName: 'Net', type: 'count' }, { field: 'members', headerName: 'Members', type: 'count' }], g.months.slice(-12).map((m) => ({ month: m.label, joined: m.joined, left: m.left, net: m.net, members: m.members }))), g.months.slice(-12).map((m) => ({ link: monthAsk(m.label) })))],
            suggestions: ['Why are members leaving?', 'Which branches are growing?'],
          };
        },
      },
      {
        name: 'mem_exits',
        description: 'Why members left over the last twelve months, by reason recorded at closing, and the share who left in their first year.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          guard(ctx);
          const x = await svc.exits(scope(ctx));
          const [a, b] = x.reasons;
          const fintech = x.reasons.find((r) => /bank or fintech/i.test(r.reason));
          return {
            text: `**${n0(x.total)}** memberships closed in the last twelve months. The most common reason was **${a?.reason.toLowerCase() ?? 'not recorded'}** (${p1(a?.pct ?? 0)})${b ? `, then ${b.reason.toLowerCase()} (${p1(b.pct)})` : ''}.${fintech && fintech !== a ? ` ${p1(fintech.pct)} moved to a bank or fintech.` : ''} **${p1(x.firstYearPct)}** left within their first year, which is where onboarding helps most. Reasons are what the core recorded at closing.`,
            blocks: [withRowActions(moduleTable(spec, 'Why members left, last 12 months', ctx.runId, 'mem.exits', [{ field: 'reason', headerName: 'Reason', type: 'text' }, { field: 'count', headerName: 'Members', type: 'count' }, { field: 'pct', headerName: 'Share', type: 'text' }], x.reasons.map((r) => ({ reason: r.reason, count: r.count, pct: p1(r.pct) }))), x.reasons.map((r) => ({ link: reasonAsk(r.reason) })))],
            suggestions: ['Are new members staying?', 'Show members at risk of leaving'],
          };
        },
      },
      {
        name: 'mem_branches',
        description: 'Net growth and attrition by branch over the last twelve months.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          guard(ctx);
          const bs = await svc.branches(scope(ctx));
          const best = [...bs].sort((x, y) => y.netGrowthPct - x.netGrowthPct)[0]!;
          const worst = [...bs].sort((x, y) => y.attritionPct - x.attritionPct)[0]!;
          return {
            text: bs.length === 1 ? `${best.branch} ${best.net >= 0 ? 'grew' : 'shrank'} ${p1(Math.abs(best.netGrowthPct))} over the year (${signed(best.net)} members), with attrition of ${p1(best.attritionPct)}.` : `**${best.branch}** grew fastest, **${p1(best.netGrowthPct)}** over the year. **${worst.branch}** loses the most, **${p1(worst.attritionPct)}** a year.`,
            blocks: [withRowActions(moduleTable(spec, 'Membership by branch, last 12 months', ctx.runId, 'mem.branches', [{ field: 'branch', headerName: 'Branch', type: 'text' }, { field: 'members', headerName: 'Members', type: 'count' }, { field: 'joined', headerName: 'Joined', type: 'count' }, { field: 'left', headerName: 'Left', type: 'count' }, { field: 'growth', headerName: 'Net growth', type: 'text' }, { field: 'attrition', headerName: 'Attrition', type: 'text' }], bs.map((b) => ({ branch: b.branch, members: b.members, joined: b.joined, left: b.left, growth: p1(b.netGrowthPct), attrition: p1(b.attritionPct) }))), bs.map((b) => ({ link: branchAsk(b.branch) })))],
          };
        },
      },
      {
        name: 'mem_penetration',
        description: 'Relationship depth at the latest month-end: share of members with checking, a loan, direct deposit and active digital banking, and products per member; overall with a year earlier, by branch, or by age band.',
        input: z.object({ focus: z.enum(['overall', 'branch', 'age']).default('overall') }).strict(),
        run: async (a: { focus: 'overall' | 'branch' | 'age' }, ctx) => {
          guard(ctx);
          const p = await svc.penetration(scope(ctx));
          const cols = [{ field: 'checking', headerName: 'Checking', type: 'text' as const }, { field: 'loan', headerName: 'A loan', type: 'text' as const }, { field: 'dd', headerName: 'Direct deposit', type: 'text' as const }, { field: 'digital', headerName: 'Digital, active', type: 'text' as const }, { field: 'ppm', headerName: 'Products per member', type: 'text' as const }];
          const row = (d: { members: number; checking: number; loan: number; directDeposit: number; digital: number; productsPerMember: number }) => ({ members: d.members, checking: p1(d.checking), loan: p1(d.loan), dd: p1(d.directDeposit), digital: p1(d.digital), ppm: d.productsPerMember.toFixed(2) });
          const n = p.now;
          const lead = `At ${p.label}, **${p1(n.checking)}** of members have checking, **${p1(n.loan)}** a loan and **${p1(n.directDeposit)}** direct deposit; **${p1(n.digital)}** are active on digital banking, and members hold **${n.productsPerMember.toFixed(2)}** products each${p.yearAgo ? ` (${p.yearAgo.productsPerMember.toFixed(2)} a year earlier)` : ''}.`;
          if (a.focus === 'age') {
            const lowLoan = [...p.ages].sort((x, y) => x.loan - y.loan)[0]!;
            const peak = [...p.ages].sort((x, y) => y.productsPerMember - x.productsPerMember)[0]!;
            const lowDigital = [...p.ages].sort((x, y) => x.digital - y.digital)[0]!;
            return {
              text: `${lead} Relationships are deepest at **${peak.band}** (${peak.productsPerMember.toFixed(2)} products). Only **${p1(lowLoan.loan)}** of members aged ${lowLoan.band} have a loan, and **${lowDigital.band}** is least digital (${p1(lowDigital.digital)}).`,
              // Each age band can become an audience of its members without a loan, for the marketing platform (D6).
              blocks: [withRowActions(moduleTable(spec, 'Penetration by age band', ctx.runId, 'mem.penetration.age', [{ field: 'band', headerName: 'Age', type: 'text' }, { field: 'members', headerName: 'Members', type: 'count' }, ...cols], p.ages.map((x) => ({ band: x.band, ...row(x) }))), p.ages.map((x) => ({ link: ageAsk(x.band) })))],
              suggestions: ctx.modules.includes('campaigns') ? [`Build an audience of members aged ${lowLoan.band} without a loan`] : [],
            };
          }
          if (a.focus === 'branch') {
            const deep = [...p.branches].sort((x, y) => y.productsPerMember - x.productsPerMember)[0]!;
            const thin = [...p.branches].sort((x, y) => x.productsPerMember - y.productsPerMember)[0]!;
            return {
              text: `${lead}${p.branches.length > 1 ? ` **${deep.branch}** has the deepest relationships (${deep.productsPerMember.toFixed(2)} products) and **${thin.branch}** the thinnest (${thin.productsPerMember.toFixed(2)}).` : ''}`,
              blocks: [withRowActions(moduleTable(spec, 'Penetration by branch', ctx.runId, 'mem.penetration.branch', [{ field: 'branch', headerName: 'Branch', type: 'text' }, { field: 'members', headerName: 'Members', type: 'count' }, ...cols], p.branches.map((x) => ({ branch: x.branch, ...row(x) }))), p.branches.map((x) => ({ link: branchAsk(x.branch) })))],
            };
          }
          return {
            text: lead,
            blocks: [moduleTable(spec, 'Member penetration', ctx.runId, 'mem.penetration', [{ field: 'when', headerName: 'Month-end', type: 'text' }, { field: 'members', headerName: 'Members', type: 'count' }, ...cols], [{ when: p.label, ...row(n) }, ...(p.yearAgo ? [{ when: 'A year earlier', ...row(p.yearAgo) }] : [])])],
            suggestions: ['Show penetration by age band', 'Which branches have the deepest relationships?'],
          };
        },
      },
      {
        name: 'mem_new_members',
        description: 'Members who joined in the last twelve months: how many already left, and the share of those staying with checking and a loan, and their products per member.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          guard(ctx);
          const [nm, p] = await Promise.all([svc.newMembers(scope(ctx)), svc.penetration(scope(ctx))]);
          return {
            text: `**${n0(nm.joined)}** members joined in the last twelve months and **${n0(nm.left)}** (${p1(nm.leftPct)}) have already left. Of those staying, **${p1(nm.checking)}** have checking and **${p1(nm.loan)}** a loan, with **${nm.productsPerMember.toFixed(2)}** products each, against ${p.now.productsPerMember.toFixed(2)} for all members.${p.now.productsPerMember - nm.productsPerMember >= 0.15 ? ' Onboarding follow-ups in the first 90 days are where that gap closes.' : ' Those who stay are already about as deep as established members; the work is keeping the ones who leave early.'}`,
            blocks: [moduleTable(spec, 'New members, last 12 months', ctx.runId, 'mem.new', [{ field: 'item', headerName: 'Measure', type: 'text' }, { field: 'value', headerName: 'New members', type: 'text' }, { field: 'all', headerName: 'All members', type: 'text' }], [
              { item: 'Have checking', value: p1(nm.checking), all: p1(p.now.checking) },
              { item: 'Have a loan', value: p1(nm.loan), all: p1(p.now.loan) },
              { item: 'Products per member', value: nm.productsPerMember.toFixed(2), all: p.now.productsPerMember.toFixed(2) },
              { item: 'Already left', value: `${n0(nm.left)} of ${n0(nm.joined)}`, all: '—' },
            ])],
            suggestions: ['Show my overdue onboarding touch points'],
          };
        },
      },
      {
        name: 'mem_overview',
        description: 'Whether the membership is growing and members are choosing us, in one table: net growth and attrition, how many new members are under 35, products per member, how many use us as their main bank, where leavers go, and NPS.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          guard(ctx);
          const [g, age, p, pfi, dest, nps] = await Promise.all([svc.growth(scope(ctx)), svc.ageMix(scope(ctx)), svc.penetration(scope(ctx)), svc.primary(scope(ctx)), svc.destinations(scope(ctx)), svc.nps(scope(ctx), 1)]);
          const [lo, hi] = MEMBERSHIP_BENCHMARKS.attritionPct;
          const [glo, ghi] = MEMBERSHIP_BENCHMARKS.netGrowthPct;
          const watch: string[] = [];
          const nsign = (v: number) => (v > 0 ? `+${v.toFixed(0)}` : v.toFixed(0));
          if (g.netGrowthPct < glo) watch.push(`growth is ${g.netGrowthPct < 0 ? 'negative' : 'thin'} (${p1(g.netGrowthPct)})`);
          if (g.attritionPct > hi) watch.push(`attrition is above the usual range (${p1(g.attritionPct)})`);
          const young = age.joined.youngPct;
          const youngBefore = age.joinedBefore.total ? age.joinedBefore.youngPct : null;
          if (youngBefore !== null && young <= youngBefore - 3) watch.push(`fewer new members are under 35 (${p1(young)}, from ${p1(youngBefore)})`);
          if (nps && targetStatus('nps', nps.nps) === 'below') watch.push(`NPS is below its target (${nsign(nps.nps)}, target ${String(BRANCH_TARGETS.nps.target).replace(/^(\d)/, '+$1')})`);
          const fintech = dest.places.find((d) => d.where === 'A fintech or neobank');
          const rows = [
            { measure: 'Net member growth', now: `${g.net >= 0 ? '+' : '−'}${n0(Math.abs(g.net))} (${g.netGrowthPct >= 0 ? '+' : '−'}${p1(Math.abs(g.netGrowthPct))})`, then: `${n0(g.members)} members`, reads: g.netGrowthPct < glo ? 'Below the usual range' : g.netGrowthPct > ghi ? 'Above the usual range' : `Within the usual ${glo}–${ghi}%`, ask: 'How fast are we growing?' },
            { measure: 'New members under 35', now: age.joined.total ? p1(young) : '—', then: youngBefore === null ? `${n0(age.joined.total)} joined` : `${p1(youngBefore)} the year before`, reads: age.now ? `${p1(age.now.youngPct)} of all members are under 35` : '—', ask: 'What is our member age mix?' },
            { measure: 'Products per member', now: p.now.productsPerMember.toFixed(2), then: p.yearAgo ? `${p.yearAgo.productsPerMember.toFixed(2)} a year earlier` : '—', reads: `${p1(p.now.checking)} have checking, ${p1(p.now.loan)} a loan`, ask: 'Show products per member by age band' },
            { measure: 'Main bank (PFI)', now: pfi ? p1(pfi.all.pfi) : '—', then: pfi ? `${p1(pfi.newMembers.pfi)} of new members` : 'Not loaded', reads: pfi ? `${p1(pfi.all.directDeposit)} have direct deposit` : '—', ask: 'What is our PFI rate?' },
            { measure: 'Attrition', now: p1(g.attritionPct), then: `${n0(g.left)} left in 12 months`, reads: fintech && dest.named ? `${p1(fintech.pct)} of those we can place went to a fintech (simulated)` : g.attritionPct > hi ? 'Above the usual range' : g.attritionPct < lo ? 'Below the usual range' : `Within the usual ${lo}–${hi}%`, ask: 'Where do members go when they leave?' },
            { measure: 'Net Promoter Score', now: nps ? nsign(nps.nps) : '—', then: nps ? `${n0(nps.responses)} survey responses` : 'No surveys', reads: nps ? (targetStatus('nps', nps.nps) === 'below' ? `Below the target of ${BRANCH_TARGETS.nps.target}` : `Meets the target of ${BRANCH_TARGETS.nps.target}`) : '—', ask: 'What is our NPS?' },
          ];
          const block = moduleTable(spec, 'Are we growing, and are members choosing us?', ctx.runId, 'mem.overview', [colw('measure', 'Measure', 130), colw('now', 'Now', 92), colw('then', 'Context', 150), colw('reads', 'How it reads', 240)], rows.map(({ measure, now, then, reads }) => ({ measure, now, then, reads })));
          const who = ctx.purviewBranches ? (ctx.purviewBranches.length === 1 ? `**${ctx.purviewBranches[0]}:** ` : `**Your ${ctx.purviewBranches.length} branches:** `) : '';
          return {
            text: `${who}**${n0(g.members)} members**, ${g.net >= 0 ? 'up' : 'down'} **${p1(Math.abs(g.netGrowthPct))}** over the year (${signed(g.net)}). ${watch.length ? `Worth a look: ${watch.join('; ')}.` : 'Nothing here is outside its usual range.'} The table has the rest; open a row for the detail.`,
            blocks: [withRowActions(block, rows.map((r) => ({ link: askLink(r.ask) })))],
            suggestions: ['What is our member age mix?', 'Where do members go when they leave?', 'What is our NPS?'],
          };
        },
      },
      {
        name: 'mem_age_mix',
        description: 'The age mix of the membership: the share under 35 now, a year ago and three years ago, and how many of the members who joined in the last twelve months were under 35, against the year before.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          guard(ctx);
          const a = await svc.ageMix(scope(ctx));
          if (!a.now) return { text: 'DI has no member history to show the age mix from.' };
          const j = a.joined;
          const before = a.joinedBefore.total ? a.joinedBefore.youngPct : null;
          const trend = (now: number, then: number | null | undefined, when: string) => (then === null || then === undefined ? '' : ` ${Math.abs(now - then) < 0.05 ? `Level with ${when}` : `${now > then ? 'Up' : 'Down'} from ${p1(then)} ${when}`}.`);
          const younger = j.youngPct - a.now.youngPct;
          const slipping = before !== null && j.youngPct <= before - 3 ? ` Fewer of the new members are under 35 than a year ago (${p1(j.youngPct)} against ${p1(before)}), so watch it.` : '';
          const verdict = !j.total ? '' : Math.abs(younger) < 2 ? ` New members look much like the members we have.${slipping}` : younger < 0 ? ` New members are less likely to be under 35 than the membership today, so it keeps ageing.${slipping}` : ` New members are more likely to be under 35 than the membership today, so it is getting younger.${slipping}`;
          // The band that lost the most share over the year, when under-35s are slipping.
          const fell = a.yearAgo ? [...a.now.bands].map((b) => ({ band: b.band, now: b.pct, was: a.yearAgo!.bands.find((x) => x.band === b.band)?.pct ?? b.pct })).filter((b) => YOUNG.includes(b.band)).sort((x, y) => x.now - x.was - (y.now - y.was))[0] : undefined;
          const lead = a.yearAgo && a.now.youngPct <= a.yearAgo.youngPct - 1
            ? `Under-35s are slipping: **${p1(a.now.youngPct)}** of members, from ${p1(a.yearAgo.youngPct)} a year ago${fell && fell.now < fell.was ? `; **${fell.band}** fell most (${p1(fell.now)}, from ${p1(fell.was)})` : ''}.`
            : `**${p1(a.now.youngPct)}** of members are under 35.${trend(a.now.youngPct, a.yearAgo?.youngPct, 'a year ago')}`;
          const rows = a.now.bands.map((b) => {
            const was = a.yearAgo?.bands.find((x) => x.band === b.band);
            const joined = j.bands.find((x) => x.band === b.band);
            return { band: b.band, members: b.members, share: p1(b.pct), was: was ? p1(was.pct) : '—', joined: j.total ? p1(joined?.pct ?? 0) : '—' };
          });
          return {
            text: `${lead}${a.threeYearsAgo ? ` Three years ago it was ${p1(a.threeYearsAgo.youngPct)}.` : ''} Of the **${n0(j.total)}** who joined in the last twelve months (counting those who have left), **${p1(j.youngPct)}** were under 35${before === null ? '' : `, against ${p1(before)} the year before`}.${verdict} Open an age band to see it by branch.`,
            blocks: [withRowActions(moduleTable(spec, 'Members by age band', ctx.runId, 'mem.agemix', [col('band', 'Age'), col('members', 'Members', 'count'), col('share', 'Share'), col('was', 'A year ago'), col('joined', 'Joined, last 12 months')], rows), a.now.bands.map((b) => ({ link: ageAsk(b.band) })))],
            suggestions: ['Show penetration by age band', 'What is our NPS?'],
          };
        },
      },
      {
        name: 'mem_primary',
        description: 'How many members use us as their main bank: pay arrives by direct deposit and they hold an activated debit card. Overall, for new members, by branch and by age band.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          guard(ctx);
          const x = await svc.primary(scope(ctx));
          if (!x) return { text: 'Direct deposit and debit card records aren’t loaded for this institution yet.' };
          const low = apart(x.branches, (b) => b.pfi, 3);
          const lowAge = apart(x.ages, (a) => a.pfi, 3);
          const row = (name: string, field: string, r: { members: number; directDeposit: number; card: number; pfi: number }) => ({ [field]: name, members: r.members, dd: p1(r.directDeposit), card: p1(r.card), pfi: p1(r.pfi) });
          const cols = [colw('members', 'Members', 76, 'count'), colw('dd', 'Direct deposit', 92), colw('card', 'Debit card', 80), colw('pfi', 'PFI', 64)];
          const gap = x.all.pfi - x.newMembers.pfi;
          const apartFrom = [low ? `**${low.branch}** is lowest by branch (${p1(low.pfi)})` : '', lowAge ? `members aged **${lowAge.band}** by age (${p1(lowAge.pfi)})` : ''].filter(Boolean);
          const day = new Date(`${x.asOf}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
          return {
            text: `${x.branches.length === 1 ? `**${x.branches[0]!.branch}:** our` : 'Our'} PFI rate (members who use us as their main bank: pay by direct deposit and an activated debit card) is **${p1(x.all.pfi)}**. **${p1(x.all.directDeposit)}** have direct deposit and **${p1(x.all.card)}** an activated card. ${x.newMembers.members ? `Among members who joined in the last year it is **${p1(x.newMembers.pfi)}**${Math.abs(gap) >= 3 ? `, ${gap > 0 ? 'below' : 'above'} the rest` : ''}${gap >= 3 ? ', so onboarding is where to look' : ''}. ` : ''}${apartFrom.length ? `${apartFrom.join(', and ')}. ` : `It is even across ${x.branches.length > 1 ? 'branches and ages' : 'ages'}. `}Counted on ${n0(x.all.members)} members at ${day}.`,
            blocks: [
              ...(x.branches.length > 1 ? [withRowActions(moduleTable(spec, 'PFI, by branch', ctx.runId, 'mem.primary.branch', [colw('branch', 'Branch', 100), ...cols], x.branches.map((b) => row(b.branch, 'branch', b))), x.branches.map((b) => ({ link: branchAsk(b.branch) })))] : []),
              withRowActions(moduleTable(spec, 'PFI, by age band', ctx.runId, 'mem.primary.age', [colw('band', 'Age', 100), ...cols], x.ages.map((a) => row(a.band, 'band', a))), x.ages.map((a) => ({ link: ageAsk(a.band) }))),
            ],
            sources: [{ kind: 'table', label: 'Direct deposit and debit cards', ref: 'table:cdm_digital_usage' }],
            suggestions: ['Show my overdue onboarding touch points', 'Are new members staying?'],
          };
        },
      },
      {
        name: 'mem_nps',
        description: 'Net Promoter Score from the member surveys of the last twelve months: overall against the target, by quarter, branch and kind of survey, and the latest comments from detractors.',
        input: z.object({ branch: z.string().max(60).optional() }).strict(),
        run: async (a: { branch?: string }, ctx) => {
          guard(ctx);
          // One branch: its own NPS, quarters and detractors, from a row of the branch table.
          const named = a.branch ? (await svc.branches(scope(ctx))).find((b) => b.branch.toLowerCase() === a.branch!.toLowerCase())?.branch : undefined;
          if (a.branch && !named) return { text: `${a.branch} isn’t one of your branches.` };
          const x = await svc.nps(named ? { purviewBranches: [named] } : scope(ctx));
          const one = named ?? (ctx.purviewBranches?.length === 1 ? ctx.purviewBranches[0] : undefined);
          const npsTarget = String(BRANCH_TARGETS.nps.target).replace(/^(\d)/, '+$1');
          if (!x) return { text: named ? `${named} has no member surveys to work out a Net Promoter Score from.` : 'DI has no member surveys to work out a Net Promoter Score from.' };
          const status = targetStatus('nps', x.nps);
          const sign = (v: number) => (v > 0 ? `+${v.toFixed(0)}` : v.toFixed(0));
          const first = x.quarters[0];
          const last = x.quarters.at(-1);
          const moved = first && last && first !== last ? ` Over the year it has ${Math.abs(first.nps - last.nps) < 2 ? 'held steady' : first.nps > last.nps ? 'risen' : 'fallen'} (${last.label.toLowerCase()}: ${sign(last.nps)}; last 3 months: ${sign(first.nps)}).` : '';
          const weak = x.branches.length > 1 ? apart(x.branches, (b) => b.nps, 2) : null;
          const lowKind = x.kinds.length > 1 ? apart(x.kinds, (k) => k.nps, 2) : null;
          const even = x.branches.length > 1 && !weak ? ' It is even across branches' : '';
          const evenKind = x.kinds.length > 1 && !lowKind ? `${even ? ' and' : ' It is even'} across kinds of survey` : '';
          const nameBranchRow = (b: string) => askLink(`Show NPS and detractors at ${b}`);
          const blocks = [
            moduleTable(spec, 'NPS by quarter', ctx.runId, 'mem.nps.quarter', [colw('when', 'Period', 150), colw('nps', 'NPS', 56), colw('pro', 'Promoters', 84), colw('det', 'Detractors', 84), colw('k', 'Responses', 84, 'count')], x.quarters.map((q) => ({ when: q.label, nps: sign(q.nps), pro: p1(q.promotersPct), det: p1(q.detractorsPct), k: q.responses }))),
            ...(x.branches.length > 1 ? [withRowActions(moduleTable(spec, 'NPS by branch', ctx.runId, 'mem.nps.branch', [colw('branch', 'Branch', 130), colw('nps', 'NPS', 56), colw('det', 'Detractors', 90), colw('k', 'Responses', 90, 'count')], x.branches.map((b) => ({ branch: b.branch, nps: sign(b.nps), det: p1(b.detractorsPct), k: b.responses }))), x.branches.map((b) => ({ link: nameBranchRow(b.branch) })))] : []),
            moduleTable(spec, 'NPS by kind of survey', ctx.runId, 'mem.nps.kind', [colw('kind', 'Survey', 150), colw('nps', 'NPS', 56), colw('det', 'Detractors', 90), colw('k', 'Responses', 90, 'count')], x.kinds.map((k) => ({ kind: k.kind, nps: sign(k.nps), det: p1(k.detractorsPct), k: k.responses }))),
            ...(x.detractors.length ? [aboutPeople(moduleTable(spec, 'Latest comments from detractors', ctx.runId, 'mem.nps.detractors', [colw('name', 'Member', 130), ...(one ? [] : [colw('branch', 'Branch', 84)]), colw('score', 'Score', 54, 'count'), colw('comment', 'Comment', 260)], x.detractors.map((d) => ({ name: d.name, ...(one ? {} : { branch: d.branch }), score: d.score, comment: d.comment }))), x.detractors.map((d) => d.partyId))] : []),
          ];
          return {
            text: `${one ? `**${one}:** ` : 'Our '}NPS is **${sign(x.nps)}** over the last twelve months, from ${n0(x.responses)} survey responses (${p1(x.promotersPct)} promoters, ${p1(x.detractorsPct)} detractors). The target is ${npsTarget}: ${status === 'below' ? 'we are **below** it' : 'we **meet** it'}.${moved}${weak ? ` **${weak.branch}** is lowest by branch (${sign(weak.nps)}).` : ''}${lowKind ? ` By kind of survey, **${lowKind.kind.toLowerCase()}** scores lowest (${sign(lowKind.nps)}).` : ''}${even}${evenKind}${even || evenKind ? '.' : ''} Scores usually move before members leave, so detractors are the ones to call first.`,
            blocks,
            sources: [{ kind: 'table', label: 'Member surveys', ref: 'table:cdm_survey' }],
            suggestions: ['Show members at risk of leaving', 'Where do members go when they leave?'],
          };
        },
      },
      {
        name: 'mem_destinations',
        description: 'Where members who left in the last twelve months went: a national bank, a fintech, a local bank or another credit union, and how that differs for those under 35.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          guard(ctx);
          const d = await svc.destinations(scope(ctx));
          if (!d.left) return { text: 'No members in your view left in the last twelve months.' };
          if (!d.named) return { text: `${n0(d.left)} members left, and none of the reasons recorded say where they went.` };
          const top = d.places[0]!;
          const fin = d.places.find((p) => p.where === 'A fintech or neobank')!;
          const young = d.youngTotal >= 20 && d.olderTotal >= 20 && Math.abs(fin.youngPct - fin.olderPct) >= 3 ? ` Among members under 35 it is ${p1(fin.youngPct)} to a fintech, against ${p1(fin.olderPct)} for older members.` : '';
          const unknown = d.left - d.named;
          const rows = [
            ...d.places.map((p) => ({ where: p.where, count: p.count, share: p1(p.pct), young: p1(p.youngPct), older: p1(p.olderPct) })),
            ...(unknown > 0 ? [{ where: 'Not known', count: unknown, share: '—', young: '—', older: '—' }] : []),
          ];
          const order = d.places.map((p) => `**${p1(p.pct)}** ${p.where.toLowerCase().replace(/^an? /, '')}`).join(', ');
          return {
            text: `Of the **${n0(d.left)}** members who left in the last twelve months, **${n0(d.named)}** went somewhere we can name (${n0(unknown)} not known). The largest share, **${p1(top.pct)}**, went to **${top.where.toLowerCase()}**; in order: ${order}.${young} **Simulated:** destinations are worked out from the closing reason; real transfer-out records would replace them.`,
            blocks: [moduleTable(spec, 'Where members went, last 12 months (simulated)', ctx.runId, 'mem.destinations', [colw('where', 'Went to', 170), colw('count', 'Members', 80, 'count'), colw('share', 'Share', 64), colw('young', 'Share of under-35s', 120), colw('older', 'Share of 35+', 100)], rows)],
            sources: [{ kind: 'table', label: 'Closed memberships; destinations simulated for the demo', ref: 'table:cdm_membership_exit' }],
            suggestions: ['Why are members leaving?', 'Are new members staying?'],
          };
        },
      },
    ],
  };
  return spec;
}
