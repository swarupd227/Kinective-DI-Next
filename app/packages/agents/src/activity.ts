// Account Activity: fee income by type, product and branch, and the channel mix, from the last 30 days
// of loan and share transactions. Listed last among the agents, so questions other agents answer stay theirs.
import { z } from 'zod';
import { CoreError, type ActivityService, type EngagementService, type MemberProfitService } from '@dinext/di-core';
import { aboutPeople, askLink, moduleTable, withRowActions, type ModuleContext, type ModuleSpec } from './moduleAgent.ts';

/** Events on accounts and people (ESP phase 7): large deposits, overdrafts, late loans, direct deposit stopped. */
export const ALERT_REQUEST = /\b(?:member|customer|account) alerts?\b|\balerts? (?:this|last|in the last) (?:week|month|\d+ days)\b|\b(?:any|show|which) alerts?\b|\balerts? on (?:my |our )?(?:members|customers|accounts)\b|\bwhich (?:members|customers) had (?:a )?large (?:deposits?|withdrawals?)\b|\blarge (?:deposits?|withdrawals?) (?:this|last) (?:week|month)\b|\bwhose direct deposit stopped\b/i;

export const ACTIVITY_REQUEST = /\bfees? by (?:type|fee type|branch|product)\b|\boverdraft fees?\b|\bmaintenance fees?\b|\bfees? (?:we )?charged\b|\bchannel (?:mix|usage|use)\b|\btransactions? by channel\b|\bhow (?:do )?(?:members|customers|people) (?:transact|bank)\b|\b(?:teller|atm|mobile|card) (?:transactions|usage|volume)\b|\btransaction costs?\b|\bcost (?:to serve|per transaction|by channel)\b|\bchannel costs?\b|\bwhat (?:do|does) (?:our |a )?(?:transactions?|tellers?) cost\b/i;
/**
 * A credit union's non-interest income and how much of it rests on overdraft fees. Questions about
 * budget, peers or how it moved belong to the agents that hold those.
 */
export const INCOME_REQUEST = /^(?!.*\b(?:budget|plan|peers?|forecast|did|why|trend|history|grow\w*|grew)\b)(?=.*(?:\bnon-?interest income\b|\bfee (?:income|revenue)\b|\b(?:expos\w+|depend\w*|reli\w+|rely)\b[^.?!]*\b(?:overdraft|nsf|fees)\b|\b(?:overdraft|nsf)\b[^.?!]*\b(?:exposure|dependence|at risk)\b|\b(?:cut|drop\w*|eliminat\w+|lose|lost|end(?:ed)?|without)\b[^.?!]*\b(?:overdraft|nsf)\b))/i;
/** The next level under a branch's fees: who paid them. */
export const WHO_PAID = /^who paid (overdraft|maintenance|atm|late payment) fees at (.+?)[.?]?$/i;
const whoPaidAsk = (type: string, branch: string) => askLink(`Who paid ${type === 'ATM' ? 'ATM' : type.toLowerCase()} fees at ${branch}?`);
const big = (n: number) => (Math.abs(n) >= 1_000_000 ? `$${(n / 1_000_000).toFixed(1)}M` : `$${Math.round(n).toLocaleString('en-US')}`);
const pct = (n: number) => `${n.toFixed(1)}%`;
const quarterName = (end: string) => `Q${Math.ceil(Number(end.slice(5, 7)) / 3)} ${end.slice(0, 4)}`;
const OVERDRAFT_KIND = 'Overdraft and NSF';
/** Dollars as a chief executive reads them: $1.90M, $69K, $375. */
const short = (n: number) => (Math.abs(n) >= 1_000_000 ? `$${(n / 1_000_000).toFixed(2)}M` : Math.abs(n) >= 10_000 ? `$${Math.round(n / 1000)}K` : `$${Math.round(n).toLocaleString('en-US')}`);
const dayName = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const span = (from: string, to: string) => `${dayName(from)} to ${dayName(to)}, ${to.slice(0, 4)}`;
const PRODUCT_NAMES: Record<string, string> = { 'CHK-FREE': 'Free checking', 'CHK-PREM': 'Premium checking' };

