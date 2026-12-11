// Membership growth and penetration on the shared module agent: net growth and attrition, why members
// leave, growth by branch, relationship depth by branch and age band, and how new members are doing.
// Read-only and under the viewer's purview.
import { z } from 'zod';
import { CoreError, MEMBER_AGE_BANDS, MEMBERSHIP_BENCHMARKS, type EngagementService, type MembershipService } from '@dinext/di-core';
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
export const MEM_DRILL = /^show (?:membership at (.+?)|members who left: (.+?)|membership changes in (.+?)|members aged (.+?) by branch|members aged (.+?) at (.+?) without a loan)[.?]?$/i;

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
const branchAsk = (b: string) => askLink(`Show membership at ${b}`);
const reasonAsk = (r: string) => askLink(`Show members who left: ${r.toLowerCase()}`);
const monthAsk = (m: string) => askLink(`Show membership changes in ${m}`);
const ageAsk = (a: string) => askLink(`Show members aged ${a} by branch`);
const noLoanAsk = (a: string, b: string) => askLink(`Show members aged ${a} at ${b} without a loan`);
const col = (field: string, headerName: string, type: 'text' | 'count' = 'text') => ({ field, headerName, type });

/** apps: membership applications (ESP phase 7), where loaded. */
export function membershipModule(svc: MembershipService, apps: EngagementService | null = null): ModuleSpec {
  const scope = (ctx: ModuleContext) => ({ purviewBranches: ctx.purviewBranches });
  const spec: ModuleSpec = {
    id: 'membership',
    prefix: 'mem',
    agent: 'Membership',
    request: new RegExp(`${MEM_DRILL.source}|${APPLICATION_REQUEST.source}|${/\b(member|customer|membership) (attrition|churn|growth|exits?)\b|\battrition rate\b|\bchurn rate\b|\b(members|customers) (who )?(left|leave|leaving|closed)\b(?!.*\b(follow-?ups?|draft|at risk)\b)|\bwhy (did|do|are) (members|customers) (leave|leaving)|\bclosed memberships?\b|\bnet (member |customer )?growth\b|\bhow fast are we (really )?growing\b|\bbranch(es)? (are |is )?(growing|shrinking)( fastest| most)?\s*\??\s*$|\bpenetration\b|\bproducts? per (member|customer)\b|\bcross-?sell ratio\b|\brelationship depth\b|\b(members|customers) (with|have|has) (checking|a loan|loans|direct deposit)\b|\bshare of (members|customers) with\b|\bdigital (adoption|penetration)\b|\bnew (members|customers) (stay|stick|staying|leave|leaving|doing)\b/.source}`, 'i'),
    exact: MEM_DRILL,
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
- "How many membership applications did we get?", "where do applications drop out?", "abandoned online applications", "are any applicants already members?": mem_applications.
- You only read. For named members at risk of leaving, offer the Relationship Manager's at-risk list.`,
    plan: (text) => {
      const t = text.toLowerCase();
      const asked = MEM_DRILL.exec(text.trim());
      if (asked) return { tool: 'mem_drill', args: { branch: asked[1], reason: asked[2], month: asked[3], age: asked[4] ?? asked[5], no_loan_at: asked[6] } };
      if (APPLICATION_REQUEST.test(text)) return { tool: 'mem_applications', args: {} };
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
          const pace = g.priorNet === null ? '' : g.net > g.priorNet * 1.1 ? ' Growth is faster than the year before.' : g.net < g.priorNet * 0.9 ? ' Growth is slower than the year before.' : '';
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
    ],
  };
  return spec;
}