const NO_ACCESS = 'Account activity isn’t part of your DI access.';
const usd = (n: number) => `$${Math.round(n).toLocaleString('en-US')}`;
const FEE_TYPES = ['Overdraft', 'Maintenance', 'ATM', 'Late payment'] as const;
const feeType = (t: string): (typeof FEE_TYPES)[number] | undefined =>
  /\b(?:overdraft|nsf)\b/i.test(t) ? 'Overdraft' : /\bmaintenance\b/i.test(t) ? 'Maintenance' : /\batm fees?\b/i.test(t) ? 'ATM' : /\blate (?:payment )?fees?\b/i.test(t) ? 'Late payment' : undefined;
const text = (field: string, headerName: string) => ({ field, headerName, type: 'text' as const });

/** costs: what each kind of transaction costs to handle (ESP phase 6); alerts: events on accounts and people (ESP phase 7); where loaded. */
export function activityModule(svc: ActivityService, costs: MemberProfitService | null = null, alerts: EngagementService | null = null, creditUnion = false): ModuleSpec {
  const need = (ctx: ModuleContext) => {
    if (!ctx.modules.includes('activity')) throw new CoreError('NO_ACCESS', NO_ACCESS);
  };
  const sources: ModuleSpec['sources'] = [{ kind: 'table', label: 'Share and loan transactions, from the core', ref: 'table:cdm_share_transaction' }];
  const spec: ModuleSpec = {
    id: 'activity',
    prefix: 'act',
    agent: 'Account Activity',
    request: new RegExp(`${WHO_PAID.source}|${ALERT_REQUEST.source}|${ACTIVITY_REQUEST.source}${creditUnion ? `|${INCOME_REQUEST.source}` : ''}`, 'i'),
    exact: creditUnion ? new RegExp(`${WHO_PAID.source}|${INCOME_REQUEST.source}`, 'i') : WHO_PAID,
    noAccess: NO_ACCESS,
    sources,
    prompt: ({ tenant, user, title }) => `You are the Account Activity agent inside Kinective Data Intelligence (DI) for ${tenant}. ${user} (${title}) looks at how accounts are used, from the last 30 days of loan and share transactions.

- act_fees (type): fees charged, by fee type (overdraft, maintenance, ATM, late payment), product and branch. Pass type for one fee type, such as overdraft fees by branch.
${creditUnion ? '- act_income (focus): non-interest income as a share of revenue, where it comes from, and how exposed it is to overdraft and NSF fees, with what cutting them would do. Use it for any question about non-interest or fee income, or dependence on overdraft fees. Pass focus overdraft when the question is about overdraft fees alone.\n' : ''}- act_who_paid (type, branch): the people who paid one kind of fee at a branch.
- act_channels: transactions by channel (teller, ATM, card, mobile, online, ACH): how many, how many people, and dollars.
- act_alerts (days): events on accounts and people: large deposits and withdrawals, overdraft fees, loans 30 days late, certificates maturing, shares closed, direct deposit stopped, new members, birthdays. days 7 for this week, 30 for the month.`,
    plan: (t) => (WHO_PAID.test(t.trim()) ? { tool: 'act_who_paid', args: { type: feeType(`${WHO_PAID.exec(t.trim())![1]} fees`), branch: WHO_PAID.exec(t.trim())![2] } } : creditUnion && INCOME_REQUEST.test(t) ? { tool: 'act_income', args: /\b(?:overdraft|nsf)\b/i.test(t) && !/non-?interest income|fee (?:income|revenue)/i.test(t) ? { focus: 'overdraft' } : {} } : ALERT_REQUEST.test(t) ? { tool: 'act_alerts', args: { days: /\bmonth|30 days\b/i.test(t) ? 30 : 7 } } : /\bfees?\b/i.test(t) ? { tool: 'act_fees', args: feeType(t) ? { type: feeType(t) } : {} } : { tool: 'act_channels', args: {} }),
    tools: [
      ...(creditUnion
        ? [
            {
              name: 'act_income',
              description: 'Non-interest income: its share of revenue, where it came from last quarter, how much is overdraft and NSF fees, and what cutting those would do to the share and the efficiency ratio.',
              input: z.object({ focus: z.enum(['income', 'overdraft']).optional() }).strict(),
              run: async (a: { focus?: 'income' | 'overdraft' }, ctx: ModuleContext) => {
                need(ctx);
                const x = await svc.feeIncome();
                if (!x) return { text: 'The 5300 figures for non-interest income aren’t loaded for this institution yet.' };
                const share = (x.income / x.revenue) * 100;
                const lead = `**Non-interest income is ${pct(share)} of our revenue, ${big(x.income)} a year.**`;
                const ends = [...new Set(x.kinds.map((k) => k.end))];
                const [last, prior, first] = [ends.at(-1), ends.at(-2), ends[0]];
                const at = (end: string | undefined, kind: string) => x.kinds.find((k) => k.end === end && k.kind === kind)?.amount ?? 0;
                if (!last || !prior || !at(last, OVERDRAFT_KIND)) return { text: `${lead} DI doesn’t separate overdraft fees from other fee income here.` };
                const od = at(last, OVERDRAFT_KIND);
                const yearly = od * 4;
                const after = (part: number) => ({ share: ((x.income - yearly * part) / (x.revenue - yearly * part)) * 100, efficiency: (x.opex / (x.revenue - yearly * part)) * 100 });
                const was = at(first, OVERDRAFT_KIND);
                const moved = first && first !== last && was ? ((od - was) / was) * 100 : 0;
                // Fee income is split by kind; the other ledger lines stand whole.
                const sources_ = [
                  ...x.kinds.filter((k) => k.end === last).map((k) => ({ name: k.kind, now: k.amount, was: at(prior, k.kind) })),
                  ...x.ledger.filter((l) => l.gl !== '4040').map((l) => ({ name: l.name, now: l.now, was: l.was })),
                ].sort((a, b) => b.now - a.now);
                const total = sources_.reduce((s, r) => s + r.now, 0);
                const change = (n: number) => `${n < 0 ? '−' : '+'}${short(Math.abs(n))}`;
                const shown = (name: string) => (name === 'Card and ATM' ? 'Card and ATM fees' : name);
                const figures: ModuleSpec['sources'] = [
                  { kind: 'table', label: '5300 Call Report', ref: 'table:cr_value' },
                  { kind: 'table', label: 'Fee income by kind (illustrative)', ref: 'table:fin_fee_detail' },
                  { kind: 'table', label: 'General ledger', ref: 'table:gl_balance_month' },
                ];
                const from = { ...spec, sources: figures };
                const largest = sources_[0]!;
                const efficiency = `our efficiency ratio would rise from ${pct(after(0).efficiency)} to ${pct(after(1).efficiency)}`;
                const trend = moved ? `${usd(od)} in the ${quarterName(last)} quarter, ${moved < 0 ? 'down' : 'up'} ${Math.abs(Math.round(moved))}% since ${quarterName(first!)}` : '';
                const ofIncome = `${Math.round((yearly / x.income) * 100)}% of non-interest income`;
                const ofRevenue = `${pct((yearly / x.revenue) * 100)} of revenue`;
                const mix = withRowActions(moduleTable(from, `Where non-interest income came from, ${quarterName(last)}`, ctx.runId, 'activity.income.source', [text('source', 'Source'), text('now', quarterName(last)), text('change', `Since ${quarterName(prior)}`), text('share', 'Share')], sources_.map((r) => ({ source: shown(r.name), now: short(r.now), change: change(r.now - r.was), share: pct((r.now / total) * 100) }))), sources_.map((r) => (r.name === OVERDRAFT_KIND ? { link: askLink('Show overdraft fees by branch') } : {})));
                const cuts = moduleTable(from, 'If overdraft and NSF fees were cut', ctx.runId, 'activity.income.cut', [text('cut', 'Scenario'), text('lost', 'Lost a year'), text('share', 'Share of revenue'), text('efficiency', 'Efficiency ratio')], ([['Today', 0], ['Cut 25%', 0.25], ['Cut 50%', 0.5], ['Stop them all', 1]] as const).map(([cut, part]) => ({ cut, lost: part ? short(yearly * part) : '—', share: pct(after(part).share), efficiency: pct(after(part).efficiency) })));
                const asked = a.focus === 'overdraft';
                return {
                  text: asked
                    ? [
                        `**Overdraft and NSF fees are about ${big(yearly)} a year: ${ofRevenue} and ${ofIncome}.** Without them ${efficiency}.`,
                        trend ? `They’re already ${moved < 0 ? 'shrinking' : 'growing'}: ${trend}.` : '',
                      ].filter(Boolean).join('\n\n')
                    : [
                        `${lead} Our largest source is ${largest.name.charAt(0).toLowerCase()}${largest.name.slice(1)}, ${Math.round((largest.now / total) * 100)}% of it. Overdraft and NSF fees are about ${big(yearly)} a year: ${ofIncome} and ${ofRevenue}.`,
                        `Without overdraft and NSF fees, ${efficiency}.${trend ? ` Those fees are already ${moved < 0 ? 'shrinking' : 'growing'}: ${trend}.` : ''}`,
                      ].join('\n\n'),
                  blocks: asked ? [cuts, mix] : [mix, cuts],
                  suggestions: ['Show overdraft fees by branch', 'Did non-interest income drop, and why?'],
                  sources: figures,
                };
              },
            },
          ]
        : []),
      {
        name: 'act_who_paid',
        description: 'The people who paid one kind of fee (overdraft, maintenance, ATM, late payment) at a branch in the last 30 days, with who has savings that could have covered an overdraft.',
        input: z.object({ type: z.enum(FEE_TYPES), branch: z.string().max(60) }).strict(),
        run: async (a: { type: (typeof FEE_TYPES)[number]; branch: string }, ctx: ModuleContext) => {
          need(ctx);
          const all = await svc.fees(ctx, a.type);
          const name = all?.byBranch.find((b) => b.name.toLowerCase() === a.branch.trim().toLowerCase())?.name;
          const fee = a.type === 'ATM' ? 'ATM' : a.type.toLowerCase();
          const x = name ? await svc.charged(ctx, a.type, name) : null;
          if (!x || !x.people) return { text: `DI has no ${fee} fees at ${a.branch} in your view for the last 30 days.` };
          const people = creditUnion ? 'members' : 'customers';
          const overdraft = a.type === 'Overdraft';
          const repeats = x.members.some((m) => m.fees > 1);
          const cover = overdraft && x.withSavings ? ` **${x.withSavings.toLocaleString('en-US')} of them have $500 or more in savings**, so linking it to checking would likely spare them the fee.` : '';
          return {
            text: `**${x.people.toLocaleString('en-US')} ${people}** paid ${fee} fees at **${name}** from ${span(x.from, x.to)}, ${usd(x.total)} in all.${cover}${x.members.length < x.people ? ` Here are ${x.members.length}, ${repeats ? 'repeat payers first' : 'most in savings first'}; open one to see their record.` : ' Open one to see their record.'}`,
            blocks: [aboutPeople(moduleTable(spec, `Paid ${fee} fees at ${name}`, ctx.runId, 'activity.fees.people', [text('name', creditUnion ? 'Member' : 'Customer'), ...(repeats ? [{ field: 'fees', headerName: 'Fees', type: 'count' as const }] : []), { field: 'amount', headerName: 'Charged', type: 'currency' }, { field: 'savings', headerName: 'In savings', type: 'currency' }], x.members.map((m) => ({ name: m.name, ...(repeats ? { fees: m.fees } : {}), amount: m.amount, savings: m.savings }))), x.members.map((m) => m.partyId))],
            suggestions: [`Show ${fee} fees by branch`, ...(creditUnion && overdraft ? ['How dependent are we on overdraft fees?'] : [])],
            sources,
          };
        },
      },
      {
        name: 'act_alerts',
        description: 'Events on accounts and people over the last 7 or 30 days, under the viewer’s purview: how many of each kind, and the latest, with whose they are.',
        input: z.object({ days: z.union([z.literal(7), z.literal(30)]).default(7) }).strict(),
        run: async (a: { days?: 7 | 30 }, ctx: ModuleContext) => {
          need(ctx);
          const x = alerts ? await alerts.alerts(a.days ?? 7, ctx.purviewBranches ?? undefined) : null;
          if (!x) return { text: 'Alerts on accounts and people aren’t loaded for this institution yet.' };
          if (!x.total) return { text: `No alerts in the last ${x.days} days.` };
          // What needs acting on first; birthdays and new members are in the table.
          const kinds = x.byType.filter((k) => k.code !== 'BIRTHDAY' && k.code !== 'NEW_MEMBER').slice(0, 4).map((k) => `${k.count.toLocaleString('en-US')} ${k.type.toLowerCase()}`).join(', ');
          const social = x.byType.filter((k) => k.code === 'BIRTHDAY' || k.code === 'NEW_MEMBER').reduce((n, k) => n + k.count, 0);
          const large = x.items.find((i) => i.code === 'LARGE_DEPOSIT' || i.code === 'LARGE_WITHDRAWAL');
          const stopped = x.items.filter((i) => i.code === 'DD_STOPPED').length;
          return {
            text: `**${x.total.toLocaleString('en-US')} alerts** in the last ${x.days} days: ${kinds}${social ? `, and ${social.toLocaleString('en-US')} birthdays and new members` : ''}.${large ? ` The latest large one: ${large.name} at ${large.branch}, ${large.description.charAt(0).toLowerCase()}${large.description.slice(1)}.` : ''}${stopped ? ` ${stopped} ${stopped === 1 ? 'person’s' : 'people’s'} direct deposit stopped: worth a call before the money follows.` : ''}`,
            blocks: [
              moduleTable(spec, `Alerts by kind, last ${x.days} days`, ctx.runId, 'activity.alerts.kind', [text('type', 'Alert'), { field: 'count', headerName: 'Alerts', type: 'count' }, { field: 'people', headerName: 'People', type: 'count' }], x.byType),
              moduleTable(spec, 'Latest alerts', ctx.runId, 'activity.alerts.items', [text('date', 'Date'), text('name', 'Name'), text('branch', 'Branch'), text('type', 'Alert'), text('description', 'What happened')], x.items.slice(0, 50).map((i) => ({ date: i.date, name: i.name, branch: i.branch, type: i.type, description: i.description }))),
            ],
            sources: [{ kind: 'table', label: 'Alerts on accounts and people', ref: 'table:cdm_account_alert' }],
          };
        },
      },
      {
        name: 'act_fees',
        description: 'Fees charged in the last 30 days: by fee type (overdraft, maintenance, out-of-network ATM, late payment), by product and by branch, with how many accounts paid one. Pass type for one fee type only.',
        input: z.object({ type: z.enum(FEE_TYPES).optional() }).strict(),
        run: async (a: { type?: (typeof FEE_TYPES)[number] }, ctx) => {
          need(ctx);
          const x = await svc.fees(ctx, a.type);
          if (!x) return { text: 'Loan and share transactions aren’t loaded for this institution yet.' };
          if (!x.byType.length) return { text: `No ${a.type ? `${a.type === 'ATM' ? 'ATM' : a.type.toLowerCase()} ` : ''}fees were charged in the last 30 days.` };
          const top = x.byType[0]!;
          // An Accounts column that only repeats the count of fees says nothing.
          const repeated = [...x.byType, ...x.byBranch, ...x.byProduct].some((r) => r.fees !== r.accounts);
          const cols = (label: string) => [text('name', label), { field: 'fees', headerName: 'Fees', type: 'count' as const }, ...(repeated ? [{ field: 'accounts', headerName: 'Accounts', type: 'count' as const }] : []), { field: 'amount', headerName: 'Amount', type: 'currency' as const }];
          const rowsOf = (list: typeof x.byBranch) => list.map((r) => ({ name: r.name, fees: r.fees, ...(repeated ? { accounts: r.accounts } : {}), amount: r.amount }));
          const products = rowsOf(x.byProduct.map((r) => ({ ...r, name: PRODUCT_NAMES[r.name] ?? r.name })));
          if (a.type) {
            const b = x.byBranch[0];
            const name = a.type === 'ATM' ? 'ATM' : a.type.toLowerCase();
            const overdraft = creditUnion && a.type === 'Overdraft';
            // The core's 30 days of transactions come to less than the ledger books; say by how much.
            const income = overdraft ? await svc.feeIncome().catch(() => null) : null;
            const booked = income?.kinds.filter((k) => k.kind === OVERDRAFT_KIND).at(-1)?.amount;
            const gap = booked ? ` The ledger books about ${short(booked / 3)} a month in overdraft and NSF income, so this shows where the fees fall, not the total.` : '';
            const product = x.byProduct[0];
            const mostly = product && x.total && product.amount / x.total > 0.5 ? ` ${PRODUCT_NAMES[product.name] ?? product.name} accounts for ${Math.round((product.amount / x.total) * 100)}% of it.` : '';
            return {
              text: `From ${span(x.from, x.to)}, the core shows **${usd(x.total)}** in ${name} fees from ${top.accounts.toLocaleString('en-US')} accounts.${b ? ` ${b.name} charged the most, ${usd(b.amount)}.` : ''}${mostly}${gap}`,
              blocks: [withRowActions(moduleTable(spec, `${a.type} fees by branch`, ctx.runId, 'activity.fees.branch', cols('Branch'), rowsOf(x.byBranch)), x.byBranch.map((r) => ({ link: whoPaidAsk(a.type!, r.name) }))), moduleTable(spec, `${a.type} fees by product`, ctx.runId, 'activity.fees.product', cols('Product'), products)],
              suggestions: [...(b ? [`Who paid ${name} fees at ${b.name}?`] : []), ...(overdraft ? ['How dependent are we on overdraft fees?'] : [])],
              sources,
            };
          }
          return {
            text: `From ${span(x.from, x.to)}, **${usd(x.total)}** in fees. ${top.name} fees were the largest, ${usd(top.amount)} from ${top.accounts.toLocaleString('en-US')} accounts.`,
            blocks: [moduleTable(spec, 'Fees by type', ctx.runId, 'activity.fees.type', cols('Fee type'), rowsOf(x.byType)), moduleTable(spec, 'Fees by product', ctx.runId, 'activity.fees.product', cols('Product'), products), moduleTable(spec, 'Fees by branch', ctx.runId, 'activity.fees.branch', cols('Branch'), rowsOf(x.byBranch))],
            sources,
          };
        },
      },
      {
        name: 'act_channels',
        description: 'Transactions in the last 30 days by channel (teller, ATM, card, mobile, online, ACH): count, people and dollars, each channel’s share, and what they cost to handle, with what moving a quarter of teller transactions to mobile and online would save.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          need(ctx);
          const list = await svc.channels(ctx);
          if (!list) return { text: 'Loan and share transactions aren’t loaded for this institution yet.' };
          if (!list.length) return { text: 'No transactions in the last 30 days.' };
          const teller = list.find((c) => c.channel === 'Teller');
          // What they cost to handle (ESP phase 6), where the cost of each kind is loaded.
          const cost = costs ? await costs.channels().catch(() => null) : null;
          const costOf = new Map((cost?.list ?? []).map((c) => [c.channel, c]));
          const costText = cost ? ` They cost about ${usd(cost.total)} to handle, ${usd(cost.total * 12)} a year${cost.teller ? `; tellers handle ${cost.teller.share}% of them but ${cost.teller.costShare}% of the cost` : ''}.${cost.quarterToDigital > 0 ? ` Moving a quarter of teller transactions to mobile and online would save about ${usd(cost.quarterToDigital)} a year.` : ''}` : '';
          return {
            text: `**${list[0]!.channel}** is the busiest channel, ${list[0]!.sharePct}% of transactions in the last 30 days.${teller ? ` Tellers handled ${teller.sharePct}%.` : ''}${costText}`,
            blocks: [moduleTable(spec, 'Transactions by channel, last 30 days', ctx.runId, 'activity.channels', [text('channel', 'Channel'), { field: 'transactions', headerName: 'Transactions', type: 'count' }, { field: 'people', headerName: 'People', type: 'count' }, { field: 'amount', headerName: 'Dollars', type: 'currency' }, text('share', 'Share'), ...(cost ? [text('each', 'Cost each'), { field: 'cost', headerName: 'Cost to handle', type: 'currency' as const }] : [])], list.map((c) => ({ ...c, share: `${c.sharePct}%`, ...(cost ? { each: costOf.has(c.channel) ? `$${costOf.get(c.channel)!.each.toFixed(2)}` : '—', cost: costOf.get(c.channel)?.cost ?? 0 } : {}) })))],
            sources,
          };
        },
      },
    ],
  };
  return spec;
}
