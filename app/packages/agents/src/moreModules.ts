// The remaining business modules on the shared agent. Operations and Admin (spec 24.13, 24.14), the
// 5300 Call Report (24.25), Collections Early Warning (24.19), Campaigns (24.20) and SEG (24.22).
// Each states its limits: the Call Report agent is read-only, the Admin agent can't change its own
// user or impersonate anyone, and DI never contacts a borrower or changes a loan.
import { z } from 'zod';
import { type ReferralService, CALL_REPORT_EDITION, CR_ADJUST_REASONS, CR_RESOLUTIONS, type CrAdjustReason, type CrResolution, CAPABILITIES, CLASSES, CoreError, SEG_STAGES, USER_CLASSES, type CallReportLine, type CallReportService, stampUtc, csvCells, type FileStore, type ApiService, type CampaignService, type EngagementService, type GeographyService, type CollectionsService, type WatchedLoan, type OperationsService, type SegService } from '@dinext/di-core';
import { money } from './pipelineAgent.ts';
import { withTableActions, aboutPeople, askLink, moduleTable, withRowActions, type ModuleContext, type ModuleSpec } from './moduleAgent.ts';
import { draftExplanation, shortName } from './ffiec.ts';
import type { Block } from '@dinext/block-schemas';
import { newBlockId } from './answer.ts';

/** A map point, to five places (about a metre): enough to place it, without noise in the dataset. */
const round5 = (n: number) => Math.round(n * 1e5) / 1e5;

const guard = (ctx: ModuleContext, id: string, message: string) => {
  if (!ctx.modules.includes(id)) throw new CoreError('NO_ACCESS', message);
};
const clean = (t: string) => t.trim().replace(/[.!?]+$/, '').replace(/’/g, "'");
const dollars = (n: number) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }).format(n);

// ---- operations and admin ---------------------------------------------------------------------

const CAP_WORDS: [RegExp, string][] = [[/incentive|payout/i, 'approve_incentives'], [/referral/i, 'referrals'], [/pipeline|application/i, 'loan_pipeline'], [/report/i, 'reports'], [/complian|issue/i, 'compliance'], [/users?\b/i, 'manage_users'], [/data log/i, 'data_logs']];
const capabilityFrom = (t: string) => CAP_WORDS.find(([w]) => w.test(t))?.[1];

/** What each upload feeds (P2): where a late file shows, and the table lineage can trace. */
const FEEDS: Record<string, { what: string; table?: string }> = { 'Core extract': { what: 'Every balance, loan and member figure', table: 'cdm_loan' }, 'Goal scores': { what: 'Goals & Incentives scorecards and the payouts approved from them' }, 'Card processor': { what: 'Card fees and the channel mix', table: 'cdm_share_transaction' }, 'LOS feed': { what: 'The loan pipeline and stalled applications', table: 'cdm_loan_application' } };

/** "Show the failing rows for “Every loan has a branch”" (P1). */
const FAILING_ROWS = /\bfailing rows (?:for|of|in) [“"]?(.+?)[”"]?[.?!]?$/i;

/** "Tell everyone the data is stale" (T1). */
const TELL_USERS = /\btell (?:everyone|all users|the users|users|people)\b[^.?!]*\b(?:stale|late|old|behind)\b/i;

export function operationsModule(ops: OperationsService): ModuleSpec {
  const noAccess = 'Operations and user administration aren’t part of your DI access.';
  const need = (ctx: ModuleContext) => guard(ctx, 'operations', noAccess);
  const admin = (ctx: ModuleContext) => guard(ctx, 'admin', 'Changing users needs the User Mgr permission.');
  const spec: ModuleSpec = {
    id: 'operations',
    prefix: 'ops',
    agent: 'Operations',
    request: /\bis (the |our )?data (current|fresh|up to date|stale)\b|\bhow (fresh|current|old|recent) is (the |our )?data\b|\bnightly build\b|\bnew build\b|\blast night['’]?s? (build|load)\b|\buploaders?\b|\blate[- ]file\b|\b(data quality|dq) checks?\b|\bchecks? failed\b|\bcreate a user\b|\bwho can\b|\bwhy can['’]?t\b|\b(lock|unlock) .*(user|account)\b|^\s*(lock|unlock)\s+\S+\s+\S+\s*[.!?]?\s*$|\bspoof\b|\bimpersonate\b|\b(?:has|have) left\b|\bleaver\b|\boff-?board|\bremove (?:\w+ )?access\b|\bdeactivate\b|\b(?:to|into) the \w+ class\b|\bclass\b.*\b(?:to|into)\b|\bmake [A-Z][\w.'-]*(?: [A-Z][\w.'-]*)? an? (?:manager|lender|msr|executive|analyst|administrator)\b|\bsigned in\b|\bsign-?ins?\b|\bdormant\b|\blast (?:log|sign)|\btell (?:everyone|all users|the users|users|people)\b[^.?!]*\b(?:stale|late|old|behind)\b|\bfailing rows\b/i,
    // Everyone may ask whether the data is current; without Operations they get the build's dates.
    shared: /\bis (the |our )?data (current|fresh|up to date|stale)\b|\bhow (fresh|current|old|recent) is (the |our )?data\b/i,
    noAccess,
    sources: [{ kind: 'table', label: 'Platform operations: builds, checks and users', ref: 'table:ops_dq_check' }],
    prompt: ({ tenant, user, title }) => `You are the Operations agent inside Kinective Data Intelligence (DI) for ${tenant}. ${user} (${title}) runs the platform.

- "Did last night's build finish?", "which uploaders missed their late-file time?": ops_build_status.
- "Which checks failed?": ops_checks_list.
- "Who can approve incentives?": iam_who_can. "Why can't Tom see the Westport referrals?": iam_access_explain.
- "Create a user for Maria Gomez as a Westport MSR": iam_user_create. Lock or unlock: iam_user_status.
- "Sofia Ruiz has left, remove her access": iam_user_offboard. "Change Ana Ruiz to the Manager class": iam_user_class.
- "Who hasn't signed in for 90 days?": iam_signin_review. Sign-in history isn't recorded yet; say so plainly.
- Access changes need a second approver, an executive or another administrator. The requester can withdraw them but not approve them.
- Impersonating a user isn't available. You can't change your own user.`,
    plan: (text) => {
      const t = clean(text);
      if (/\bspoof\b|\bimpersonate\b/i.test(t)) return { say: 'Impersonating a user isn’t available through DI.' };
      if (/\bcreate a user\b/i.test(t)) {
        const m = /\bfor ((?:[A-Z][\w'-]*\s?){1,3}?)\s+as an? (?:([A-Z][a-z]+)\s+)?([A-Z][\w]*)/.exec(t);
        return m ? { tool: 'iam_user_create', args: { name: m[1]!.trim(), user_class: m[3]!, ...(m[2] ? { branch: m[2] } : {}) } } : { say: 'Who’s the user, and which class and branch should they have?' };
      }
      // Offboarding, class changes and the sign-in review, asked in people's own words.
      const left = /\b((?:[A-Z][\w.'-]*\s?){1,3}?)\s+(?:has|have)\s+left\b/.exec(t) ?? /\b(?:offboard|deactivate|remove (?:the )?access (?:for|of))\s+((?:[A-Z][\w.'-]*\s?){1,3})/i.exec(t);
      if (left || /\b(?:leaver|off-?board|remove (?:\w+ )?access|deactivate)\b/i.test(t)) {
        const who = left?.[1]?.trim();
        return who ? { tool: 'iam_user_offboard', args: { user: who } } : { say: 'Who is leaving? Tell me their name and I’ll prepare locking their account.' };
      }
      const moveTo =
        /\b(?:[Cc]hange|[Mm]ove|[Ss]witch|[Pp]ut)\s+((?:[A-Z][\w.'-]*\s?){1,3}?)(?:\s+at\s+([A-Z][a-z]+))?\s+(?:to|into|in)\s+(?:the\s+)?([A-Za-z]+)(?:\s+class)?\b/.exec(t) ??
        /\b[Mm]ake\s+((?:[A-Z][\w.'-]*\s?){1,3}?)(?:\s+at\s+([A-Z][a-z]+))?\s+an?\s+([A-Za-z]+)\b/.exec(t);
      if (moveTo && USER_CLASSES.some((c) => c.toLowerCase() === moveTo[3]!.toLowerCase())) return { tool: 'iam_user_class', args: { user: [moveTo[1]!.trim(), moveTo[2]].filter(Boolean).join(' '), user_class: moveTo[3]! } };
      if (/\bsigned in\b|\bsign-?ins?\b|\bdormant\b|\blast (?:log|sign)/i.test(t)) return { tool: 'iam_signin_review', args: {} };
      const lock = /\b([Ll]ock|[Uu]nlock)\s+((?:[A-Z][\w'-]*\s?){1,3})/.exec(t);
      if (lock) return { tool: 'iam_user_status', args: { user: lock[2]!.replace(/\s*(?:user|account)?\s*$/i, '').trim(), lock: lock[1]!.toLowerCase() === 'lock' } };
      const why = /\bwhy can'?t ((?:[A-Z][\w'-]*\s?){1,3}?)\s+(see|approve|open|work)\b(.*)$/i.exec(t);
      if (why) return { tool: 'iam_access_explain', args: { user: why[1]!.trim(), what: `${why[2]} ${why[3]}`.trim(), ...(/\b(?:the\s+)?([A-Z][a-z]+) (?:referrals|applications|reports)\b/.exec(why[3]!)?.[1] ? { branch: /\b(?:the\s+)?([A-Z][a-z]+) (?:referrals|applications|reports)\b/.exec(why[3]!)![1] } : {}) } };
      if (/\bwho can\b/i.test(t)) return { tool: 'iam_who_can', args: { what: t } };
      if (TELL_USERS.test(t)) return { tool: 'ops_notice_users', args: {} };
      const rowsFor = FAILING_ROWS.exec(t);
      if (rowsFor) return { tool: 'ops_check_rows', args: { check: rowsFor[1]!.trim() } };
      if (/\bchecks?\b/i.test(t)) return { tool: 'ops_checks_list', args: { failed_only: /\bfailed\b/i.test(t) } };
      return { tool: 'ops_build_status', args: {} };
    },
    tools: [
      {
        name: 'ops_build_status',
        description: 'Last night’s build, and which uploaders arrived late.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          need(ctx);
          const [b, checks] = await Promise.all([ops.build(), ops.checks(true)]);
          const late = b.uploads.filter((u) => u.late);
          const failed = checks.items.map((c) => `${c.name.charAt(0).toLowerCase()}${c.name.slice(1)}${'rowsFailed' in c && c.rowsFailed ? ` (${Number(c.rowsFailed).toLocaleString('en-US')} rows)` : ''}`);
          // The build is named by its date: data can be days old, and "last night's" would hide that.
          const d = new Date(`${b.asOf.slice(0, 10)}T00:00:00Z`);
          const built = /^\d{4}-\d{2}-\d{2}/.test(b.asOf) ? `${d.getUTCDate()} ${new Intl.DateTimeFormat('en-US', { month: 'short', timeZone: 'UTC' }).format(d)} ${d.getUTCFullYear()}` : b.asOf;
          const finished = /^\d{4}-\d{2}-\d{2}$/.test(b.finishedOn) ? (() => { const f = new Date(`${b.finishedOn}T00:00:00Z`); return `${f.getUTCDate()} ${new Intl.DateTimeFormat('en-US', { month: 'short', timeZone: 'UTC' }).format(f)} ${f.getUTCFullYear()}`; })() : b.finishedOn;
          // A stale build or a late file is someone's to chase (T1): a task to raise it with the vendor.
          const chase = [...(b.stale || late.length ? ['Tell everyone the data is stale'] : []), ...(b.stale ? [`Create a task to open a ticket with the vendor: no new build for ${b.ageDays} days`] : []), ...late.slice(0, 1).map((u) => `Create a task to ask the ${u.source} sender why the file arrived at ${u.arrived}, after ${u.dueBy}`)];
          return { ...(chase.length ? { suggestions: chase } : {}), text: `${b.stale ? `**No new build for ${b.ageDays} days.** ` : ''}The latest build finished ${finished}, with data as of ${built}, and **${b.state}**. ${late.length ? `**${late.length}** ${late.length === 1 ? 'uploader' : 'uploaders'} missed the late-file time: ${late.map((u) => `${u.source} (due ${u.dueBy}, arrived ${u.arrived})`).join(', ')}.${late.filter((u) => FEEDS[u.source]).map((u) => ` ${u.source} feeds ${FEEDS[u.source]!.what.toLowerCase()}: anything there may be a day behind.`).join('')}` : 'Every uploader arrived on time.'} ${checks.failed ? `**${checks.failed} of ${checks.total}** data quality checks failed: ${failed.join('; ')}.` : `All ${checks.total} data quality checks passed.`}`, blocks: [withRowActions(moduleTable(spec, 'Uploads', ctx.runId, 'build.state.get', [{ field: 'source', headerName: 'Source', type: 'text' }, { field: 'dueBy', headerName: 'Due by', type: 'text' }, { field: 'arrived', headerName: 'Arrived', type: 'text' }, { field: 'state', headerName: 'State', type: 'text' }, { field: 'feeds', headerName: 'Feeds', type: 'text' }], b.uploads.map((u) => ({ source: u.source, dueBy: u.dueBy, arrived: u.arrived, state: u.late ? 'Late' : 'On time', feeds: FEEDS[u.source]?.what ?? '—' }))), b.uploads.map((u) => (u.late ? { actions: [{ label: 'Tell everyone', link: askLink('Tell everyone the data is stale') }, ...(FEEDS[u.source]?.table && ctx.modules.includes('lineage') ? [{ label: 'What depends on it?', link: askLink(`What depends on ${FEEDS[u.source]!.table}?`) }] : [])] } : undefined)))] };
        },
      },
      {
        name: 'ops_notice_users',
        description: 'Prepare a notice to every active user that the data is stale or a file arrived late, so nobody acts on old figures without knowing. It goes to each person’s notifications. Returns approval_required.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          need(ctx);
          const b = await ops.build();
          const late = b.uploads.filter((u) => u.late);
          if (!b.stale && !late.length) throw new CoreError('INVALID', 'The latest build is current and every file arrived on time, so there’s nothing to tell anyone.');
          const users = (await ops.users()).filter((u) => u.status === 'Active' && u.userId !== ctx.user.id);
          const day = b.asOf.slice(0, 10);
          const title = b.stale ? `DI’s data is from ${day}: no new build for ${b.ageDays} days` : `${late[0]!.source} arrived late: figures from it may be a day behind`;
          const detail = b.stale ? 'Figures across DI are as of that date. The vendor is being chased; DI will say when a new build lands.' : `It arrived at ${late[0]!.arrived}, after ${late[0]!.dueBy}. Anything built on it may be a day behind until tonight’s build.`;
          return { change: { summary: `Tell ${users.length} ${users.length === 1 ? 'user' : 'users'}: ${title}`, changes: [{ label: 'Notice', before: '—', after: title }, { label: 'To', before: '—', after: users.map((u) => u.name).join(', ').slice(0, 200) }], text: `I’ve prepared a notice for **${users.length}** active ${users.length === 1 ? 'user' : 'users'}. It goes to their notifications; nothing leaves DI.`, done: `Told ${users.length} ${users.length === 1 ? 'user' : 'users'}.`, risk: 'medium', records: users.length, apply: { count: users.length }, notify: users.map((u) => ({ userId: u.userId, title, detail, link: '/home' })) } };
        },
        apply: async () => undefined,
      },      {
        name: 'ops_check_rows',
        description: 'A sample of the rows a data quality check turned away at load, with the file and line each came from and why, so the owner can fix them at the source.',
        input: z.object({ check: z.string().min(3).max(80) }).strict(),
        run: async (a: { check: string }, ctx) => {
          need(ctx);
          const r = await ops.rejects(a.check);
          if (!r) return { text: 'Rows a check turns away aren’t kept for this institution yet, so DI can only count them.' };
          if (!r.total) return { text: `No rows are on file as failing “${r.check}”.` };
          const [first] = r.items;
          return {
            text: `**${r.total.toLocaleString('en-US')} rows** failed “${r.check}” and were held back at load, from ${r.files} ${r.files === 1 ? 'file' : 'files'} (${first!.source}). The first: line ${first!.line} of ${first!.file}, ${first!.record}: ${first!.reason.charAt(0).toLowerCase()}${first!.reason.slice(1)} They aren’t in DI’s figures until the source sends them again.`,
            blocks: [moduleTable(spec, `Rows failing “${r.check}”`, ctx.runId, 'dq.rejects', [{ field: 'file', headerName: 'File', type: 'text' }, { field: 'line', headerName: 'Line', type: 'number' }, { field: 'record', headerName: 'Record', type: 'text' }, { field: 'field', headerName: 'Field', type: 'text' }, { field: 'value', headerName: 'Value', type: 'text' }, { field: 'reason', headerName: 'Why', type: 'text' }], r.items.map((x) => ({ file: x.file, line: x.line, record: x.record, field: x.field, value: x.value || '(blank)', reason: x.reason })), r.items[0]!.build)],
            sources: [{ kind: 'table', label: 'Rows held back at load', ref: 'table:stg_reject' }],
          };
        },
      },
      {
        name: 'ops_checks_list',
        description: 'Data quality checks from the last build, by business domain and dimension.',
        input: z.object({ failed_only: z.boolean().default(false) }).strict(),
        run: async (a: { failed_only: boolean }, ctx) => {
          need(ctx);
          const c = await ops.checks(a.failed_only);
          const failed = c.items.filter((x) => !x.passed);
          // A failed check gets an owner (P1): a task for the platform administrator to fix the rows,
          // or for the person asking when that is them.
          const admin = failed.length ? (await ops.users()).find((u) => u.userClass === 'Administrator' && u.status === 'Active') ?? null : null;
          const raise = (x: (typeof failed)[number]) => {
            const what = `fix the ${x.rowsFailed.toLocaleString('en-US')} ${x.domain} rows failing the check “${x.name}”`;
            return admin && admin.name !== ctx.user.name ? { label: `Raise with ${admin.name.split(' ')[0]}`, ask: `Create a task for ${admin.name} to ${what}` } : { label: 'Make it a to-do', ask: `Create a task to ${what}` };
          };
          const table = moduleTable(spec, 'Data quality checks', ctx.runId, 'dq.status_report', [{ field: 'domain', headerName: 'Domain', type: 'text' }, { field: 'dimension', headerName: 'Dimension', type: 'text' }, { field: 'name', headerName: 'Check', type: 'text' }, { field: 'result', headerName: 'Result', type: 'text' }], c.items.map((x) => ({ domain: x.domain, dimension: x.dimension, name: x.name, result: x.passed ? 'Passed' : `Failed, ${x.rowsFailed} rows` })));
          const withOwners = withRowActions(table, c.items.map((x) => (x.passed ? undefined : { actions: [{ label: 'See the failing rows', link: askLink(`Show the failing rows for “${x.name}”`) }, { label: raise(x).label, link: askLink(raise(x).ask) }] })));
          return {
            text: c.failed ? `**${c.failed} of ${c.total} checks failed**${a.failed_only ? `: ${failed.map((x) => `${x.name} in ${x.domain} (${x.rowsFailed.toLocaleString('en-US')} rows)`).join(', ')}` : ''}.${admin ? ` Each failed check can go to ${admin.name === ctx.user.name ? 'your to-dos' : admin.name} as a task from the list.` : ''}` : `All ${c.total} checks passed.`,
            blocks: c.items.length ? [withOwners] : [],
            ...(failed[0] ? { suggestions: [raise(failed[0]).ask] } : {}),
          };
        },
      },
      {
        name: 'iam_who_can',
        description: 'Which classes and people hold a capability.',
        input: z.object({ what: z.string().min(2).max(120) }).strict(),
        run: async (a: { what: string }, ctx) => {
          need(ctx);
          const cap = capabilityFrom(a.what);
          if (!cap) throw new CoreError('INVALID', `Which capability do you mean: ${Object.values(CAPABILITIES).join(', ')}?`);
          const w = await ops.whoCan(cap);
          return { text: `**${w.users.length} ${w.users.length === 1 ? 'person' : 'people'}** can ${CAPABILITIES[cap]}, through the ${w.classes.length > 2 ? `${w.classes.slice(0, -1).join(', ')} and ${w.classes.at(-1)}` : w.classes.join(' and ')} ${w.classes.length === 1 ? 'class' : 'classes'}.`, blocks: [moduleTable(spec, 'Who can', ctx.runId, 'iam.user.list', [{ field: 'name', headerName: 'Name', type: 'text' }, { field: 'userClass', headerName: 'Class', type: 'text' }, { field: 'branch', headerName: 'Branch', type: 'text' }], w.users.slice(0, 25).map((u) => ({ name: u.name, userClass: u.userClass, branch: u.branch ?? 'All' })))] };
        },
      },
      {
        name: 'iam_access_explain',
        description: 'Why someone can or can’t do something, decided by the platform’s rules.',
        input: z.object({ user: z.string().min(2).max(80), what: z.string().min(2).max(120), branch: z.string().max(40).optional() }).strict(),
        run: async (a: { user: string; what: string; branch?: string }, ctx) => {
          need(ctx);
          const cap = capabilityFrom(a.what);
          if (!cap) throw new CoreError('INVALID', `Which capability do you mean: ${Object.values(CAPABILITIES).join(', ')}?`);
          const u = await ops.user(a.user);
          const r = ops.explain(u, cap, a.branch);
          return { text: `**${u.name} ${r.allowed ? 'can' : 'can’t'}** ${CAPABILITIES[cap]}${a.branch ? ` for ${a.branch}` : ''}: ${r.because}` };
        },
      },
      {
        name: 'iam_user_create',
        description: 'Prepare a new user with a class and branch. High risk, re-confirmed on screen. Returns approval_required.',
        input: z.object({ name: z.string().min(2).max(80), user_class: z.string().max(30), branch: z.string().max(40).optional() }).strict(),
        run: async (a: { name: string; user_class: string; branch?: string }, ctx) => {
          need(ctx);
          admin(ctx);
          const userClass = USER_CLASSES.find((c) => c.toLowerCase() === a.user_class.toLowerCase());
          if (!userClass) throw new CoreError('INVALID', `Which class: ${USER_CLASSES.join(', ')}?`);
          if (['Administrator'].includes(userClass) && !ctx.modules.includes('admin')) throw new CoreError('NO_ACCESS', 'You can’t grant a class you don’t hold.');
          return { change: { summary: `Create user ${a.name} as ${userClass}${a.branch ? ` at ${a.branch}` : ''}`, changes: [{ label: 'User', before: '—', after: a.name }, { label: 'Class', before: '—', after: userClass }, { label: 'Purview', before: '—', after: a.branch ?? 'All branches' }], text: `I’ve prepared a new user for **${a.name}**.`, done: `Created **${a.name}** as ${userClass}.`, risk: 'high', stepUp: true, secondApprover: { role: 'An executive or another administrator', policy: 'Access changes' }, apply: { name: a.name, userClass, branch: a.branch ?? null } } };
        },
        apply: async (p: Parameters<OperationsService['createUser']>[0], meta) => ops.createUser(p, meta),
      },
      {
        name: 'iam_user_status',
        description: 'Prepare locking or unlocking a user. Not your own. Returns approval_required.',
        input: z.object({ user: z.string().min(2).max(80), lock: z.boolean() }).strict(),
        run: async (a: { user: string; lock: boolean }, ctx) => {
          need(ctx);
          admin(ctx);
          const u = await ops.user(a.user);
          if (u.userId === ctx.user.id || u.name === ctx.user.name) throw new CoreError('NO_ACCESS', 'I can’t change your own user.');
          const to = a.lock ? 'Locked' : 'Active';
          return { change: { summary: `${a.lock ? 'Lock' : 'Unlock'} ${u.name}`, changes: [{ label: u.name, before: u.status, after: to }], text: `I’ve prepared ${a.lock ? 'locking' : 'unlocking'} **${u.name}**.`, done: `**${u.name}** is now ${to.toLowerCase()}.`, risk: 'high', stepUp: true, secondApprover: { role: 'An executive or another administrator', policy: 'Access changes' }, apply: { userId: u.userId, status: to } } };
        },
        apply: async (p: { userId: string; status: 'Active' | 'Locked' }) => ops.setStatus(p.userId, p.status),
      },
      {
        name: 'iam_user_offboard',
        description: 'Prepare offboarding someone who has left: lock their account. Needs a second approver. Returns approval_required.',
        input: z.object({ user: z.string().min(2).max(80) }).strict(),
        run: async (a: { user: string }, ctx) => {
          need(ctx);
          admin(ctx);
          const u = await ops.user(a.user);
          if (u.userId === ctx.user.id || u.name === ctx.user.name) throw new CoreError('NO_ACCESS', 'I can’t change your own user.');
          if (u.status !== 'Active') throw new CoreError('INVALID', `${u.name}’s account is already ${u.status.toLowerCase()}.`);
          return {
            change: {
              summary: `Offboard ${u.name}: lock their account`,
              changes: [
                { label: 'Account', before: u.status, after: 'Locked' },
                { label: 'Reason', before: '—', after: 'Left the institution' },
                { label: 'Open work', before: '—', after: `Stays in the ${u.branch ?? 'institution'} queues for the team` },
              ],
              text: `I’ve prepared offboarding **${u.name}** (${u.userClass}${u.branch ? `, ${u.branch}` : ''}). Locking stops their sign-in straight away. It needs a second approver: an executive or another administrator.`,
              done: `**${u.name}** is offboarded: their account is locked.`,
              risk: 'high',
              stepUp: true,
              secondApprover: { role: 'An executive or another administrator', policy: 'Access changes' },
              apply: { userId: u.userId, status: 'Locked' },
            },
          };
        },
        apply: async (p: { userId: string; status: 'Locked' }) => ops.setStatus(p.userId, p.status),
      },
      {
        name: 'iam_user_class',
        description: 'Prepare moving a user to another class. Needs a second approver. Returns approval_required.',
        input: z.object({ user: z.string().min(2).max(80), user_class: z.string().max(30) }).strict(),
        run: async (a: { user: string; user_class: string }, ctx) => {
          need(ctx);
          admin(ctx);
          const userClass = USER_CLASSES.find((c) => c.toLowerCase() === a.user_class.toLowerCase());
          if (!userClass) throw new CoreError('INVALID', `Which class: ${USER_CLASSES.join(', ')}?`);
          if (userClass === 'Administrator' && !ctx.modules.includes('admin')) throw new CoreError('NO_ACCESS', 'You can’t grant a class you don’t hold.');
          const u = await ops.user(a.user);
          if (u.userId === ctx.user.id || u.name === ctx.user.name) throw new CoreError('NO_ACCESS', 'I can’t change your own user.');
          if (u.userClass === userClass) throw new CoreError('INVALID', `${u.name} is already in the ${userClass} class.`);
          const can = (c: string) => (CLASSES[c] ?? []).map((k) => CAPABILITIES[k]!);
          const gains = can(userClass).filter((c) => !can(u.userClass).includes(c));
          const loses = can(u.userClass).filter((c) => !can(userClass).includes(c));
          return {
            change: {
              summary: `Move ${u.name} from ${u.userClass} to ${userClass}`,
              changes: [
                { label: 'Class', before: u.userClass, after: userClass },
                ...(gains.length ? [{ label: 'Can now', before: '—', after: gains.join(', ') }] : []),
                ...(loses.length ? [{ label: 'Can no longer', before: loses.join(', '), after: '—' }] : []),
              ],
              text: `I’ve prepared moving **${u.name}** to the ${userClass} class. It needs a second approver: an executive or another administrator.`,
              done: `**${u.name}** is now in the ${userClass} class.`,
              risk: 'high',
              stepUp: true,
              secondApprover: { role: 'An executive or another administrator', policy: 'Access changes' },
              apply: { userId: u.userId, userClass },
            },
          };
        },
        apply: async (p: { userId: string; userClass: string }) => ops.setClass(p.userId, p.userClass),
      },
      {
        name: 'iam_signin_review',
        description: 'Who has not signed in lately. Sign-in history is not recorded yet, so this says so and shows what can be reviewed.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          need(ctx);
          const classes = await ops.classes();
          const active = classes.reduce((n, c) => n + c.active, 0);
          const locked = classes.reduce((n, c) => n + c.locked, 0);
          return {
            text: `DI doesn’t record sign-ins yet, so I can’t tell who hasn’t signed in. Sign-in history arrives with single sign-on through your identity provider. For an access review now: **${active}** active users and **${locked}** locked, by class below.`,
            blocks: [moduleTable(spec, 'Users by class', ctx.runId, 'iam.class.list', [{ field: 'userClass', headerName: 'Class', type: 'text' }, { field: 'active', headerName: 'Active', type: 'count' }, { field: 'locked', headerName: 'Locked', type: 'count' }], classes.map((c) => ({ userClass: c.userClass, active: c.active, locked: c.locked })))],
          };
        },
      },
    ],
  };
  return spec;
}

// ---- 5300 Call Report -------------------------------------------------------------------------

/** A balance as a person reads it: billions to two places, so a quarter's growth still shows. */
const balance = (n: number) => (Math.abs(n) >= 1e9 ? `$${(n / 1e9).toFixed(2)}B` : `$${(n / 1e6).toFixed(1)}M`);
const millions = (n: number) => `$${(n / 1e6).toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}M`;

/**
 * How the ratio got here, in a sentence; "every quarter" only when each one moved the same way. Changes
 * are worked from the ratios as shown, so a reader's subtraction agrees.
 */
export function overQuarters(history: { label: string; ratio: number }[]) {
  const first = history[0];
  const last = history.at(-1);
  if (!first || !last || history.length < 3) return '';
  const steps = history.slice(1).map((h, i) => Math.round((h.ratio - history[i]!.ratio) * 100));
  const way = steps.every((s) => s > 0) ? 'risen every quarter' : steps.every((s) => s < 0) ? 'fallen every quarter' : steps.every((s) => s >= 0) ? 'risen or held steady every quarter' : steps.every((s) => s <= 0) ? 'fallen or held steady every quarter' : 'moved';
  const bp = Math.round((last.ratio - first.ratio) * 100);
  return ` It has ${way} since ${first.label}, from ${first.ratio.toFixed(2)}% to ${last.ratio.toFixed(2)}% at ${last.label} (${bp === 0 ? 'no change' : `${bp > 0 ? 'up' : 'down'} ${Math.abs(bp)} bp`} in all).`;
}

/** The fixes a 5300 needs, answered the same way every time, from wherever they're asked. */
const CR_FIX = /\bdraft (?:the |all (?:the )?|every )?explanations?(?: needed)?(?:\s*[.?!]?$| for (?:the )?(?:5300|(?:[A-Z]{2}\d{4}|\d{3}[A-Z]\d?|\d{3})\b))|\bdraft\b[^?!]*\bexplanations?\b[^?!]*\b5300\b|\blines? (?:still )?needs? (?:an )?explanations?\b|\buncategori[sz]ed gl\b|\bgl accounts? (?:are|is) (?:still )?(?:uncategori[sz]ed|unmapped)\b|\bmap (?:the )?(?:\d+ )?(?:uncategori[sz]ed|unmapped) gl\b|^\s*map gl \d{4} to\b|\bhow is (?:line )?(?:[A-Z]{2}\d{4}|\d{3}[A-Z]\d?) calculated\b/i;
const accountsPhrase = (n: number) => (n === 1 ? 'the uncategorized GL account to its likely line' : `the ${n} uncategorized GL accounts to their likely lines`);
const draftAsk = (codes: string[]) => `Draft the explanation${codes.length === 1 ? '' : 's'} for ${codes.join(' and ')}`;

export function callReportModule(cr: CallReportService, files: FileStore | null = null): ModuleSpec {
  const noAccess = 'The 5300 Call Report is for credit unions with the module. A bank call report is scoped separately by Kinective.';
  const need = (ctx: ModuleContext) => guard(ctx, 'callreport', noAccess);
  const READ_ONLY = 'I can’t submit the 5300: filing in CUOnline stays a person’s action. With your approval I can map an uncategorized GL account to a line, move a loan to another 5300 category, load a charge-off and recovery file, record a manual adjustment, settle a difference from your prepared figures, and write the explanation for a line.';
  const DOWNLOAD = 'Yes. On the **Call Report** page there are three downloads: the **data file** (CSV) and the **XML file**, each 5300 account code and its value after any manual adjustments, for your Call Report software or to map to CUOnline’s import; and the **review workbook** (Excel), every schedule with the prior quarter, the edits, the explanations, the manual adjustments and the check against your prepared figures, for sign-off. While edits are open the files are marked DRAFT. Filing in CUOnline stays with you.';
  const code = /\b(\d{3}[A-Z]?\d?|[A-Z]{2}\d{4}|\d{4}[A-Z])\b/;
  const SCHEDULES: [RegExp, string, string?][] = [
    [/balance sheet|financial condition|\bassets\b|liabilit/i, 'SFC'],
    [/income|expense|net income|earnings/i, 'SIE'],
    [/delinquen|past due/i, 'A', 'Section 2 - Delinquent Loans & Leases: Total'],
    [/charge[- ]?offs?|recover/i, 'A', 'Section 3'],
    [/schedule a\b|loans by type|loan types/i, 'A', 'Section 1'],
    [/schedule b\b|investment/i, 'B'],
    [/schedule d\b|members|insured/i, 'D'],
  ];
  const money = (n: number | null) => (n === null ? '' : dollars(n));
  const change = (l: CallReportLine) => (l.change === null ? '' : `${l.change >= 0 ? 'up' : 'down'} ${dollars(Math.abs(l.change))}${l.pct !== null ? ` (${Math.abs(l.pct)}%)` : ''}`);
  const lineRows = (ls: CallReportLine[]) => ls.map((l) => ({ code: l.code, name: l.name, prior: l.prior ?? 0, current: l.current ?? 0, change: l.pct === null ? '' : `${l.pct}%` }));
  const lineCols = (prior: string, current: string) => [{ field: 'code', headerName: 'Account', type: 'text' as const }, { field: 'name', headerName: 'Line', type: 'text' as const }, { field: 'prior', headerName: prior, type: 'currency' as const }, { field: 'current', headerName: current, type: 'currency' as const }, { field: 'change', headerName: 'Change', type: 'text' as const }];
  // Few enough columns that each row's Map button stays on a laptop screen.
  const glCols = [{ field: 'gl', headerName: 'GL account', type: 'text' as const }, { field: 'name', headerName: 'Name', type: 'text' as const, width: 160 }, { field: 'balance', headerName: 'Balance', type: 'currency' as const }, { field: 'likely', headerName: 'Likely 5300 line', type: 'text' as const, width: 160 }];
  /** The uncategorized accounts, each row offering its mapping, and one action for all of them. */
  const glBlock = async (gl: Awaited<ReturnType<CallReportService['uncategorized']>>, runId: string) => {
    const lines = await cr.lines();
    const actions = gl.map((g) => {
      const line = cr.lineFor(lines, g.likelyLine);
      return line ? { actions: [{ label: `Map to ${line.code}`, link: askLink(`Map GL ${g.glNumber} to ${line.code}`) }] } : undefined;
    });
    const mappable = actions.filter(Boolean).length;
    const shown = gl.map((g) => {
      const line = cr.lineFor(lines, g.likelyLine);
      return { gl: g.glNumber, name: g.name, balance: g.balance, likely: line ? `${line.code} ${shortName(line.name)}` : (g.likelyLine ?? 'Not suggested') };
    });
    return withTableActions(withRowActions(moduleTable(spec, 'Uncategorized GL accounts', runId, 'callreport.gl_uncategorized', glCols, shown), actions), mappable > 1 ? [{ label: 'Map them all', ask: `Map ${accountsPhrase(mappable)}` }] : []);
  };
  /** Where the filing stands after a fix, so the next step is plain. */
  const standing = async () => {
    const r = await cr.readiness();
    const needed = r.explanations.filter((e) => e.status === 'Needed').map((e) => e.code);
    const text = r.errors.length ? ` ${r.errors.length} ${r.errors.length === 1 ? 'error still blocks' : 'errors still block'} submission: ${r.errors.map((c) => c.detail).join(' ')}` : needed.length ? ' No error blocks submission now.' : ' No error blocks submission, and every large change is explained.';
    return { text: `${text}${needed.length ? ` ${needed.length} ${needed.length === 1 ? 'line still needs' : 'lines still need'} an explanation.` : ''}`, suggestions: [...(r.uncategorized.length ? [`Map ${accountsPhrase(r.uncategorized.length)}`] : []), ...(needed.length ? [draftAsk(needed)] : []), 'Are we ready to file the 5300?'] };
  };
  type Mapping = { glNumber: string; code: string; from: string | null; balance: number };
  const mapAll = async (p: Mapping[], meta: { approvalId: string }, ctx: ModuleContext) => {
    for (const [i, g] of p.entries()) await cr.mapGl(g, { by: ctx.user.name, approvalId: p.length > 1 ? `${meta.approvalId}.${i}` : meta.approvalId });
    const now = await standing();
    return { text: `${p.length === 1 ? `GL ${p[0]!.glNumber} now maps to ${p[0]!.code}.` : `Mapped ${p.length} GL accounts: ${p.map((g) => `${g.glNumber} to ${g.code}`).join(', ')}.`}${now.text}`, suggestions: now.suggestions };
  };
  const explainAll = async (p: { code: string; explanation: string }[], by: string) => {
    for (const e of p) await cr.explain(e.code, e.explanation, by);
    const now = await standing();
    return { text: `Wrote the ${p.length === 1 ? 'explanation' : 'explanations'} for ${p.map((e) => e.code).join(' and ')}.${now.text}`, suggestions: now.suggestions };
  };
  const spec: ModuleSpec = {
    id: 'callreport',
    prefix: 'cr',
    exact: CR_FIX,
    agent: 'Call Report',
    request: /\b5300\b|\bcall report\b|\btrial balance\b|\bcharge-?offs? and recover(?:y|ies) (?:upload|file)\b|\bmap (?:gl )?\d{4} to\b|\bprepared (?:5300|figures?|numbers)\b|\bmanual adjustments?\b|\b(?:di|di’s|di's|the prepared figure|our figure) is (?:correct|right) on\b|\badjust (?:line )?\d{3}[A-Z]?\d?\b|\bexplanation for (?:line )?\d{3}[A-Z]?\d?\b|\bready to file\b|\bschedule [A-I]\b|\bline \d{3}[A-Z]?\b|\b(how is|why did) \d{3}[A-Z]?\b|\buncategori[sz]ed gl\b|\bgl accounts? (are|is) (uncategori[sz]ed|unmapped)\b|\bnet worth ratio\b|\bwell capitali[sz]ed\b|\bcculr\b|\bpca\b/i,
    noAccess,
    sources: [{ kind: 'table', label: '5300 Call Report', ref: 'table:cr_line' }],
    prompt: ({ tenant, user, title }) => `You are the Call Report agent inside Kinective Data Intelligence (DI) for ${tenant}. ${user} (${title}) prepares the quarterly NCUA Form 5300, ${CALL_REPORT_EDITION}. Lines are NCUA account codes (025B total loans and leases, 018 total shares and deposits, 041B loans 60+ days delinquent, 010 total assets, 997 net worth, 998 net worth ratio). NCUA edits are Errors, which block submission, and Warnings, which need an explanation in the comments.

- "Are we ready to file Q3?", "what's blocking the 5300?", "when is it due?": cr_readiness. It names any uncategorized GL accounts.
- "Which GL accounts are uncategorized?": cr_uncategorized.
- "How is 025B calculated?", "why did 041B go up?", "what's in line 013?": cr_line_explain with the account code.
- "What moved more than 10% since last quarter?": cr_variance. "Which lines need an explanation?": cr_variance with needed_only.
- "Show schedule A delinquency", "show the balance sheet", "show charge-offs": cr_schedule with the schedule (SFC, SIE, A, B, D, G) and, for Schedule A, a section word.
- "What's our net worth ratio?", "show it by quarter", "how has it trended?", "are we well capitalized?", "are we on the CCULR?": cr_capital. It returns every quarter on file.
- "Draft the explanations", "draft the explanation for AS0007": cr_explain_draft, from the report's own figures, for approval.
- "Check our figures against DI", "where do we differ from our prepared 5300?": cr_reconcile.
- "DI is correct on 013 because…", "the prepared figure is right on 370, adjust DI", "that's explained: …": cr_resolve (resolution DI correct, Prepared correct or Explained, with the person's reason).
- "Adjust 003 by $412,600 for loans locked after the build": cr_adjust (amount, reason Timing, Participation, Mapping, Off-core loans, Correction or Other, and a note). "Show the manual adjustments": cr_adjustments.
- "Use this explanation for 003: …": cr_explain_write.
- "Show the loan trial balance", "deposit trial balance": cr_trial_balance (kind loan or deposit), each category's core balance against the 5300 lines it feeds.
- "Map GL 1795 to line 009C": cr_gl_map (gl, code), which also carries its balance into the line. "Map the uncategorized GL accounts" (to their likely lines): cr_gl_map_suggested.
- "Loan 12345 belongs on 370, not 385: it's a used vehicle": cr_loan_override (loan_id, to, reason).
- "Load the charge-off file", "check our charge-offs and recoveries upload": cr_chargeoff_upload (file uploaded on the Files page).
- Every change needs approval. You never submit the 5300: say a person does that.`,
    plan: (text) => {
      const t = clean(text);
      const lineCode = [...text.matchAll(new RegExp(code.source, 'g'))].map((m) => m[1]!).find((c) => c !== '5300');
      const because = /\b(?:because|since|as|:)\s+(.{5,300})$/i.exec(text)?.[1]?.trim();
      if (/\bdraft\b[^?!]*\bexplanations?\b/i.test(t) && !/\bexplanation\b[^:]*:\s*.{10,}/i.test(text)) {
        const codes = [...new Set([...text.matchAll(/\b([A-Z]{2}\d{4}|\d{3}[A-Z]\d?|\d{3})\b/g)].map((m) => m[1]!))];
        return { tool: 'cr_explain_draft', args: codes.length ? { codes } : {} };
      }
      if (/\blines? (?:still )?needs? (?:an )?explanations?\b/i.test(t)) return { tool: 'cr_variance', args: { min_pct: 25, needed_only: true } };
      // Settling a difference from the prepared figures, adjusting a line, writing an explanation.
      if (lineCode && /\b(?:di|di’s|di's)(?: figure)? is (?:correct|right)\b/i.test(t)) return { tool: 'cr_resolve', args: { code: lineCode, resolution: 'DI correct', reason: because ?? 'DI’s figure agrees with the source records.' } };
      if (lineCode && /\b(?:prepared|our|cu|credit union’s|credit union's)(?: figure| amount| number)? is (?:correct|right)\b|\badjust di\b/i.test(t)) return { tool: 'cr_resolve', args: { code: lineCode, resolution: 'Prepared correct', reason: because ?? 'The prepared figure agrees with the source records.' } };
      if (lineCode && /\b(?:that’s|that's|it’s|it's|is) explained\b|\bmark (?:it|\w+) (?:as )?explained\b/i.test(t)) return { tool: 'cr_resolve', args: { code: lineCode, resolution: 'Explained', reason: because ?? 'Explained by the preparer.' } };
      const amt = /\bby\s+([+−-]?)\s*\$?\s*([\d,]+(?:\.\d+)?)\s*(k|m|million|thousand)?/i.exec(text);
      if (lineCode && amt && /\badjust\b/i.test(t)) {
        const n = Number(amt[2]!.replace(/,/g, '')) * (/^m|million/i.test(amt[3] ?? '') ? 1e6 : /^k|thousand/i.test(amt[3] ?? '') ? 1e3 : 1) * (amt[1] ? -1 : 1);
        const reason = /\btiming|after the build|cleared|locked\b/i.test(t) ? 'Timing' : /\bparticipation/i.test(t) ? 'Participation' : /\bmapping|mapped\b/i.test(t) ? 'Mapping' : /\boff[- ]core\b/i.test(t) ? 'Off-core loans' : /\bcorrect/i.test(t) ? 'Correction' : 'Other';
        return { tool: 'cr_adjust', args: { code: lineCode, amount: n, reason, note: (/\bfor\s+(.{5,300})$/i.exec(text)?.[1] ?? because ?? text).trim().slice(0, 300) } };
      }
      if (/\b(?:manual )?adjustments?\b/i.test(t) && !/\badjust \w/i.test(t)) return { tool: 'cr_adjustments', args: {} };
      const explanation = /\b(?:use|write|add|record|save)\b[^.?!:]*\bexplanation\b[^:]*:\s*(.{10,400})$/i.exec(text);
      if (lineCode && explanation) return { tool: 'cr_explain_write', args: { code: lineCode, explanation: explanation[1]!.trim() } };
      if (/\b(reconcil\w*|compare|check)\b[^.?!]*\b(prepared|our own|our figures|our numbers|cu amount|workbook)\b|\bwhere (?:do|does) (?:we|di|it) differ\b|\bdifferences? (?:from|with|between)\b/i.test(t)) return { tool: 'cr_reconcile', args: {} };
      if (/\bby product\b[^.?!]*\b5300\b|\b5300\b[^.?!]*\bby product\b|\bproduct (?:codes?|lines?|mapping)\b/i.test(t)) return { tool: 'cr_product_lines', args: {} };
      if (/\btrial balance\b/i.test(t)) return { tool: 'cr_trial_balance', args: { kind: /\bdeposit|share/i.test(t) ? 'deposit' : 'loan' } };
      const glm = /\bmap\s+(?:gl\s+(?:account\s+)?)?(\d{4})\b[^.?!]*?\bto\s+(?:line\s+)?([A-Z0-9]{3,8})\b/i.exec(text);
      if (glm) return { tool: 'cr_gl_map', args: { gl: glm[1]!, code: glm[2]!.toUpperCase() } };
      if (/\bmap\b/i.test(t) && /\buncategori[sz]ed\b|\bunmapped\b/i.test(t)) return { tool: 'cr_gl_map_suggested', args: {} };
      const lo = /\bloan\s+#?(\d{3,})\b[^.?!]*?\b(?:belongs|goes|is|should be|report(?:ed)?)\s+(?:on|under|in|to|as)\s+(?:line\s+)?([A-Z0-9]{3,8})\b/i.exec(text);
      if (lo) return { tool: 'cr_loan_override', args: { loan_id: Number(lo[1]), to: lo[2]!.toUpperCase(), reason: (because ?? 'Reported on the line that fits the loan.').slice(0, 300) } };
      if (/\bcharge-?offs?\b[^.?!]*\b(?:upload|file|csv|load)\b|\b(?:upload|file|csv|load)\b[^.?!]*\b(?:charge-?offs?|recoveries)\b/i.test(t)) return { tool: 'cr_chargeoff_upload', args: { file: /\b([\w.-]+\.csv)\b/i.exec(text)?.[1] ?? '' } };
      if (/\b(download|export|excel|csv|xml|spreadsheet|workbook|upload file|send (it )?to cuonline|get it (in)?to cuonline)\b/i.test(t)) return { say: DOWNLOAD };
      if (/\b(can|could|are|will) (you|di)\b|\babilit|\bable to\b|\bdo you\b|\bis it possible\b/i.test(t) && /\b(create|prepare|produce|build|generate|make|fill out|fill in)\b/i.test(t)) return { tool: 'cr_overview', args: {} };
      if (/\b(submit|file it)\b/i.test(t) && !/\bready\b|\bdue\b/i.test(t)) return { say: READ_ONLY };
      if (/\buncategori[sz]ed\b|\bunmapped\b|\bgl accounts?\b/i.test(t)) return { tool: 'cr_uncategorized', args: {} };
      if (/net worth|capital|\bpca\b|cculr|leverage/i.test(t)) return { tool: 'cr_capital', args: /\b(down|falling|fell|dropp\w*|declin\w*)\b/i.test(t) ? { asked_down: true } : {} };
      if (/\bready\b|\bdue\b|\bblock|\bfiling\b/i.test(t)) return { tool: 'cr_readiness', args: {} };
      const line = code.exec(text)?.[1];
      if (line && line !== '5300') return { tool: 'cr_line_explain', args: { code: line } };
      if (/\bmoved|\bchanged?|\bvariance|\bexplanation|\b\d+(\.\d+)?\s*%/i.test(t)) return { tool: 'cr_variance', args: { min_pct: Number(/(\d+(?:\.\d+)?)\s*%/.exec(t)?.[1] ?? 10), ...(/\bschedule ([A-Z])\b/i.exec(t)?.[1] ? { schedule: /\bschedule ([A-Z])\b/i.exec(t)![1]!.toUpperCase() } : {}) } };
      const s = SCHEDULES.find(([re]) => re.test(t));
      if (s) return { tool: 'cr_schedule', args: { schedule: s[1], ...(s[2] ? { section: s[2] } : {}) } };
      return { tool: 'cr_readiness', args: {} };
    },
    tools: [
      {
        name: 'cr_product_lines',
        description: 'The 5300 loan amount lines as the loan products would report them (each product carries its 5300 line), beside what the 5300 reports today with its category split, and the difference. Informational: the 5300 keeps its current mapping.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          need(ctx);
          const x = await cr.productLines();
          if (x === null) return { text: 'Loan products aren’t loaded for this institution yet.' };
          const moved = x.filter((r) => Math.abs(r.difference) >= 1);
          return {
            text: `By loan product, the 5300 loan lines would differ from today’s category split on ${moved.length} of ${x.length} lines${moved[0] ? `; the largest is **${moved[0].code}** ${moved[0].name}, ${dollars(Math.abs(moved[0].difference))} ${moved[0].difference > 0 ? 'more' : 'less'}` : ''}. Today’s 5300 splits Auto and Business loans by a fixed share; each product names its own line. Product balances are from the latest build, the 5300 at quarter-end. The 5300 keeps its current mapping until you decide to switch.`,
            blocks: [moduleTable(spec, '5300 loan lines by product', ctx.runId, 'cr.product_lines', [{ field: 'code', headerName: 'Account', type: 'text' }, { field: 'name', headerName: 'Line', type: 'text' }, { field: 'loans', headerName: 'Loans', type: 'count' }, { field: 'byProduct', headerName: 'By product', type: 'currency' }, { field: 'reported', headerName: 'On the 5300', type: 'currency' }, { field: 'difference', headerName: 'Difference', type: 'currency' }], x as unknown as Record<string, string | number>[])],
          };
        },
      },
      {
        name: 'cr_trial_balance',
        description: 'The loan or deposit trial balance: each product category’s balance and account count from the core, the 5300 lines it feeds, what they report this quarter, and the difference.',
        input: z.object({ kind: z.enum(['loan', 'deposit']).default('loan') }).strict(),
        run: async (a: { kind?: 'loan' | 'deposit' }, ctx) => {
          need(ctx);
          const tb = await cr.trialBalance(a.kind ?? 'loan');
          const isLoan = tb.kind === 'loan';
          return {
            text: `The ${tb.kind} trial balance: the core holds **${dollars(tb.core)}**, the 5300 reports **${dollars(tb.reported)}**${Math.abs(tb.difference) >= 1 ? `, **${dollars(Math.abs(tb.difference))} ${tb.difference > 0 ? 'more' : 'less'}** on the 5300` : ', and they agree'}.${isLoan ? ' Loans split across two lines (Auto, Business) are compared as a pair.' : ' Every share account rolls into line 013.'} The core balances are from the latest nightly build and the 5300 is at quarter-end, so some difference is new business and payments since then.`,
            blocks: [moduleTable(spec, `${isLoan ? 'Loan' : 'Deposit'} trial balance`, ctx.runId, 'cr.trial_balance', [{ field: 'category', headerName: 'Category', type: 'text' }, { field: 'accounts', headerName: 'Accounts', type: 'count' }, { field: 'balance', headerName: 'Core balance', type: 'currency' }, { field: 'lines', headerName: '5300 lines', type: 'text' }, ...(isLoan ? [{ field: 'reported', headerName: 'On the 5300', type: 'currency' as const }, { field: 'difference', headerName: 'Difference', type: 'currency' as const }] : [])], tb.rows as unknown as Record<string, string | number>[])],
          };
        },
      },
      {
        name: 'cr_gl_map',
        description: 'Map a GL account to a 5300 input line (an uncategorized one, or remap one). Its balance moves into that line, and out of the old one, as a Mapping adjustment. Needs approval.',
        input: z.object({ gl: z.string().regex(/^\d{4}$/), code: z.string().min(3).max(12) }).strict(),
        run: async (a: { gl: string; code: string }, ctx) => {
          need(ctx);
          const x = await cr.glMapPreview(a.gl, a.code);
          if (x.gl.from === x.line.code) return { text: `GL ${x.gl.glNumber} already maps to ${x.line.code}.` };
          return {
            change: {
              summary: `Map GL ${x.gl.glNumber} to ${x.line.code}`,
              changes: [{ label: `GL ${x.gl.glNumber} ${x.gl.name}`.slice(0, 80), before: x.gl.from ?? 'Uncategorized', after: `${x.line.code} ${x.line.name}`.slice(0, 80) }, ...x.touched.slice(0, 8).map((t) => ({ label: `${t.line.code} ${t.line.name}`.slice(0, 80), before: dollars(t.line.current ?? 0), after: dollars((t.line.current ?? 0) + t.delta) }))],
              text: `I’ve prepared mapping **GL ${x.gl.glNumber}** (${x.gl.name}, ${dollars(x.gl.balance)}) to **${x.line.code}** ${x.line.name}. Its balance carries into the line and the totals above it as a Mapping adjustment.`,
              done: `GL ${x.gl.glNumber} now maps to ${x.line.code}.`,
              risk: 'medium',
              apply: { glNumber: x.gl.glNumber, code: x.line.code, from: x.gl.from, balance: x.gl.balance },
            },
          };
        },
        apply: async (p: Mapping, meta, ctx) => mapAll([p], meta, ctx),
      },
      {
        name: 'cr_gl_map_suggested',
        description: 'Prepare mapping every uncategorized GL account to its likely 5300 line, in one approval. Accounts with no likely line are left for a person to name. Needs approval.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          need(ctx);
          const [gl, lines] = await Promise.all([cr.uncategorized(), cr.lines()]);
          if (!gl.length) return { text: 'Every GL account is mapped to a 5300 line.' };
          const planned = gl.flatMap((g) => {
            const line = cr.lineFor(lines, g.likelyLine);
            return line ? [{ g, line }] : [];
          });
          if (!planned.length) return { text: 'None of the uncategorized accounts has a likely line. Name the line for each, such as “Map GL 1795 to 009C”.' };
          const total = planned.reduce((s, x) => s + x.g.balance, 0);
          const left = gl.length - planned.length;
          return {
            change: {
              summary: `Map ${planned.length} GL ${planned.length === 1 ? 'account' : 'accounts'} to ${planned.length === 1 ? 'its likely line' : 'their likely lines'}`,
              changes: planned.map((x) => ({ label: `GL ${x.g.glNumber} ${x.g.name}`.slice(0, 80), before: `Uncategorized, ${dollars(x.g.balance)}`, after: `${x.line.code} ${x.line.name}`.slice(0, 80) })),
              text: `I’ve prepared mapping ${planned.length === 1 ? 'the account' : `the ${planned.length} accounts`}, **${dollars(total)}** in balances, to ${planned.length === 1 ? 'its likely line' : 'their likely lines'}, listed below.${left ? ` ${left} ${left === 1 ? 'has' : 'have'} no likely line, so ${left === 1 ? 'it stays' : 'they stay'} for you to name.` : ' That clears the error blocking submission.'}`,
              done: `Mapped ${planned.length} GL ${planned.length === 1 ? 'account' : 'accounts'}.`,
              risk: 'medium',
              records: planned.length,
              apply: planned.map((x) => ({ glNumber: x.g.glNumber, code: x.line.code, from: null, balance: x.g.balance })),
            },
          };
        },
        apply: async (p: Mapping[], meta, ctx) => mapAll(p, meta, ctx),
      },
      {
        name: 'cr_explain_draft',
        description: 'Prepare the explanations NCUA asks for on large changes, drafted from the report’s own figures, for the account codes given or every line still needing one. The person adds the business reason or approves. Needs approval.',
        input: z.object({ codes: z.array(z.string().min(3).max(12)).min(1).max(10).optional() }).strict(),
        run: async (a: { codes?: string[] }, ctx) => {
          need(ctx);
          const was = await cr.explanations();
          const codes = a.codes?.map((c) => c.toUpperCase()) ?? was.filter((e) => e.status === 'Needed').map((e) => e.code);
          if (!codes.length) return { text: 'No line needs an explanation this quarter.' };
          const drafts = await Promise.all(codes.map((c) => draftExplanation(cr, c)));
          return {
            change: {
              summary: `${drafts.length === 1 ? 'Explanation' : 'Explanations'} for ${codes.join(' and ')}`.slice(0, 200),
              changes: drafts.map((d) => ({ label: `${d.line.code} ${d.line.name}`.slice(0, 60), before: was.find((e) => e.code === d.line.code)?.explanation ?? 'Needed', after: d.text })),
              text: `I’ve drafted ${drafts.length === 1 ? 'the explanation' : `${drafts.length} explanations`} from the report’s own figures:\n\n${drafts.map((d) => `**${d.line.code}**: ${d.text}`).join('\n\n')}\n\nThe figures say what changed, not why. To add the business reason, say “Use this explanation for ${drafts[0]!.line.code}: …”; or approve to save ${drafts.length === 1 ? 'it' : 'them'} as written.`,
              done: `Wrote the ${drafts.length === 1 ? 'explanation' : 'explanations'} for ${codes.join(' and ')}.`,
              risk: 'low',
              records: drafts.length,
              apply: drafts.map((d) => ({ code: d.line.code, explanation: d.text })),
            },
          };
        },
        apply: async (p: { code: string; explanation: string }[], _meta, ctx) => explainAll(p, ctx.user.name),
      },
      {
        name: 'cr_loan_override',
        description: 'Report one loan on a different 5300 loan line than its category puts it on (for example a used vehicle loan on 370 rather than 385), with the reason. Its balance moves between the two lines as a pair of Mapping adjustments. Needs approval.',
        input: z.object({ loan_id: z.number().int().positive(), to: z.string().min(3).max(12), from: z.string().max(12).optional(), reason: z.string().min(5).max(300) }).strict(),
        run: async (a: { loan_id: number; to: string; from?: string; reason: string }, ctx) => {
          need(ctx);
          const l = await cr.loanForOverride(a.loan_id);
          const to = cr.loanLines().find((x) => x.code.toLowerCase() === a.to.toLowerCase());
          if (!to) return { text: `${a.to} isn’t a 5300 loan amount line. They are: ${cr.loanLines().map((x) => `${x.code} ${x.name}`).join('; ')}.` };
          const from = l.overriddenTo ?? a.from ?? (l.lines.length === 1 ? l.lines[0]!.code : undefined);
          if (!from) return { text: `Loan ${l.loanId} is ${l.category}, which the 5300 splits across ${l.lines.map((x) => `${x.code} ${x.name}`).join(' and ')}. Which line is it reported on now?` };
          if (from === to.code) return { text: `Loan ${l.loanId} is already reported on ${to.code}.` };
          return {
            change: {
              summary: `Report loan ${l.loanId} on ${to.code} instead of ${from}`,
              changes: [
                { label: `Loan ${l.loanId}, ${l.borrower}`.slice(0, 80), before: `${from} (${l.category})`, after: `${to.code} ${to.name}`.slice(0, 80) },
                { label: `${from}`, before: '—', after: `−${dollars(l.balance)}` },
                { label: `${to.code}`, before: '—', after: `+${dollars(l.balance)}` },
              ],
              text: `I’ve prepared reporting **loan ${l.loanId}** (${l.borrower}, ${dollars(l.balance)}) on **${to.code}** ${to.name} instead of ${from}: ${a.reason}`,
              done: `Loan ${l.loanId} is now reported on ${to.code}.`,
              risk: 'medium',
              apply: { loanId: l.loanId, from, to: to.code, amount: l.balance, reason: a.reason },
            },
          };
        },
        apply: async (p: { loanId: number; from: string; to: string; amount: number; reason: string }, meta, ctx) => {
          await cr.overrideLoan(p, { by: ctx.user.name, approvalId: meta.approvalId });
        },
      },
      {
        name: 'cr_chargeoff_upload',
        description: 'Check an uploaded charge-off and recovery file (CSV with loan number or category, type Charge-off or Recovery, amount, date) against DI’s 5300 charge-off and recovery lines, line by line; on approval keep the rows and adjust each line that differs to the file.',
        input: z.object({ file: z.string().max(120) }).strict(),
        run: async (a: { file: string }, ctx) => {
          need(ctx);
          if (!files) return { text: 'Uploads aren’t set up for this institution.' };
          const staged = await files.stagedContent(ctx.user.id, a.file || undefined);
          if (!/\.csv$/i.test(staged.name)) return { text: `${staged.name} isn’t a CSV. Save it with columns for the loan number (or category), type (Charge-off or Recovery), amount and date.` };
          const lines = staged.body.toString('utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter((l) => l.trim());
          const head = csvCells(lines[0] ?? '').map((h) => h.toLowerCase());
          const col = (re: RegExp) => head.findIndex((h) => re.test(h));
          const [cLoan, cCat, cType, cAmt, cDate] = [col(/loan/), col(/categor|product/), col(/type|kind/), col(/amount/), col(/date|posted/)];
          if (cAmt < 0 || (cLoan < 0 && cCat < 0)) return { text: 'The header needs an amount column and a loan number or category column.' };
          const parsed = lines.slice(1, 2001).map((l) => csvCells(l)).map((c) => ({ ...(cLoan >= 0 && c[cLoan] ? { loanId: Number(String(c[cLoan]).replace(/\D/g, '')) } : {}), ...(cCat >= 0 && c[cCat] ? { category: c[cCat] } : {}), kind: (cType >= 0 && /recover/i.test(c[cType] ?? '') ? 'Recovery' : 'Charge-off') as 'Charge-off' | 'Recovery', amount: Math.abs(Number(String(c[cAmt] ?? '0').replace(/[$,]/g, ''))) || 0, ...(cDate >= 0 && /^\d{4}-\d{2}-\d{2}$/.test(c[cDate] ?? '') ? { posted: c[cDate] } : {}) }));
          const x = await cr.chargeoffCheck(parsed);
          const table = moduleTable(spec, `${staged.name} against the 5300`, ctx.runId, 'cr.chargeoffs', [{ field: 'code', headerName: 'Account', type: 'text' }, { field: 'name', headerName: 'Line', type: 'text' }, { field: 'file', headerName: 'File', type: 'currency' }, { field: 'di', headerName: 'DI', type: 'currency' }, { field: 'difference', headerName: 'Difference', type: 'currency' }], x.byLine);
          const problems = x.problems.length ? [moduleTable(spec, 'Rows that won’t load', ctx.runId, 'cr.chargeoffs.problems', [{ field: 'row', headerName: 'Row', type: 'text' }, { field: 'problem', headerName: 'Why', type: 'text' }], x.problems.map((p) => ({ row: String(p.row), problem: p.problem })))] : [];
          const differ = x.byLine.filter((l) => Math.abs(l.difference) >= 0.01);
          if (!differ.length) return { text: `**${staged.name}** agrees with DI on every charge-off and recovery line it touches.`, blocks: [table, ...problems] };
          return {
            change: {
              summary: `Load ${staged.name} and adjust ${differ.length} 5300 ${differ.length === 1 ? 'line' : 'lines'}`,
              changes: differ.slice(0, 12).map((l) => ({ label: `${l.code} ${l.name}`.slice(0, 80), before: dollars(l.di), after: dollars(l.file) })),
              text: `**${staged.name}** has ${x.placed.length} rows; **${differ.length}** of its lines differ from DI (listed below). Approving keeps the file and adjusts each of those lines to the file’s total, as a Correction.`,
              done: `Loaded ${staged.name}; ${differ.length} 5300 ${differ.length === 1 ? 'line' : 'lines'} adjusted to match it.`,
              risk: 'medium',
              apply: { file: staged.name, placed: x.placed, byLine: x.byLine },
            },
            blocks: [table, ...problems],
          };
        },
        apply: async (p: Parameters<CallReportService['applyChargeoffs']>[0], meta, ctx) => {
          await cr.applyChargeoffs(p, { by: ctx.user.name, approvalId: meta.approvalId });
        },
      },
      {
        name: 'cr_overview',
        description: 'What DI does with the 5300: it prepares every schedule from the warehouse and GL and runs the NCUA edits; a person files. With the quarter’s state and the schedules it covers.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          need(ctx);
          const [lines, r] = await Promise.all([cr.lines(), cr.readiness()]);
          const schedules = [...new Set(lines.map((l) => l.schedule))];
          const rows = schedules.map((sc) => ({ schedule: sc, items: lines.filter((l) => l.schedule === sc).length }));
          const open = [...r.errors.map((c) => c.detail.replace(/\.$/, '')), ...(r.warnings.length ? [`${r.warnings.length} ${r.warnings.length === 1 ? 'warning needs' : 'warnings need'} an explanation`] : [])];
          const state = open.length ? `it isn’t ready yet: ${open.join('; ')}` : 'every edit passes, so it’s ready to review';
          return {
            text: `Yes. DI prepares the ${r.quarter.label} NCUA Form 5300 from the warehouse and the general ledger: **${lines.length} lines on ${schedules.length} schedules** (${schedules.join(', ')}), with the prior quarter beside each, and runs NCUA’s edits before it goes to CUOnline. Right now ${state}. Filing it stays with you.`,
            blocks: [moduleTable(spec, '5300 schedules', ctx.runId, 'callreport.schedules', [{ field: 'schedule', headerName: 'Schedule', type: 'text' }, { field: 'items', headerName: 'Lines', type: 'count' }], rows)],
            suggestions: ['Are we ready to file the 5300?', 'Show schedule A delinquency', 'How is 025B calculated?'],
          };
        },
      },
      {
        name: 'cr_readiness',
        description: 'Whether the quarter can be filed: the edits that failed (Errors block submission, Warnings need an explanation), the uncategorized GL accounts, the explanations still needed and the due date.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          need(ctx);
          const r = await cr.readiness();
          const q = r.quarter;
          const due = new Date(`${q.dueDate}T00:00:00Z`).toLocaleDateString('en-US', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
          const gl = r.uncategorized;
          // A failed mapping check names the accounts, so nobody has to go looking for them.
          const glText = gl.length ? ` The uncategorized GL accounts are ${gl.map((g) => `**${g.glNumber}** ${g.name} (${dollars(g.balance)})`).join(', ')}.` : '';
          const errText = r.errors.length ? ` ${r.errors.length} ${r.errors.length === 1 ? 'error blocks' : 'errors block'} submission: ${r.errors.map((c) => `${c.name}: ${c.detail}`).join(' ')}${glText}` : '';
          const warnText = r.warnings.length ? ` ${r.warnings.length} ${r.warnings.length === 1 ? 'warning needs' : 'warnings need'} an explanation: ${r.warnings.map((c) => c.detail).join(' ')}` : '';
          const checks = moduleTable(spec, 'Edits', ctx.runId, 'dq.status_report', [{ field: 'name', headerName: 'Edit', type: 'text' }, { field: 'severity', headerName: 'Type', type: 'text' }, { field: 'result', headerName: 'Result', type: 'text' }, { field: 'detail', headerName: 'Detail', type: 'text' }], r.checks.map((c) => ({ name: c.editCode ? `${c.editCode}: ${c.name}` : c.name, severity: c.severity, result: c.passed ? 'Passed' : 'Failed', detail: c.detail })));
          const accounts = gl.length ? [await glBlock(gl, ctx.runId)] : [];
          const needed = r.explanations.filter((e) => e.status === 'Needed').map((e) => e.code);
          return {
            text: r.ready && !r.warnings.length ? `The ${q.label} 5300 is **ready to review**: every edit passed. It’s due **${due}** in CUOnline, and filing stays with you.` : r.ready ? `The ${q.label} 5300 has no blocking errors.${warnText} It’s due **${due}** in CUOnline.` : `The ${q.label} 5300 **isn’t ready yet**.${errText}${warnText} It’s due **${due}** in CUOnline.`,
            blocks: [checks, ...accounts],
            suggestions: [...(gl.length ? [`Map ${accountsPhrase(gl.length)}`] : []), ...(needed.length ? [draftAsk(needed)] : []), ...(r.warnings.length ? ['Which lines need an explanation?'] : []), 'What’s our net worth ratio?'],
          };
        },
      },
      {
        name: 'cr_reconcile',
        description: 'Check DI’s figures against the credit union’s own prepared 5300: every line that differs, how much, whether it starts there or follows from a line under it, and how each was settled (DI correct, prepared correct, explained).',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          need(ctx);
          const x = await cr.reconcile();
          if (!x) return { text: 'No prepared figures are on file for this quarter, so there’s nothing to check DI’s against yet. Once your own 5300 is loaded, I’ll compare every line.' };
          const roots = x.items.filter((i) => !i.follows);
          const settledText = (i: (typeof x.items)[number]) => (i.resolution ? `${i.resolution.resolution}: ${i.resolution.reason}` : i.follows ? 'Follows from a line above' : 'Open');
          const head = `I compared **${x.compared} lines** with ${x.upload.file} (uploaded by ${x.upload.by} on ${x.upload.at}): **${x.matched} match**${x.items.length ? ` and **${x.items.length} differ**` : ''}.`;
          const body = roots.length ? ` The differences start on ${roots.length} ${roots.length === 1 ? 'line' : 'lines'}: ${roots.map((i) => `**${i.code}** ${i.name} (prepared ${dollars(i.prepared)}, DI ${dollars(i.di)}, ${i.difference > 0 ? '+' : '−'}${dollars(Math.abs(i.difference))}${i.resolution ? `, settled as ${i.resolution.resolution}` : ''})`).join('; ')}. The rest follow in the totals above them.` : '';
          const open = x.open.length ? ` **${x.open.length}** still ${x.open.length === 1 ? 'needs' : 'need'} settling: say which figure is right, for example “DI is correct on ${x.open[0]!.code} because…” or “The prepared figure is correct on ${x.open[0]!.code}, adjust DI”.` : x.items.length ? ' Every difference is settled.' : '';
          return {
            text: head + body + open,
            blocks: [moduleTable(spec, 'DI against the prepared 5300', ctx.runId, 'callreport.reconcile', [{ field: 'code', headerName: 'Account', type: 'text' }, { field: 'name', headerName: 'Line', type: 'text' }, { field: 'prepared', headerName: 'Prepared', type: 'currency' }, { field: 'di', headerName: 'DI', type: 'currency' }, { field: 'difference', headerName: 'Difference', type: 'currency' }, { field: 'pct', headerName: '% difference', type: 'text' }, { field: 'status', headerName: 'Settled', type: 'text' }], x.items.map((i) => ({ code: i.code, name: i.name, prepared: i.prepared, di: i.di, difference: i.difference, pct: i.pct === null ? '' : `${i.pct}%`, status: settledText(i) })))],
            suggestions: x.open.length ? [`The prepared figure is correct on ${x.open[0]!.code}, adjust DI`, `DI is correct on ${x.open[0]!.code}`] : ['Show the manual adjustments', 'Are we ready to file the 5300?'],
          };
        },
      },
      {
        name: 'cr_resolve',
        description: 'Settle a difference from the prepared figures on one line: DI correct, Prepared correct (records the adjustment that makes DI match, carried into the totals), or Explained. Needs a reason and approval.',
        input: z.object({ code: z.string().min(3).max(12), resolution: z.enum(CR_RESOLUTIONS), reason: z.string().min(5).max(300) }).strict(),
        run: async (a: { code: string; resolution: CrResolution; reason: string }, ctx) => {
          need(ctx);
          const x = await cr.reconcile();
          const item = x?.items.find((i) => i.code.toLowerCase() === a.code.toLowerCase());
          if (!item) throw new CoreError('INVALID', `${a.code} matches the prepared figures, so there’s nothing to settle.`);
          if (item.follows) throw new CoreError('INVALID', `${item.code} only differs because of a line under it. Settle that line and ${item.code} follows.`);
          const adjust = a.resolution === 'Prepared correct' ? item.difference : 0;
          const preview = adjust ? await cr.previewAdjustment(item.code, adjust) : null;
          return {
            change: {
              summary: `${item.code}: ${a.resolution}${adjust ? `, adjust DI by ${adjust > 0 ? '+' : '−'}${dollars(Math.abs(adjust))}` : ''}`,
              changes: [
                { label: `${item.code} ${item.name}`.slice(0, 80), before: `Prepared ${dollars(item.prepared)}, DI ${dollars(item.di)}`, after: a.resolution },
                { label: 'Reason', before: '—', after: a.reason },
                ...(preview ? preview.touched.map((t) => ({ label: `${t.line.code} ${t.line.name}`.slice(0, 80), before: dollars(t.line.current ?? 0), after: dollars((t.line.current ?? 0) + t.delta) })) : []),
              ],
              text: adjust ? `I’ve prepared settling **${item.code}** as *Prepared correct*. It records a manual adjustment of ${adjust > 0 ? '+' : '−'}${dollars(Math.abs(adjust))} with your reason, carried into ${preview!.touched.length - 1} ${preview!.touched.length === 2 ? 'total' : 'totals'} above it. DI’s own figure stays on file beside it.` : `I’ve prepared settling **${item.code}** as *${a.resolution}*, with your reason. No figure changes.`,
              done: adjust ? `**${item.code}** is settled and DI now matches the prepared figure; the adjustment is on record.` : `**${item.code}** is settled as ${a.resolution}.`,
              risk: adjust ? 'medium' : 'low',
              apply: { code: item.code, resolution: a.resolution, reason: a.reason, adjustment: adjust },
            },
          };
        },
        apply: async (p: { code: string; resolution: CrResolution; reason: string; adjustment: number }, meta, ctx) => cr.resolve(p, { by: ctx.user.name, approvalId: meta.approvalId }),
      },
      {
        name: 'cr_adjust',
        description: 'Record a documented manual adjustment to one input line (amount, reason, note), carried into the totals above it. DI’s own figure is kept beside it. Needs approval.',
        input: z.object({ code: z.string().min(3).max(12), amount: z.number().refine((n) => n !== 0, 'The adjustment can’t be zero'), reason: z.enum(CR_ADJUST_REASONS), note: z.string().min(5).max(300) }).strict(),
        run: async (a: { code: string; amount: number; reason: CrAdjustReason; note: string }, ctx) => {
          need(ctx);
          const p = await cr.previewAdjustment(a.code, a.amount);
          return {
            change: {
              summary: `Adjust ${p.line.code} by ${a.amount > 0 ? '+' : '−'}${dollars(Math.abs(a.amount))} (${a.reason})`,
              changes: [...p.touched.map((t) => ({ label: `${t.line.code} ${t.line.name}`.slice(0, 80), before: dollars(t.line.current ?? 0), after: dollars((t.line.current ?? 0) + t.delta) })), { label: 'Reason', before: '—', after: `${a.reason}: ${a.note}` }],
              text: `I’ve prepared a manual adjustment to **${p.line.code}** ${p.line.name}: ${a.amount > 0 ? '+' : '−'}${dollars(Math.abs(a.amount))}, carried into ${p.touched.length - 1} ${p.touched.length === 2 ? 'total' : 'totals'} above it. It’s kept as its own record with your reason; DI’s computed figure isn’t changed.`,
              done: `The adjustment to **${p.line.code}** is recorded and the totals above it follow.`,
              risk: 'medium',
              apply: { code: p.line.code, amount: a.amount, reason: a.reason, note: a.note },
            },
          };
        },
        apply: async (p: { code: string; amount: number; reason: CrAdjustReason; note: string }, meta, ctx) => {
          await cr.adjust(p, { by: ctx.user.name, approvalId: meta.approvalId });
        },
      },
      {
        name: 'cr_adjustments',
        description: 'The manual adjustments recorded this quarter: line, amount, reason, note, who and when.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          need(ctx);
          const adj = await cr.adjustments();
          if (!adj.length) return { text: 'No manual adjustments are recorded this quarter: every figure is DI’s own.' };
          return {
            text: `**${adj.length} manual ${adj.length === 1 ? 'adjustment' : 'adjustments'}** this quarter, net ${dollars(adj.reduce((n, a) => n + a.amount, 0))}. Each is kept beside DI’s own figure and goes into the workpapers.`,
            blocks: [moduleTable(spec, 'Manual adjustments', ctx.runId, 'callreport.adjustments', [{ field: 'code', headerName: 'Account', type: 'text' }, { field: 'name', headerName: 'Line', type: 'text' }, { field: 'amount', headerName: 'Amount', type: 'currency' }, { field: 'reason', headerName: 'Reason', type: 'text' }, { field: 'note', headerName: 'Note', type: 'text' }, { field: 'by', headerName: 'By', type: 'text' }, { field: 'at', headerName: 'When', type: 'text' }], adj.map((a) => ({ code: a.code, name: a.name, amount: a.amount, reason: a.reason, note: a.note, by: a.by, at: a.at })))],
          };
        },
      },
      {
        name: 'cr_explain_write',
        description: 'Write the explanation NCUA asks for on a line that moved, in the person’s words or from a draft they accepted. Needs approval.',
        input: z.object({ code: z.string().min(3).max(12), explanation: z.string().min(10).max(400) }).strict(),
        run: async (a: { code: string; explanation: string }, ctx) => {
          need(ctx);
          const l = await cr.line(a.code.toUpperCase());
          const was = (await cr.explanations()).find((e) => e.code === l.code);
          return {
            change: {
              summary: `Explanation for ${l.code}`,
              changes: [{ label: `${l.code} ${l.name}`.slice(0, 80), before: was?.explanation ?? (was ? 'Needed' : '—'), after: a.explanation }],
              text: `I’ve prepared the explanation for **${l.code}** ${l.name}. It goes into the comments filed with the 5300.`,
              done: `The explanation for **${l.code}** is written.`,
              risk: 'low',
              apply: { code: l.code, explanation: a.explanation },
            },
          };
        },
        apply: async (p: { code: string; explanation: string }, _meta, ctx) => explainAll([p], ctx.user.name),
      },
      {
        name: 'cr_uncategorized',
        description: 'The GL accounts with no 5300 line yet: balance, last posting, the line they most likely belong on, and why they are open.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          need(ctx);
          const gl = await cr.uncategorized();
          if (!gl.length) return { text: 'Every GL account is mapped to a 5300 line.' };
          const total = gl.reduce((n, g) => n + g.balance, 0);
          return {
            text: `**${gl.length} GL ${gl.length === 1 ? 'account has' : 'accounts have'}** no 5300 line yet, totalling **${dollars(total)}**, and that blocks filing. The largest is **${gl[0]!.glNumber}** ${gl[0]!.name} at ${dollars(gl[0]!.balance)}. I can map ${gl.length === 1 ? 'it' : 'them'} to ${gl.length === 1 ? 'its likely line' : 'their likely lines'} for your approval.`,
            blocks: [await glBlock(gl, ctx.runId)],
            suggestions: [`Map ${accountsPhrase(gl.length)}`],
          };
        },
      },
      {
        name: 'cr_line_explain',
        description: 'One 5300 line by its NCUA account code: this quarter against last, and what makes it up (its GL accounts, or for a total the lines its formula adds).',
        input: z.object({ code: z.string().min(3).max(8) }).strict(),
        run: async (a: { code: string }, ctx) => {
          need(ctx);
          const q = await cr.quarters();
          const l = await cr.line(a.code.toUpperCase());
          const value = l.text ?? (l.code === '998' ? `${l.current}%` : money(l.current));
          const how = l.gl.length ? ` It comes from the general ledger: ${l.gl.map((g) => `GL ${g.glNumber} ${g.name}`).join(', ')}.` : l.parts.length ? ` It adds ${l.parts.length} ${l.parts.length === 1 ? 'line' : 'lines'}${l.formula ? ` (${l.formula})` : ''}.` : ` It comes from the ${l.source.toLowerCase()}.`;
          const top = [...l.parts].filter((p) => p.change !== null).sort((x, y) => Math.abs(y.change!) - Math.abs(x.change!))[0];
          const block = l.gl.length
            ? moduleTable(spec, `GL accounts in ${l.code}`, ctx.runId, 'callreport.line.explain', [{ field: 'gl', headerName: 'GL account', type: 'text' }, { field: 'name', headerName: 'Name', type: 'text' }, { field: 'prior', headerName: q.priorLabel ?? 'Prior', type: 'currency' }, { field: 'current', headerName: q.label, type: 'currency' }], l.gl.map((g) => ({ gl: g.glNumber, name: g.name, prior: g.prior, current: g.current })))
            : l.parts.length
              ? moduleTable(spec, `How ${l.code} is built`, ctx.runId, 'callreport.line.explain', lineCols(q.priorLabel ?? 'Prior', q.label), lineRows(l.parts))
              : null;
          return {
            text: `Line **${l.code}**, ${l.name}, is **${value}** at ${q.label}${l.change !== null && l.code !== '998' ? `, ${change(l)} from ${q.priorLabel}` : ''}.${how}${top && top.change ? ` **${top.code}** ${top.name} moved most, ${change(top)}.` : ''}`,
            ...(block ? { blocks: [block] } : {}),
          };
        },
      },
      {
        name: 'cr_variance',
        description: 'Lines that moved by at least a percentage (and $100,000) since last quarter, largest first, with whether each has the explanation NCUA asks for. Excludes the year-to-date income statement unless schedule SIE is asked for.',
        input: z.object({ min_pct: z.number().min(0).max(1000).default(10), schedule: z.string().max(4).optional(), needed_only: z.boolean().optional().describe('Only the lines still needing an explanation before filing.') }).strict(),
        run: async (a: { min_pct: number; schedule?: string; needed_only?: boolean }, ctx) => {
          need(ctx);
          const q = await cr.quarters();
          if (a.needed_only) {
            const all = await cr.variance(25);
            const open = all.filter((l) => l.explanation?.status === 'Needed');
            if (!open.length) return { text: 'Every line that needs an explanation before filing has one.', suggestions: ['Show all 5300 lines that moved 25% or more'] };
            const codes = open.map((l) => l.code);
            const named = open.map((l) => `${shortName(l.name)} (**${l.code}**), ${(l.change ?? 0) >= 0 ? 'up' : 'down'} ${Math.abs(l.pct ?? 0)}%`);
            return {
              text: `**${open.length} ${open.length === 1 ? 'line needs' : 'lines need'} an explanation** before filing: ${named.join(named.length > 2 ? '; ' : ', and ')}. The check covers balance sheet lines that moved more than 25% and $250,000, so other lines that moved don’t need one.`,
              blocks: [
                withTableActions(
                  withRowActions(
                    moduleTable(spec, 'Lines needing an explanation', ctx.runId, 'callreport.variance', [{ field: 'code', headerName: 'Account', type: 'text' }, { field: 'name', headerName: 'Line', type: 'text' }, { field: 'current', headerName: q.label, type: 'currency' }, { field: 'change', headerName: 'Change', type: 'text' }], open.map((l) => ({ code: l.code, name: shortName(l.name), current: l.current ?? 0, change: `${l.pct}%` }))),
                    open.map((l) => ({ link: askLink(`How is ${l.code} calculated?`), actions: [{ label: 'Draft explanation', link: askLink(draftAsk([l.code])) }] })),
                  ),
                  open.length > 1 ? [{ label: 'Draft every explanation needed', ask: draftAsk(codes) }] : [],
                ),
              ],
              // With more than one line the table already offers to draft them all.
              suggestions: [...(open.length > 1 ? [] : [draftAsk(codes)]), 'Show all 5300 lines that moved 25% or more'],
            };
          }
          const v = await cr.variance(a.min_pct, a.schedule);
          if (!v.length) return { text: `No lines moved ${a.min_pct}% or more from ${q.priorLabel}${a.schedule ? ` in schedule ${a.schedule.toUpperCase()}` : ''}.` };
          const needed = v.filter((l) => l.explanation?.status === 'Needed');
          return {
            text: `**${v.length} ${v.length === 1 ? 'line' : 'lines'}** moved ${a.min_pct}% or more from ${q.priorLabel}${a.schedule ? ` in schedule ${a.schedule.toUpperCase()}` : ''}. The largest is **${v[0]!.code}**, ${v[0]!.name}, ${change(v[0]!)}.${needed.length ? ` ${needed.length} still ${needed.length === 1 ? 'needs' : 'need'} an explanation before filing: ${needed.map((l) => `**${l.code}**`).join(', ')}.` : ''}`,
            blocks: [
              withTableActions(
                withRowActions(
                  moduleTable(spec, `Changes from ${q.priorLabel}`, ctx.runId, 'callreport.variance', [...lineCols(q.priorLabel ?? 'Prior', q.label), { field: 'explanation', headerName: 'Explanation', type: 'text' }], v.map((l) => ({ ...lineRows([l])[0]!, explanation: l.explanation ? (l.explanation.explanation ?? 'Needed') : '' }))),
                  v.map((l) => ({ link: askLink(`How is ${l.code} calculated?`), ...(l.explanation?.status === 'Needed' ? { actions: [{ label: 'Draft explanation', link: askLink(draftAsk([l.code])) }] } : {}) })),
                ),
                needed.length > 1 ? [{ label: 'Draft every explanation needed', ask: draftAsk(needed.map((l) => l.code)) }] : [],
              ),
            ],
            suggestions: [...(needed.length ? [draftAsk(needed.map((l) => l.code))] : []), `How is ${v[0]!.code} calculated?`],
          };
        },
      },
      {
        name: 'cr_schedule',
        description: 'The lines of one schedule (SFC balance sheet, SIE income statement, A loans, B investments, D shares and members, G net worth), optionally one section by a word of its name, this quarter against last.',
        input: z.object({ schedule: z.string().min(1).max(4), section: z.string().max(80).optional() }).strict(),
        run: async (a: { schedule: string; section?: string }, ctx) => {
          need(ctx);
          const q = await cr.quarters();
          const all = (await cr.schedule(a.schedule)).filter((l) => !a.section || l.section.toLowerCase().includes(a.section.toLowerCase()));
          // Zero lines are filed but not worth reading; totals always show.
          const shown = all.filter((l) => l.kind === 'total' || (l.current ?? 0) !== 0 || l.text);
          if (!shown.length) return { text: `There’s no schedule ${a.schedule} on this 5300.` };
          const head = shown.find((l) => l.kind === 'total') ?? shown[0]!;
          return {
            text: `${shown[0]!.scheduleName}${a.section ? `, ${shown[0]!.section}` : ''}: **${shown.length} lines** with a balance at ${q.label}${all.length > shown.length ? `, of ${all.length} on the form` : ''}. **${head.code}** ${head.name} is ${head.text ?? money(head.current)}${head.change !== null ? `, ${change(head)}` : ''}.`,
            blocks: [moduleTable(spec, `${shown[0]!.scheduleName}${a.section ? ` · ${shown[0]!.section.replace(/^Section \d+ - /, '')}` : ''}`, ctx.runId, 'callreport.schedule', lineCols(q.priorLabel ?? 'Prior', q.label), lineRows(shown).map((r, i) => (shown[i]!.text ? { ...r, change: shown[i]!.text! } : r)))],
          };
        },
      },
      {
        name: 'cr_capital',
        description: 'Net worth (997), total assets for the ratio (NW0010), the net worth ratio (998) for the quarter being filed and for every earlier quarter on file, its PCA classification (700), and whether the credit union is complex and on the CCULR.',
        input: z.object({ asked_down: z.boolean().optional().describe('Set when the question takes the ratio to be down, falling or dropping.') }).strict(),
        run: async (a: { asked_down?: boolean }, ctx) => {
          need(ctx);
          const q = await cr.quarters();
          const c = await cr.capital();
          const moved = c.priorRatio !== null ? Math.round((c.ratio - c.priorRatio) * 100) : null;
          const history = await cr.capitalHistory();
          return {
            // The answer is whole: a remark from the model would only say the figures again.
            complete: true,
            // A question that takes it to be down is corrected before anything else.
            text: `${a.asked_down && moved !== null && moved >= 0 ? `**It isn’t down.** ` : ''}Our net worth ratio is **${c.ratio.toFixed(2)}%** at ${q.label}${moved !== null ? `, ${moved >= 0 ? 'up' : 'down'} ${Math.abs(moved)} bp from ${q.priorLabel}` : ''}: net worth of ${balance(c.netWorth)} on ${balance(c.assets)} of total assets. That is **${c.classification.toLowerCase()}** (7% or more under 12 CFR 702.102).${c.complex ? ` With assets over $500 million we are complex, and ${c.cculr ? `we have elected the CCULR: the ratio is ${c.ratio >= 9 ? 'above' : 'below'} its 9% minimum, one of four tests to use it` : 'we file the risk-based capital ratio'}.` : ''}${overQuarters(history)}`,
            ...(ctx.modules.includes('networth') ? { suggestions: ['What moved our net worth ratio?', c.complex && c.cculr ? 'Do we qualify for the CCULR?' : 'How can we improve our net worth ratio?'] } : {}),
            ...(history.length > 2 ? { blocks: [moduleTable(spec, `Net worth ratio, last ${history.length} quarters`, ctx.runId, 'callreport.capital_history', [{ field: 'quarter', headerName: 'Quarter', type: 'text' }, { field: 'ratio', headerName: 'Net worth ratio', type: 'percent' }, { field: 'netWorth', headerName: 'Net worth', type: 'currency' }, { field: 'assets', headerName: 'Total assets', type: 'text' }], history.map((h) => ({ quarter: h.label, ratio: h.ratio, netWorth: h.netWorth, assets: millions(h.assets) })))] } : {}),
          };
        },
      },
    ],
  };
  return spec;
}

// ---- collections early warning ----------------------------------------------------------------

const TASK_CAP = 10;
const DRAW_REQUEST = /\bdraw periods?\b|\bend(?:s|ing)? (?:of )?(?:their |the |its )?draws?\b|\bhelocs?\b[^.?!]*\b(?:draw|interest[- ]only|payment shock|reset)\b/i;
const monthOf = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' });
/** A loan's signals in words, with the HELOC's end of draw spelled out. */
const signalText = (l: WatchedLoan) =>
  l.signals
    .map((s) => (l.draw && s.startsWith('HELOC draw') ? (l.draw.balloon ? `HELOC draw ends ${monthOf(l.draw.ends)}, ${dollars(l.draw.paymentAfter)} then due` : `HELOC draw ends ${monthOf(l.draw.ends)}, payment ${dollars(l.draw.paymentNow)} to ${dollars(l.draw.paymentAfter)} a month`) : s))
    .join(', ');

export function collectionsModule(col: CollectionsService): ModuleSpec {
  const noAccess = 'Collections early warning isn’t part of your DI access.';
  const need = (ctx: ModuleContext) => guard(ctx, 'collections', noAccess);
  const spec: ModuleSpec = {
    id: 'collections',
    prefix: 'col',
    agent: 'Collections Early Warning',
    request: new RegExp(`\\bearly[- ]warning\\b|\\bwatch ?list\\b|\\boutreach tasks?\\b|\\bcredit scores?\\b[^.?!]*\\b(?:drop|dropped|fell|fallen|slid|declin)|\\bscore migration\\b|${DRAW_REQUEST.source}`, 'i'),
    noAccess,
    sources: [{ kind: 'table', label: 'Loans and predictive scores', ref: 'table:cdm_loan' }],
    today: async (ctx) => {
      const w = await col.watchlist(ctx);
      const open = w.items.filter((l) => !l.queued).length;
      return open ? { id: 'collections', title: `${open} ${open === 1 ? 'loan' : 'loans'} on the early-warning list`, why: `Current, but showing stress: ${w.signals[0]?.label ?? 'see the list'}.`, badge: 'Watch', ask: 'Show the early-warning list', weight: 55 } : null;
    },
    prompt: ({ tenant, user, title }) => `You are the Collections Early-Warning agent inside Kinective Data Intelligence (DI) for ${tenant}. ${user} (${title}) watches loans that are current but showing stress.

- "Show the early-warning list": col_watchlist. The list holds loans still current whose borrower shows stress (direct deposit stopped, falling balances, no recent login) and HELOCs whose ten-year draw period ends in the next 12 months.
- "Which HELOCs are reaching the end of their draw?": col_watchlist with focus heloc_draw.
- "Queue outreach tasks": col_outreach_prepare.
- "Whose credit scores have dropped?", "score migration": col_score_drops, borrowers whose latest quarterly pull fell 40 points or more in a year.
- You never contact a borrower, change loan terms or take adverse action. You only queue tasks for the collections team.`,
    plan: (text) => {
      const t = clean(text);
      if (/\b(call|email|text|contact|waive|defer|modify)\b.*\b(borrowers?|members?|loans?)\b/i.test(t) && !/\btasks?\b/i.test(t)) return { say: 'I don’t contact borrowers or change loans. I can queue outreach tasks for the collections team.' };
      if (/\b(queue|create|prepare)\b.*\btasks?\b/i.test(t)) return { tool: 'col_outreach_prepare', args: {} };
      if (/\bscores?\b[^.?!]*\b(?:drop|dropped|fell|fallen|slid|declin|migrat)|\bscore migration\b/i.test(t)) return { tool: 'col_score_drops', args: {} };
      return { tool: 'col_watchlist', args: DRAW_REQUEST.test(t) ? { focus: 'heloc_draw' } : {} };
    },
    tools: [
      {
        name: 'col_score_drops',
        description: 'Borrowers with an open loan whose credit score has slid: the latest quarterly soft pull against a year before (or the application score, if later), 40 points or more, largest drop first, with what they owe.',
        input: z.object({ min_drop: z.number().int().min(10).max(200).default(40) }).strict(),
        run: async (a: { min_drop?: number }, ctx) => {
          need(ctx);
          const x = await col.scoreDrops(ctx, a.min_drop ?? 40);
          if (!x.loaded) return { text: 'Credit score history isn’t loaded for this institution yet, so I can’t see score movement.' };
          if (!x.items.length) return { text: `No borrower’s score fell ${a.min_drop ?? 40} points or more in the last year.` };
          const owed = x.items.reduce((s, i) => s + i.loans, 0);
          return {
            text: `**${(x.total ?? x.items.length).toLocaleString('en-US')} borrowers** saw their credit score fall ${a.min_drop ?? 40} points or more in a year${x.items.length < (x.total ?? 0) ? ` (the ${x.items.length} largest drops are below)` : ''}, owing **${money(owed)}** between them. The steepest: ${x.items[0]!.name}, ${x.items[0]!.from} to ${x.items[0]!.to}. A falling score is an early sign; it isn’t a reason for adverse action on its own.`,
            blocks: [aboutPeople(moduleTable(spec, 'Credit score drops', ctx.runId, 'collections.score_drops', [{ field: 'name', headerName: 'Borrower', type: 'text' }, { field: 'drop', headerName: 'Drop', type: 'count' }, { field: 'from', headerName: 'Score then', type: 'count' }, { field: 'to', headerName: 'Score now', type: 'count' }, { field: 'loans', headerName: 'Owes', type: 'currency' }, { field: 'branch', headerName: 'Branch', type: 'text' }, { field: 'fromDate', headerName: 'Earlier score', type: 'date' }, { field: 'toDate', headerName: 'Latest score', type: 'date' }], x.items.map((i) => ({ name: i.name, branch: i.branch, from: i.from, fromDate: i.fromDate, to: i.to, toDate: i.toDate, drop: i.drop, loans: i.loans }))), x.items.map((i) => i.partyId))],
            suggestions: ['Show the early-warning list', 'Queue outreach tasks'],
          };
        },
      },
      {
        name: 'col_watchlist',
        description: 'Loans that are current but whose borrower shows stress, and HELOCs whose draw period ends within 12 months, with the signals. focus heloc_draw lists only those HELOCs.',
        input: z.object({ focus: z.enum(['heloc_draw']).optional() }).strict(),
        run: async (args: { focus?: 'heloc_draw' }, ctx) => {
          need(ctx);
          const w = await col.watchlist(ctx);
          const draws = w.items.filter((l) => l.draw);
          const items = args.focus === 'heloc_draw' ? draws : w.items;
          if (!items.length) return { text: args.focus === 'heloc_draw' ? 'No current HELOC reaches the end of its draw period in the next 12 months.' : 'Nothing is on the early-warning list.' };
          // What the end of draw does to payments: interest only today, principal and interest after, or the whole line due.
          const repaying = draws.filter((l) => !l.draw!.balloon);
          const due = draws.filter((l) => l.draw!.balloon);
          const sum = (ls: WatchedLoan[], f: (l: WatchedLoan) => number) => ls.reduce((n, l) => n + f(l), 0);
          const drawLine = draws.length
            ? `**${draws.length} ${draws.length === 1 ? 'HELOC reaches' : 'HELOCs reach'}** the end of the ten-year draw period in the next 12 months.${repaying.length ? ` For ${repaying.length === draws.length ? 'them' : `the ${repaying.length} that then repay`}, the payment goes from interest only, ${dollars(sum(repaying, (l) => l.draw!.paymentNow))} a month in all, to principal and interest, ${dollars(sum(repaying, (l) => l.draw!.paymentAfter))}.` : ''}${due.length ? ` ${due.length} ${due.length === 1 ? 'is a ten-year line' : 'are ten-year lines'} with ${dollars(sum(due, (l) => l.balance))} due in full when the draw ends.` : ''}`
            : '';
          const text =
            args.focus === 'heloc_draw'
              ? drawLine
              : `**${w.count} ${w.count === 1 ? 'loan' : 'loans'}**, ${money(w.dollars)}, are current but showing stress. The main signals are ${w.signals.slice(0, 3).map((s) => `${s.label} (${s.count})`).join(', ')}.${drawLine ? ` ${drawLine}` : ''}`;
          return { text, blocks: [aboutPeople(moduleTable(spec, args.focus === 'heloc_draw' ? 'HELOCs reaching the end of their draw' : 'Early-warning list', ctx.runId, 'collections.watchlist.get', [{ field: 'member', headerName: 'Member', type: 'text' }, { field: 'loan', headerName: 'Loan', type: 'text' }, { field: 'balance', headerName: 'Balance', type: 'currency' }, { field: 'signals', headerName: 'Signals', type: 'text' }, { field: 'action', headerName: 'Suggested', type: 'text' }], items.slice(0, 25).map((l) => ({ member: `${l.name} (…${l.last4})`, loan: l.category, balance: l.balance, signals: signalText(l), action: l.queued ? 'Outreach queued' : l.draw ? 'Call before the draw ends' : 'Outreach call' }))), items.slice(0, 25).map((l) => l.partyId))], suggestions: items.some((l) => !l.queued) ? ['Queue outreach tasks for the early-warning list'] : [] };
        },
      },
      {
        name: 'col_outreach_prepare',
        description: `Prepare outreach tasks for the collections team, for up to ${TASK_CAP} loans at the top of the list. Nobody is contacted by DI. Returns approval_required.`,
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          need(ctx);
          const open = (await col.watchlist(ctx)).items.filter((l) => !l.queued).slice(0, TASK_CAP);
          if (!open.length) throw new CoreError('NOT_FOUND', 'Every loan on the list already has outreach queued.');
          return { change: { summary: `Queue ${open.length} outreach ${open.length === 1 ? 'task' : 'tasks'} for the collections team`, changes: open.slice(0, 8).map((l) => ({ label: `${l.name}, ${l.category}`, before: dollars(l.balance), after: signalText(l) })), text: `I’ve prepared outreach tasks for the top ${open.length}. DI contacts nobody, and no loan changes.`, done: `Queued ${open.length} outreach ${open.length === 1 ? 'task' : 'tasks'} for the collections team.`, risk: 'medium', apply: { loanIds: open.map((l) => l.loanId) } } };
        },
        apply: async (p: { loanIds: number[] }, meta, ctx) => col.queue(p.loanIds, { approvalId: meta.approvalId, actor: ctx.user.name }),
      },
    ],
  };
  return spec;
}

// ---- campaigns --------------------------------------------------------------------------------

/** How often campaigns reach people (ESP phase 7): touches, contact frequency, and non-members who joined. */
export const TOUCH_REQUEST =
  /\b(?:marketing|campaign) (?:touch(?:es|points)?|frequency)\b|\bhow (?:often|many times) (?:do |did |have )?(?:we|campaigns?) (?:reach(?:ed)?|touch(?:ed)?|contact(?:ed)?|mail(?:ed)?|email(?:ed)?)\b|\bcontact (?:frequency|fatigue)\b|\bover-?(?:contact|market|mail|email)(?:ed|ing)\b|\bmarketing fatigue\b|\bwho (?:did|does) (?:the |our )?campaigns? reach\b|\bpostcards? to non-?members\b|\b(?:non-?members|prospects) (?:who|that) joined\b/i;

/** touches: each campaign's sends (ESP phase 7), where loaded. */
/** "Refer the clickers who haven't applied" (R1). */
export const CLICKERS = /\b(?:refer|follow up (?:with|on)|call)\b[^.?!]*\b(?:clickers?|who clicked)\b|\bclicked but (?:didn['’]t|haven['’]t|have not|did not) appl/i;

/** "Where did Spring Auto Rate beat its control group?" (P3). */
export const LIFT_BY_SEGMENT = /\bwhere did (.+?) (?:work|beat (?:its|the) control(?: group)?)\b/i;

/** The referral a campaign leads to, from its category and name: an auto campaign to an auto loan, and so on. */
export const referralTypeFor = (words: string) => {
  const t = words.toLowerCase();
  return /heloc|home equity/.test(t) ? 'heloc' : /mortgage|home loan/.test(t) ? 'mortgage' : /\bauto|vehicle|car\b/.test(t) ? 'auto_loan' : /credit card|\bcard\b/.test(t) ? 'credit_card' : /certificate|\bcd\b/.test(t) ? 'certificate' : /checking/.test(t) ? 'checking' : /savings/.test(t) ? 'savings' : 'personal_loan';
};

export function campaignModule(cmp: CampaignService, api: ApiService | null = null, touches: EngagementService | null = null, referrals: ReferralService | null = null): ModuleSpec {
  const noAccess = 'Campaigns aren’t part of your DI access.';
  const need = (ctx: ModuleContext) => guard(ctx, 'campaigns', noAccess);
  const spec: ModuleSpec = {
    id: 'campaigns',
    prefix: 'cmp',
    agent: 'Campaigns',
    request: new RegExp(`${TOUCH_REQUEST.source}|${/\bcampaigns?\b|\baudiences?\b|\bprofit by product hierarch|\bprofit\b[^.?!]*\b(?:by|across) (?:marketing )?channels?\b|\bmarketing (roi|return|spend|sources?)\b|\bsales by (?:marketing )?source\b|\b(?:roi|return on spend) (?:history|by quarter|over time)\b|\bcampaign lift\b|\b(?:send|push)\b[^.?!]*\bto (?:the )?(?:relay|marketing platform)\b|\bopen and click\b|\bclick rates?\b|\bhow did the email\b/.source}|${CLICKERS.source}|${LIFT_BY_SEGMENT.source}`, 'i'),
    noAccess,
    sources: [{ kind: 'table', label: 'Campaign Success', ref: 'table:cmp_campaign' }],
    prompt: ({ tenant, user, title }) => `You are the Campaign agent inside Kinective Data Intelligence (DI) for ${tenant}. ${user} (${title}) reviews campaigns and builds audiences.

- "Which campaigns produced the most loan dollars?": cmp_results.
- "Which campaigns paid for themselves?", "what was the lift?", "campaign ROI": cmp_roi. Lift is against each campaign's held-back control group.
- "Build an audience of members with no auto loan": cmp_audience_prepare. Suppression is applied by the platform and its counts are shown.
- "Send the audience of members with no auto loan to Relay", "push it to the marketing platform": cmp_audience_send. It is high risk: contact details leave DI.
- "Pull back the campaign results": cmp_platform_pull. "How did the email do?", "open and click rates": cmp_platform_results.
- "How has campaign ROI changed?", "ROI by quarter": cmp_roi_history. "What did campaigns bring in by product and channel?": cmp_product_channel. "Profit by product hierarchy and channel", "campaign profit for Loans › Auto by channel", "drill into HELOC": cmp_profit_hierarchy. "Sales by marketing source", "what came from campaigns this month?": cmp_sources. "Campaign timeline", "when did responses come in?": cmp_timeline. "Which accounts came from the summer auto campaign?": cmp_accounts. "Campaign results by age", "by branch", "by month", for one campaign or a period: cmp_breakdown.
- "How often do we reach members?", "contact frequency", "who did the campaigns reach?", "did postcards to non-members bring anyone in?": cmp_touches.
- Exporting an audience as a file isn't available; sending goes through the connected marketing platform.`,
    plan: (text) => {
      const t = clean(text);
      // "without a loan" is no loan of any kind; "aged 18–24" narrows it to an age band (D6).
      const no = /\bwithout (?:a|any) loans?\b|\bno loans?\b/i.test(t) ? ['', 'any loan'] : /\bno ([\w ]+?) loan\b|\bwithout an? ([\w ]+?) loan\b/i.exec(t);
      const aged = /\baged (\d{2}\s*[–-]\s*\d{2}|\d{2}\+)/i.exec(t)?.[1]?.replace(/\s/g, '').replace('-', '–');
      if (/\b(?:send|push|upload|sync)\b/i.test(t) && /\b(?:audience|list|relay|marketing platform)\b/i.test(t)) return no ? { tool: 'cmp_audience_send', args: { without_category: (no[1] ?? no[2])!, ...(aged ? { age_band: aged } : {}) } } : { say: 'Which audience should I send? For example, “Send members with no auto loan to Relay.”' };
      if (TOUCH_REQUEST.test(t)) return { tool: 'cmp_touches', args: {} };
      if (/\bexport\b/i.test(t)) return { say: 'DI can’t export an audience as a file: member contact details would leave DI with no record of where they went. It can send an audience to the connected marketing platform, with an approval that shows who and which fields.' };
      if (CLICKERS.test(t)) return { tool: 'cmp_refer_clickers', args: {} };
      const lift = LIFT_BY_SEGMENT.exec(t);
      if (lift) return { tool: 'cmp_lift_segments', args: { campaign: lift[1]!.trim() } };
      if (/\bpull\b[^.?!]*\bresults?\b|\bpull (?:them |it )?back\b|\brefresh\b[^.?!]*\bresults?\b/i.test(t)) return { tool: 'cmp_platform_pull', args: {} };
      if (/\bopen(?:ed|s| rate)?\b|\bclick|\bdeliver|\bunsubscrib|\bplatform results\b|\bon relay\b|\bhow did\b[^.?!]*\b(?:email|send)\b/i.test(t)) return { tool: 'cmp_platform_results', args: {} };
      if (/\baudience\b/i.test(t)) return no ? { tool: 'cmp_audience_prepare', args: { without_category: (no[1] ?? no[2])!, ...(aged ? { age_band: aged } : {}) } } : { say: 'Which loan should the audience not already have?' };
      if (/\btimeline\b|\bwhen did (?:the )?responses\b|\bweek by week\b/i.test(t)) return { tool: 'cmp_timeline', args: {} };
      const campaignName = /\b(?:show|for|of)\s+(?:the\s+)?([A-Z][\w’'& -]+?)\s+(?:campaign\s+)?(?:results|accounts)\b/.exec(t)?.[1];
      const by = /\bby (?:age|age band|generation)\b/i.test(t) ? 'age' : /\bby branch\b/i.test(t) ? 'branch' : /\bby segment\b/i.test(t) ? 'segment' : /\bby month\b|\bmonthly\b/i.test(t) ? 'month' : null;
      if (by && /\bcampaigns?\b|\bresults\b/i.test(t)) return { tool: 'cmp_breakdown', args: { by, ...(campaignName ? { campaign: campaignName } : {}) } };
      if (/\baccounts?\b[^.?!]*\b(?:credited|attributed|from|opened)\b|\bwho (?:responded|opened)\b|\battribut/i.test(t)) return { tool: 'cmp_accounts', args: campaignName ? { campaign: campaignName } : {} };
      if (/\b(?:sales|accounts?|openings?) by (?:marketing )?source\b|\bmarketing sources?\b|\bcame from (?:a )?campaigns?\b|\bdaily\b/i.test(t)) return { tool: 'cmp_sources', args: {} };
      if (/\bprofit/i.test(t) && /\bchannel|\bhierarch|\bproduct/i.test(t)) {
        const drill = /\b(?:for|into|under|in)\s+(?:the\s+)?((?:loans?|deposits?)(?:\s*(?:›|>|\/)\s*[\w &-]+?)*|[\w &-]+?)\s+(?:by channel|by product|across|down)\b/i.exec(t)?.[1]
          ?? /\bdrill into\s+(?:the\s+)?([\w &›>/-]+?)(?:[.?!]|$)/i.exec(t)?.[1];
        return { tool: 'cmp_profit_hierarchy', args: drill && !/^(?:the )?products?$|^campaigns?$/i.test(drill.trim()) ? { path: drill.trim() } : {} };
      }
      if (/\bby product\b[^.?!]*\bchannel\b|\bby channel\b[^.?!]*\bproduct\b|\bproduct and channel\b|\bbrought in\b/i.test(t)) return { tool: 'cmp_product_channel', args: {} };
      if (/\b(?:roi|return)\b[^.?!]*\b(?:history|by quarter|quarter by quarter|over time|trend|changed)\b|\bby quarter\b/i.test(t)) return { tool: 'cmp_roi_history', args: {} };
      if (/\blift\b|\broi\b|\breturn\b|\bincremental\b|\bpa(id|y) (for|off)\b|\bworth it\b|\bprofitab|\bcost per\b|\bspend\b|\bcontrol group\b/i.test(t)) return { tool: 'cmp_roi', args: {} };
      return { tool: 'cmp_results', args: {} };
    },
    tools: [
      {
        name: 'cmp_touches',
        description: 'How campaigns reached people over the last 12 months: each campaign’s sends to members and to addresses of people who weren’t members, how many of those joined within 90 days, the members it was credited with, how many campaigns reached each member, and the members reached most often.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx: ModuleContext) => {
          need(ctx);
          if (!touches) return { text: 'Campaign sends aren’t loaded for this institution yet.' };
          const x = await touches.touches(365);
          if (!x) return { text: 'Campaign sends aren’t loaded for this institution yet.' };
          const sends = x.campaigns.reduce((s, c) => s + c.sends, 0);
          const non = x.campaigns.reduce((s, c) => s + c.nonMembers, 0);
          const joined = x.campaigns.reduce((s, c) => s + c.joined, 0);
          const top = x.most[0];
          return {
            text: [
              `Over the last 12 months, ${x.campaigns.length} campaigns made ${sends.toLocaleString('en-US')} sends and reached **${x.reached.toLocaleString('en-US')} people already with us**.`,
              x.heavy ? `**${x.heavy.toLocaleString('en-US')}** of them heard from five or more campaigns${top ? `; ${top.name} at ${top.branch} from ${top.campaigns}` : ''}. Worth a frequency cap before the next one.` : '',
              non ? `Campaigns also reached ${non.toLocaleString('en-US')} people who weren’t with us, by postcard or prospect email; ${joined.toLocaleString('en-US')} of them joined within 90 days.` : '',
            ].filter(Boolean).join(' '),
            blocks: [
              moduleTable(spec, 'Campaign sends, last 12 months', ctx.runId, 'campaigns.touches', [{ field: 'name', headerName: 'Campaign', type: 'text' }, { field: 'channel', headerName: 'Channel', type: 'text' }, { field: 'launched', headerName: 'Launched', type: 'text' }, { field: 'sends', headerName: 'Sends', type: 'count' }, { field: 'members', headerName: 'People with us', type: 'count' }, { field: 'nonMembers', headerName: 'Other addresses', type: 'count' }, { field: 'joined', headerName: 'Of those, joined', type: 'count' }, { field: 'credited', headerName: 'Credited with an opening', type: 'count' }], x.campaigns),
              moduleTable(spec, 'How many campaigns reached each person', ctx.runId, 'campaigns.frequency', [{ field: 'campaigns', headerName: 'Campaigns', type: 'count' }, { field: 'people', headerName: 'People', type: 'count' }], x.frequency),
              moduleTable(spec, 'Reached most often', ctx.runId, 'campaigns.most', [{ field: 'name', headerName: 'Name', type: 'text' }, { field: 'branch', headerName: 'Branch', type: 'text' }, { field: 'campaigns', headerName: 'Campaigns', type: 'count' }, { field: 'sends', headerName: 'Sends', type: 'count' }], x.most),
            ],
            sources: [{ kind: 'table', label: 'Campaign sends', ref: 'table:cmp_touch' }],
          };
        },
      },
      {
        name: 'cmp_roi_history',
        description: 'Return on spend by quarter launched and channel: campaigns, spend, value caused and return, oldest quarter first.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          need(ctx);
          const h = await cmp.history();
          const pct = (n: number | null) => (n === null ? '—' : `${Math.round(n)}%`);
          const best = [...h.byChannel].filter((c) => c.roiPct !== null).sort((a, b) => b.roiPct! - a.roiPct!)[0];
          const last = h.quarters.at(-1)!;
          return {
            text: `Over ${h.quarters.length} quarters, from ${h.quarters[0]!.quarter} to ${last.quarter}: **${best?.channel}** returned the most on its spend, ${pct(best?.roiPct ?? null)}. ${last.quarter} returned ${pct(last.total.roiPct)} on ${dollars(last.total.cost)} of spend.`,
            blocks: [
              moduleTable(spec, 'Return on spend by quarter and channel', ctx.runId, 'campaign.roi.history', [{ field: 'quarter', headerName: 'Quarter launched', type: 'text' }, ...h.channels.map((ch, i) => ({ field: `c${i}`, headerName: ch, type: 'text' as const })), { field: 'cost', headerName: 'Spend', type: 'currency' }, { field: 'value', headerName: 'Value caused', type: 'currency' }, { field: 'roi', headerName: 'Return', type: 'text' }], h.quarters.map((q) => ({ quarter: q.quarter, ...Object.fromEntries(h.channels.map((ch, i) => [`c${i}`, q.byChannel[ch]!.campaigns ? pct(q.byChannel[ch]!.roiPct) : ''])), cost: q.total.cost, value: q.total.value, roi: pct(q.total.roiPct) }))),
              moduleTable(spec, 'By channel, all quarters', ctx.runId, 'campaign.roi.history', [{ field: 'channel', headerName: 'Channel', type: 'text' }, { field: 'campaigns', headerName: 'Campaigns', type: 'count' }, { field: 'cost', headerName: 'Spend', type: 'currency' }, { field: 'value', headerName: 'Value caused', type: 'currency' }, { field: 'roi', headerName: 'Return', type: 'text' }], h.byChannel.map((c) => ({ channel: c.channel, campaigns: c.campaigns, cost: c.cost, value: c.value, roi: pct(c.roiPct) }))),
            ],
          };
        },
      },
      {
        name: 'cmp_product_channel',
        description: 'What campaigns brought in, from the accounts credited to them: by product and channel, accounts, dollars and lifetime value.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          need(ctx);
          const rows = await cmp.productByChannel();
          const top = rows[0]!;
          return {
            text: `Campaigns are credited with **${rows.reduce((s, r) => s + r.accounts, 0).toLocaleString('en-US')} accounts** (opened within 60 days of a campaign for that product), worth about ${dollars(rows.reduce((s, r) => s + r.value, 0))} over their life. The most valuable mix is ${top.product} by ${top.channel.toLowerCase()}, ${dollars(top.value)}.`,
            blocks: [moduleTable(spec, 'Brought in by product and channel', ctx.runId, 'campaign.product_channel', [{ field: 'product', headerName: 'Product', type: 'text' }, { field: 'channel', headerName: 'Channel', type: 'text' }, { field: 'accounts', headerName: 'Accounts', type: 'count' }, { field: 'dollars', headerName: 'Dollars', type: 'currency' }, { field: 'value', headerName: 'Lifetime value', type: 'currency' }], rows)],
          };
        },
      },
      {
        name: 'cmp_profit_hierarchy',
        description: 'Profit from the accounts credited to campaigns, down the product hierarchy (loans or deposits, product group, product) and across channels, from each account’s monthly profit on file. path narrows to one part, such as "Loans › Auto" or "HELOC".',
        input: z.object({ path: z.string().max(80).optional() }).strict(),
        run: async (a: { path?: string }, ctx) => {
          need(ctx);
          const h = await cmp.profitByHierarchy(a.path);
          const top = h.at ?? null;
          const tops = h.rows.filter((r) => r.level === (top ? Math.min(3, top.level + 1) : 1) && r.path !== top?.path);
          const total = top ? top.profit : h.rows.filter((r) => r.level === 1).reduce((s, r) => s + r.profit, 0);
          const accounts = top ? top.accounts : h.rows.filter((r) => r.level === 1).reduce((s, r) => s + r.accounts, 0);
          const totals = top ? top.byChannel : Object.fromEntries(h.channels.map((ch) => [ch, h.rows.filter((r) => r.level === 1).reduce((s, r) => s + (r.byChannel[ch] ?? 0), 0)]));
          const bestCh = Object.entries(totals).sort((x, y) => y[1] - x[1])[0];
          const losing = h.rows.filter((r) => r.level === 3 && r.profit < 0);
          const period = h.from && h.to ? ` from ${h.from} to ${h.to}` : '';
          const best = tops[0];
          const next = best && best.level < 3 ? `Campaign profit for ${best.path} by channel` : null;
          const indent = (r: (typeof h.rows)[number]) => `${' '.repeat(r.level - 1 - (top ? top.level - 1 : 0))}${r.name}`;
          return {
            text: [
              `${top ? `**${top.path}**: the` : 'The'} ${accounts.toLocaleString('en-US')} accounts credited to campaigns earned **${dollars(total)}** in profit${period}.`,
              bestCh ? `By channel, **${bestCh[0]}** brought in the most profit, ${dollars(bestCh[1])}.` : '',
              best && top?.level !== 3 ? `${best.name} leads${top ? ` within ${top.name}` : ''} with ${dollars(best.profit)}.` : '',
              losing.length ? `${losing.map((r) => r.name).join(', ')} ${losing.length === 1 ? 'loses' : 'lose'} money so far: the rate paid and servicing outweigh the funding credit.` : '',
              'Profit is each account’s own: interest, less funds transfer pricing, expected loss and servicing, plus fees.',
            ].filter(Boolean).join(' '),
            blocks: [
              moduleTable(
                spec,
                `Profit by product hierarchy and channel${top ? `: ${top.path}` : ''}`,
                ctx.runId,
                'campaign.profit_hierarchy',
                [{ field: 'name', headerName: 'Product', type: 'text' }, ...h.channels.map((ch, i) => ({ field: `c${i}`, headerName: ch, type: 'currency' as const })), { field: 'profit', headerName: 'Profit', type: 'currency' }, { field: 'accounts', headerName: 'Accounts', type: 'count' }, { field: 'per', headerName: 'Per account', type: 'currency' }],
                h.rows.map((r) => ({ name: indent(r), path: r.path, ...Object.fromEntries(h.channels.map((ch, i) => [`c${i}`, r.byChannel[ch] ?? 0])), profit: r.profit, accounts: r.accounts, per: r.accounts ? Math.round(r.profit / r.accounts) : 0 })),
              ),
            ],
            sources: [
              { kind: 'table', label: 'Accounts credited to campaigns', ref: 'table:cmp_attribution' },
              { kind: 'table', label: 'Monthly profit per loan and share', ref: 'table:hist_loan_profit_month' },
            ],
            ...(next ? { suggestions: [next] } : {}),
          };
        },
      },
      {
        name: 'cmp_sources',
        description: 'Accounts opened each day for the last 30 days by marketing source: each campaign channel, or no campaign.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          need(ctx);
          const s = await cmp.sources(30);
          const total = s.days.reduce((n, d) => n + d.total, 0);
          const none = s.days.reduce((n, d) => n + d.none, 0);
          const byCh = s.channels.map((ch) => ({ ch, n: s.days.reduce((n, d) => n + (d.byChannel[ch] ?? 0), 0) })).sort((a, b) => b.n - a.n);
          return {
            text: `From ${s.from} to ${s.to}, **${total.toLocaleString('en-US')} accounts** were opened: ${(total - none).toLocaleString('en-US')} credited to campaigns (${byCh.filter((c) => c.n).map((c) => `${c.ch.toLowerCase()} ${c.n}`).join(', ') || 'none'}) and ${none.toLocaleString('en-US')} with no campaign.`,
            blocks: [moduleTable(spec, 'Sales by marketing source, each day', ctx.runId, 'campaign.sources', [{ field: 'day', headerName: 'Day', type: 'text' }, ...s.channels.map((ch, i) => ({ field: `c${i}`, headerName: ch, type: 'count' as const })), { field: 'none', headerName: 'No campaign', type: 'count' }, { field: 'total', headerName: 'Total', type: 'count' }], s.days.map((d) => ({ day: d.day, ...Object.fromEntries(s.channels.map((ch, i) => [`c${i}`, d.byChannel[ch] ?? 0])), none: d.none, total: d.total })))],
          };
        },
      },
      {
        name: 'cmp_timeline',
        description: 'Each campaign’s window, from launch to 60 days after, and the accounts credited to it week by week.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          need(ctx);
          const t = await cmp.timeline();
          const recent = t.slice(-8);
          return {
            text: `The last ${recent.length} campaigns’ windows and when responses came in. Most responses land in the first two to three weeks; ${recent.at(-1)!.name} peaked in week ${recent.at(-1)!.peakWeek}.`,
            blocks: [moduleTable(spec, 'Campaign timeline', ctx.runId, 'campaign.timeline', [{ field: 'name', headerName: 'Campaign', type: 'text' }, { field: 'channel', headerName: 'Channel', type: 'text' }, { field: 'launched', headerName: 'Launched', type: 'text' }, { field: 'ends', headerName: 'Window ends', type: 'text' }, ...Array.from({ length: 9 }, (_, w) => ({ field: `w${w}`, headerName: `Week ${w + 1}`, type: 'count' as const })), { field: 'accounts', headerName: 'Accounts', type: 'count' }], recent.map((c) => ({ name: c.name, channel: c.channel, launched: c.launched, ends: c.ends, ...Object.fromEntries(c.weeks.map((n, w) => [`w${w}`, n])), accounts: c.accounts })))],
          };
        },
      },
      {
        name: 'cmp_accounts',
        description: 'The accounts credited to one campaign (the latest if none is named): who opened what, where, when and for how much.',
        input: z.object({ campaign: z.string().max(80).optional() }).strict(),
        run: async (a: { campaign?: string }, ctx) => {
          need(ctx);
          const c = await cmp.campaignNamed(a.campaign);
          const list = await cmp.accounts(c.campaign_id, ctx);
          if (!list.length) return { text: `No accounts are credited to **${c.name}** among those you can see.` };
          const dollars = list.reduce((s, x) => s + x.amount, 0);
          return {
            text: `**${list.length} accounts** are credited to **${c.name}** (${c.channel.toLowerCase()}, ${c.product}), **${money(dollars)}** in all.`,
            blocks: [aboutPeople(moduleTable(spec, `${c.name}: accounts credited`, ctx.runId, 'campaign.accounts', [{ field: 'name', headerName: 'Member', type: 'text' }, { field: 'branch', headerName: 'Branch', type: 'text' }, { field: 'product', headerName: 'Product', type: 'text' }, { field: 'account', headerName: 'Account', type: 'text' }, { field: 'opened', headerName: 'Opened', type: 'date' }, { field: 'amount', headerName: 'Amount', type: 'currency' }], list.slice(0, 500).map(({ partyId: _, ...x }) => x)), list.slice(0, 500).map((x) => x.partyId))],
            suggestions: [`Show ${c.name} results by age`, `Show ${c.name} results by branch`],
          };
        },
      },
      {
        name: 'cmp_breakdown',
        description: 'What campaigns brought in by age band, branch, segment or month opened: accounts, people, dollars and share. Filter to one campaign, or to a period (from, to).',
        input: z.object({ by: z.enum(['age', 'branch', 'segment', 'month']), campaign: z.string().max(80).optional(), from: z.string().regex(/^20\d\d-\d\d-\d\d$/).optional(), to: z.string().regex(/^20\d\d-\d\d-\d\d$/).optional() }).strict(),
        run: async (a: { by: 'age' | 'branch' | 'segment' | 'month'; campaign?: string; from?: string; to?: string }, ctx) => {
          need(ctx);
          const c = a.campaign ? await cmp.campaignNamed(a.campaign) : null;
          const list = await cmp.breakdown(a.by, { campaignId: c?.campaign_id, from: a.from, to: a.to }, ctx);
          if (!list.length) return { text: 'No campaign accounts match that.' };
          const top = [...list].sort((x, y) => y.dollars - x.dollars)[0]!;
          const label = { age: 'Age band', branch: 'Branch', segment: 'Segment', month: 'Month opened' }[a.by];
          const scope = `${c ? c.name : 'All campaigns'}${a.from || a.to ? `, ${a.from ?? 'start'} to ${a.to ?? 'now'}` : ''}`;
          return {
            text: `${scope}: **${top.group}** brought in the most, **${money(top.dollars)}** (${top.sharePct}%) from ${top.accounts} accounts.`,
            blocks: [moduleTable(spec, `${scope}, by ${label.toLowerCase()}`, ctx.runId, 'campaign.breakdown', [{ field: 'group', headerName: label, type: 'text' }, { field: 'accounts', headerName: 'Accounts', type: 'count' }, { field: 'people', headerName: 'People', type: 'count' }, { field: 'dollars', headerName: 'Dollars', type: 'currency' }, { field: 'share', headerName: 'Share', type: 'text' }], list.map((r) => ({ ...r, share: `${r.sharePct}%` })))],
          };
        },
      },
      {
        name: 'cmp_lift_segments',
        description: 'Where one campaign worked: by age band, how those it reached responded against its held-back control group in the same band, and the lift. Bands that beat their control can become the next audience.',
        input: z.object({ campaign: z.string().min(2).max(80) }).strict(),
        run: async (a: { campaign: string }, ctx) => {
          need(ctx);
          const r = await cmp.liftByAge(a.campaign);
          if (!r) return { text: 'This campaign kept only the size of its control group, not who was in it, so DI can’t compare age bands. Its overall lift is in “Which campaigns paid for themselves?”.' };
          const measured = r.items.filter((x) => x.liftPts !== null);
          const won = measured.filter((x) => x.liftPts! > 0).sort((x, y) => y.liftPts! - x.liftPts!);
          const [best] = won;
          const loanWord = /loan|heloc|card/i.test(r.product) ? r.product.toLowerCase().replace(/ loans?$/, '') : null;
          const pct = (n: number) => `${n.toFixed(1)}%`;
          return {
            text: best
              ? `**${r.campaign}** beat its control group among members aged **${best.band}**: ${pct(best.ratePct)} responded against ${pct(best.controlPct)} held back, a lift of ${best.liftPts!.toFixed(1)} points.${won.length > 1 ? ` It also worked for ${won.slice(1).map((x) => `${x.band} (+${x.liftPts!.toFixed(1)})`).join(', ')}.` : ''}${measured.length > won.length ? ` It did no better than the control for ${measured.filter((x) => x.liftPts! <= 0).map((x) => x.band).join(', ')}.` : ''} Next time, aim it at the bands that beat their control.`
              : `**${r.campaign}** did no better than its control group in any age band with enough held back to tell.`,
            blocks: [withRowActions(moduleTable(spec, `${r.campaign}: response against control, by age`, ctx.runId, 'campaign.lift.age', [{ field: 'band', headerName: 'Age', type: 'text' }, { field: 'reached', headerName: 'Reached', type: 'count' }, { field: 'rate', headerName: 'Responded', type: 'text' }, { field: 'control', headerName: 'Held back', type: 'count' }, { field: 'controlRate', headerName: 'Control responded', type: 'text' }, { field: 'lift', headerName: 'Lift (pts)', type: 'text' }], r.items.map((x) => ({ band: x.band, reached: x.reached, rate: pct(x.ratePct), control: x.control, controlRate: pct(x.controlPct), lift: x.liftPts === null ? 'Too few held back' : x.liftPts.toFixed(1) }))), r.items.map((x) => (x.liftPts !== null && x.liftPts > 0 && loanWord ? { actions: [{ label: 'Build the next audience', link: askLink(`Build an audience of members aged ${x.band} with no ${loanWord} loan`) }] } : undefined)))],
          };
        },
      },
      {
        name: 'cmp_roi',
        description: 'Each campaign’s lift over its held-back control group, the incremental responses and dollars it caused, its cost, and the return on that cost from the lifetime contribution of what it caused.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          need(ctx);
          const r = (await cmp.results()).filter((c) => c.roiPct !== null).sort((a, b) => (b.roiPct ?? 0) - (a.roiPct ?? 0));
          if (!r.length) return { text: 'No campaign has a control group, so DI can’t measure lift yet.' };
          const best = r[0]!;
          const losers = r.filter((c) => (c.roiPct ?? 0) < 0);
          const spend = r.reduce((s, c) => s + c.cost, 0);
          const value = r.reduce((s, c) => s + (c.value ?? 0), 0);
          const pct = (n: number | null) => (n === null ? '—' : `${n >= 0 ? '' : '−'}${Math.abs(Math.round(n)).toLocaleString('en-US')}%`);
          return {
            text: `Across ${r.length} campaigns, **${money(spend)}** of spend caused about **${money(value)}** of lifetime contribution, measured against each campaign’s held-back control group. **${best.name}** returned the most, ${pct(best.roiPct)} on ${money(best.cost)}: a lift of ${best.liftPts!.toFixed(2)} points (${best.responseRatePct.toFixed(2)}% responded against ${best.controlRatePct!.toFixed(2)}% of the control), so about ${best.incremental} of its ${best.applications} responses wouldn’t have happened without it.${losers.length ? ` ${losers.length > 1 ? `${losers.slice(0, -1).map((c) => c.name).join(', ')} and ${losers.at(-1)!.name}` : losers[0]!.name} didn’t pay for ${losers.length === 1 ? 'itself' : 'themselves'}${losers.some((c) => /certificate/i.test(c.product)) ? '; certificates bought at a special rate cost more than their funding is worth' : ''}.` : ''} Value uses each product’s contribution per dollar from Profitability; the control group is 10% of each audience.`,
            blocks: [
              withRowActions(moduleTable(spec, 'Campaign lift and return', ctx.runId, 'campaign.roi', [{ field: 'name', headerName: 'Campaign', type: 'text' }, { field: 'channel', headerName: 'Channel', type: 'text' }, { field: 'rate', headerName: 'Responded', type: 'text' }, { field: 'control', headerName: 'Control', type: 'text' }, { field: 'lift', headerName: 'Lift (pts)', type: 'text' }, { field: 'incremental', headerName: 'Caused', type: 'count' }, { field: 'cost', headerName: 'Cost', type: 'currency' }, { field: 'value', headerName: 'Value caused', type: 'currency' }, { field: 'roi', headerName: 'Return', type: 'text' }], r.map((c) => ({ name: c.name, channel: c.channel, rate: `${c.responseRatePct.toFixed(2)}%`, control: `${c.controlRatePct!.toFixed(2)}%`, lift: c.liftPts!.toFixed(2), incremental: c.incremental ?? 0, cost: Math.round(c.cost), value: Math.round(c.value ?? 0), roi: pct(c.roiPct) }))), r.map((c) => ((c.roiPct ?? 0) < 0 ? { actions: [{ label: 'Where it worked', link: askLink(`Where did ${c.name} beat its control group?`) }, ...(/loan|heloc|card/i.test(c.product) ? [{ label: 'Build the next audience', link: askLink(`Build an audience of members with no ${c.product.toLowerCase().replace(/ loans?$/, '')} loan`) }] : [])] } : undefined))),
            ],
            suggestions: ['Which campaigns produced the most loan dollars?', 'Build an audience of members with no auto loan'],
          };
        },
      },
      {
        name: 'cmp_results',
        description: 'Campaigns by loan dollars, with channel, applications and sends.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          need(ctx);
          const r = await cmp.results();
          const [top] = r;
          return { text: top ? `**${top.name}** produced the most loan dollars: **${money(top.dollars)}** from ${top.applications} applications by ${top.channel.toLowerCase()}. Attribution uses each campaign’s response window.` : 'No campaigns have run.', blocks: [moduleTable(spec, 'Campaign results', ctx.runId, 'campaign.results', [{ field: 'name', headerName: 'Campaign', type: 'text' }, { field: 'channel', headerName: 'Channel', type: 'text' }, { field: 'product', headerName: 'Product', type: 'text' }, { field: 'sent', headerName: 'Sent', type: 'count' }, { field: 'applications', headerName: 'Applications', type: 'count' }, { field: 'dollars', headerName: 'Loan dollars', type: 'currency' }], r.map((c) => ({ name: c.name, channel: c.channel, product: c.product, sent: c.sent, applications: c.applications, dollars: c.dollars })))] };
        },
      },
      {
        name: 'cmp_audience_prepare',
        description: 'Prepare an audience of members without a loan type, after the platform’s suppression rules. Returns approval_required to save it.',
        input: z.object({ without_category: z.string().min(2).max(40), age_band: z.string().max(10).optional().describe('Only members in this age band, such as 18–24 or 65+') }).strict(),
        run: async (a: { without_category: string; age_band?: string }, ctx) => {
          need(ctx);
          const x = await cmp.audience(a.without_category, ctx, a.age_band);
          const lacking = x.category === 'any loan' ? 'loan' : `${x.category} loan`;
          const name = `Members${a.age_band ? ` aged ${a.age_band}` : ''} without ${x.category === 'any loan' ? 'a loan' : lacking}`;
          return { change: { summary: `Save the audience “${name}”: ${x.size.toLocaleString('en-US')} members`, changes: [{ label: 'Matched', before: '—', after: x.found.toLocaleString('en-US') }, ...(x.deceased ? [{ label: 'Deceased removed', before: '—', after: x.deceased.toLocaleString('en-US') }] : []), { label: 'Marketing opt-outs removed', before: '—', after: x.optOut.toLocaleString('en-US') }, { label: 'Recent contact removed', before: '—', after: x.recent.toLocaleString('en-US') }, { label: 'Audience', before: '—', after: x.size.toLocaleString('en-US') }], text: `**${x.found.toLocaleString('en-US')} members**${a.age_band ? ` aged ${a.age_band}` : ''} have no ${lacking}. After removing ${x.deceased ? `${x.deceased.toLocaleString('en-US')} who have died, ` : ''}${x.optOut.toLocaleString('en-US')} who opted out and ${x.recent.toLocaleString('en-US')} contacted recently, **${x.size.toLocaleString('en-US')}** can be contacted.`, done: `Saved the audience **${name}**. Nothing has been sent or exported.`, risk: 'medium', apply: { name, category: x.category, size: x.size } } };
        },
        apply: async (p: Parameters<CampaignService['save']>[0], meta) => cmp.save(p, meta),
      },
      {
        name: 'cmp_audience_send',
        description: 'Prepare sending an audience of members without a loan type to the connected marketing platform and starting its email campaign. Members go as a reference, first name and email. Returns approval_required (high risk).',
        input: z.object({ without_category: z.string().min(2).max(40), age_band: z.string().max(10).optional().describe('Only members in this age band, such as 18–24 or 65+'), campaign_name: z.string().min(2).max(60).optional() }).strict(),
        run: async (a: { without_category: string; age_band?: string; campaign_name?: string }, ctx) => {
          need(ctx);
          const c = api ? await api.marketing() : null;
          if (!c) throw new CoreError('NOT_FOUND', 'No marketing platform is connected that can take a list. An Integrations administrator connects one under Vendor API on Integrations; then I can send audiences to it.');
          const x = await cmp.audienceMembers(a.without_category, ctx, a.age_band);
          if (!x.members.length) throw new CoreError('INVALID', `No member${a.age_band ? ` aged ${a.age_band}` : ''} without a ${x.category} loan can be emailed, after suppression.`);
          const audience = `Members${a.age_band ? ` aged ${a.age_band}` : ''} without ${x.category}`;
          const campaign = (a.campaign_name ?? `${x.category} offer, ${new Date().toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' })}`).trim();
          const count = (v: number) => v.toLocaleString('en-US');
          return {
            change: {
              summary: `Send ${count(x.members.length)} members to ${c.name} and start “${campaign}”`,
              changes: [
                { label: 'Audience', before: '—', after: `${audience}: ${count(x.found)} matched` },
                { label: 'Removed first', before: '—', after: `${count(x.suppressed)} opted out or contacted recently; ${count(x.noEmail)} with no email on file` },
                { label: 'Sent', before: '—', after: `${count(x.members.length)} members` },
                { label: 'Fields', before: '—', after: 'A reference DI can match back, first name, email. No member number, balance or account detail.' },
                { label: 'To', before: '—', after: `${c.name}, ${c.baseUrl}` },
                { label: 'Campaign', before: '—', after: `${campaign}, email, sent by the platform` },
              ],
              text: `I’ll send **${count(x.members.length)} members** to **${c.name}** and start the email campaign “${campaign}”. Their contact details leave DI, so this is high risk. They go as a reference only DI can match back, first name and email; nothing else. DI pulls the results back each night, and matches who clicked to members inside DI.`,
              done: `Sent the audience to ${c.name}.`,
              risk: 'high',
              records: x.members.length,
              external: x.members.length,
              apply: { connectionId: c.connectionId, category: x.category, ...(a.age_band ? { ageBand: a.age_band } : {}), audienceName: audience, campaignName: campaign, expected: x.members.length },
            },
          };
        },
        apply: async (p: { connectionId: number; category: string; ageBand?: string; audienceName: string; campaignName: string; expected: number }, meta, ctx) => {
          if (!api) throw new CoreError('INVALID', 'API connections aren’t set up in this environment.');
          const x = await cmp.audienceMembers(p.category, ctx, p.ageBand);
          // What's sent is exactly what was approved: if the audience changed, nothing goes.
          if (x.members.length !== p.expected) throw new CoreError('INVALID', `The audience changed since you approved it (${p.expected.toLocaleString('en-US')} then, ${x.members.length.toLocaleString('en-US')} now), so nothing was sent. Ask again to see the new count.`);
          const r = await api.pushAudience({ connectionId: p.connectionId, audienceName: p.audienceName, category: p.category, campaignName: p.campaignName, members: x.members }, { userId: ctx.user.id, name: ctx.user.name }, { approvalId: meta.approvalId, runId: ctx.runId });
          return { text: `Sent **${r.accepted.toLocaleString('en-US')} members** to ${r.connection}${r.rejected ? ` (${r.rejected.toLocaleString('en-US')} refused for a malformed email)` : ''}, and it started “${p.campaignName}”. Results come back with tonight’s pull, or ask me to pull them now.`, suggestions: ['Pull back the campaign results', 'How did the email do?'] };
        },
      },
      {
        name: 'cmp_platform_pull',
        description: 'Prepare pulling campaign results back from the connected marketing platform now, from where the last pull stopped. Returns approval_required.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          need(ctx);
          const c = api ? (await api.connections()).find((x) => x.status === 'Active' && x.requests.some((q) => q.purpose === 'pull')) : null;
          if (!c) throw new CoreError('NOT_FOUND', 'No marketing platform is connected, so there are no platform results to pull. An Integrations administrator connects one on Integrations.');
          const q = c.requests.find((r) => r.purpose === 'pull')!;
          return { change: { summary: `Pull campaign results from ${c.name} now`, changes: [{ label: q.name, before: q.lastRunAt ? `Last pulled ${stampUtc(q.lastRunAt)}` : 'Never pulled', after: 'What changed since then' }], text: `I’ll pull campaign results from **${c.name}** now, from where the last pull stopped.`, done: `Pulled from ${c.name}.`, risk: 'low', apply: { connectionId: c.connectionId } } };
        },
        apply: async (p: { connectionId: number }, _meta, ctx) => {
          const r = await api!.pull(p.connectionId, ctx.runId);
          const x = r.results[0];
          const view = await platformView(ctx);
          return { ...view, text: `Pulled from **${r.connection}**: ${x?.rows ?? 0} ${x?.rows === 1 ? 'campaign' : 'campaigns'} ${x?.since ? 'changed since the last pull' : 'in all'}. ${view.text}` };
        },
      },
      {
        name: 'cmp_refer_clickers',
        description: 'Prepare referrals to their branches for the members who clicked DI’s latest platform send but haven’t applied since. Staff follow up; DI contacts nobody. Returns approval_required.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          need(ctx);
          const x = api ? await api.clickersNotApplied() : null;
          if (!x) throw new CoreError('NOT_FOUND', 'No send from DI has come back with clicks yet. Pull back the campaign results first.');
          if (!referrals) throw new CoreError('NOT_FOUND', 'Referrals aren’t set up for this institution.');
          const typeId = referralTypeFor(`${x.category} ${x.campaign}`);
          const open = await referrals.openFor(typeId, x.members.map((m) => m.partyId));
          const list = x.members.filter((m) => !open.has(m.partyId)).slice(0, 50);
          if (!list.length) throw new CoreError('INVALID', x.clicked ? `Everyone who clicked “${x.campaign}” has applied or already has an open referral.` : `Nobody who clicked “${x.campaign}” has been matched to a member yet.`);
          const check = await referrals.check({ typeId, fields: { preferred_contact: 'Phone' } });
          const branches = [...new Set(list.map((m) => m.branch))];
          return {
            change: {
              summary: `Refer ${list.length} ${list.length === 1 ? 'member' : 'members'} who clicked “${x.campaign}” but haven’t applied`,
              changes: list.slice(0, 8).map((m) => ({ label: `${m.name}, ${m.branch}`, before: 'Clicked, no application', after: 'Referral to the branch' })),
              text: `${x.clicked} ${x.clicked === 1 ? 'member' : 'members'} clicked “${x.campaign}”; ${x.applied} applied since ${x.since}. I’ve prepared a referral for each of the other ${list.length}, to ${branches.length === 1 ? branches[0] : `${branches.length} branches`}, so someone calls them. DI contacts nobody.`,
              done: `Referred ${list.length} ${list.length === 1 ? 'member' : 'members'} who clicked “${x.campaign}” to their branches.`,
              risk: 'medium',
              records: list.length,
              apply: { typeId, fields: check.fields, campaign: x.campaign, members: list },
            },
          };
        },
        apply: async (p: { typeId: string; fields: Record<string, string | number>; campaign: string; members: { partyId: number; name: string; branch: string }[] }, meta, ctx) => {
          for (const [k, m] of p.members.entries()) {
            const route = await referrals!.route(p.typeId, m.partyId);
            await referrals!.create({ typeId: p.typeId, partyId: m.partyId, fields: p.fields, notes: `Clicked “${p.campaign}” in the marketing email and hasn’t applied. Ask whether they’d like to.`.slice(0, 300), priority: 'Normal', toQueueId: route.queueId }, { approvalId: `${meta.approvalId}.${k}`, runId: ctx.runId, userId: ctx.user.id, userName: ctx.user.name, employeeId: ctx.employeeId }, ctx);
          }
          return { text: `Referred ${p.members.length} ${p.members.length === 1 ? 'member' : 'members'} who clicked “${p.campaign}” to their branches.`, suggestions: ['Show the campaign results from the marketing platform'] };
        },
      },
      {
        name: 'cmp_platform_results',
        description: 'Campaign results pulled from the marketing platform: sent, delivered, opened, clicked and unsubscribed, and for DI’s own sends, how many who clicked DI matched to members.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          need(ctx);
          return platformView(ctx);
        },
      },
    ],
  };
  const platformView = async (ctx: ModuleContext) => {
    const r = api ? await api.platformResults() : { metrics: [], pushes: [] };
    if (!r.metrics.length) return { text: api && (await api.connections()).length ? 'Nothing has been pulled from the marketing platform yet. Ask me to pull back the campaign results.' : 'No marketing platform is connected, so there are no platform results. Campaign results here come from DI’s own loan and deposit data.', suggestions: [] as string[] };
    const pct = (v: number) => `${v.toFixed(1)}%`;
    const latest = r.metrics[0]!;
    const own = r.metrics.find((m) => m.pushId !== null);
    const matched = own ? (await api!.clickers(own.pushId!)).length : 0;
    const pulled = r.metrics.map((m) => m.pulledAt).sort().at(-1)!;
    const avgOpen = r.metrics.reduce((s, m) => s + m.openPct, 0) / r.metrics.length;
    return {
      text: `${r.metrics.length} campaigns came back from **${latest.connection}**, pulled ${stampUtc(pulled)}. They opened at ${pct(avgOpen)} on average.${own ? ` DI’s own send, **${own.name}**, reached ${own.delivered.toLocaleString('en-US')} of ${own.sent.toLocaleString('en-US')}: ${pct(own.openPct)} opened and ${pct(own.clickPct)} clicked. DI matched ${matched.toLocaleString('en-US')} ${matched === 1 ? 'click' : 'clicks'} to members; applications from them are counted from DI’s own loan data as they arrive.` : ''}`,
      blocks: [moduleTable(spec, `Results from ${latest.connection}`, ctx.runId, 'campaign.platform.results', [{ field: 'name', headerName: 'Campaign', type: 'text' }, { field: 'sentAt', headerName: 'Sent on', type: 'text' }, { field: 'sent', headerName: 'Sent', type: 'count' }, { field: 'delivered', headerName: 'Delivered', type: 'count' }, { field: 'open', headerName: 'Opened', type: 'text' }, { field: 'click', headerName: 'Clicked', type: 'text' }, { field: 'unsubscribed', headerName: 'Unsubscribed', type: 'count' }, { field: 'source', headerName: 'Sent from', type: 'text' }], r.metrics.map((m) => ({ name: m.name, sentAt: m.sentAt ? new Date(`${m.sentAt}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).replace('Sept', 'Sep') : '—', sent: m.sent, delivered: m.delivered, open: pct(m.openPct), click: pct(m.clickPct), unsubscribed: m.unsubscribed, source: m.pushId !== null ? 'DI audience' : m.campaignId !== null ? 'DI campaign' : 'The platform' })))],
      suggestions: [...(own ? ['Refer the clickers who haven’t applied'] : []), 'Which campaigns paid for themselves?', 'Pull back the campaign results'],
    };
  };
  return spec;
}

// ---- SEG --------------------------------------------------------------------------------------

/** Across SEGs (ESP phase 8): how many of their people bank with us and by direct deposit, and who receives their statements. */
export const SEG_REACH_REQUEST = /\b(?:SEG|employer group) (?:penetration|reach|payroll|direct deposit)\b|\bwhich (?:SEGs|employer groups|employers) (?:have|send|bank)\b|\b(?:SEG )?employees? (?:who )?bank(?:s|ing)? with us\b|\bstatement recipients?\b|\bwho (?:gets|receives) (?:the |their |each SEG'?s? )?(?:statements?|invoices?)\b|\bpayroll direct deposits?\b/i;

/** brm: the business relationships behind each SEG (ESP phase 8), where loaded. */
export function segModule(seg: SegService, today: () => string, brm: GeographyService | null = null): ModuleSpec {
  const noAccess = 'SEG Management is for credit unions.';
  const need = (ctx: ModuleContext) => guard(ctx, 'seg', noAccess);
  const company = /\b(?:with|for|at)\s+((?:[A-Z][\w&'-]*\s?){1,4})/;
  const spec: ModuleSpec = {
    id: 'seg',
    prefix: 'seg',
    agent: 'SEG Development',
    request: new RegExp(`${SEG_REACH_REQUEST.source}|${/\bSEGs?\b|\bsponsor(?:ship|ing)?s?\b|\bdonations?\b|\b[Ww]ho (?:at|from) [A-Z][\w&'-]*(?: [A-Z][\w&'-]*){0,3} banks? with us\b|\blunch-and-learn\b|\bprospect stage\b|\b[Bb][Dd] score ?card\b|\bbusiness development (?:score ?card|goals?|activity)\b|\bemployer groups?\b|\b[Dd]irections? to\b|\b[Hh]ow (?:do I|to) get to\b|\b[Ww]here (?:do )?(?:our )?members live\b|\b(?:SEG|[Pp]rospect)s? (?:and (?:[Pp]rospect|SEG)s? )?(?:heat ?)?map\b|\b[Mm]ap (?:of )?our SEGs\b/.source}`),
    noAccess,
    sources: [{ kind: 'table', label: 'SEG Management', ref: 'table:seg_company' }],
    prompt: ({ tenant, user, title }) => `You are the SEG/Business Development agent inside Kinective Data Intelligence (DI) for ${tenant}. ${user} (${title}) develops select employee groups.

- "Which SEGs had the most new members?": seg_performance.
- "Prepare me for my SEG meeting with Albany Medical": seg_brief.
- "Log a SEG call with Acme HR ...": seg_interaction_prepare.
- "Move Acme HR to Proposal": seg_stage_prepare. Stages from Submit Letter for Board Approval onward need a note.
- "Which SEG follow-ups are due?": seg_follow_ups. "Schedule a follow-up with Acme HR on November 20: ...": seg_follow_up_set.
- "Show the BD scorecard": seg_bd_scorecard, each business development manager's activity and results this month against goals.
- "Show SEGs in Proposal for Ana Ruiz", "inactive SEGs", "SEGs at Westport with 200+ employees": seg_list with filters.
- "Notes on Acme HR": seg_notes. "Add a note to Acme HR: …": seg_note_add.
- "Sponsorships and donations", "what have we given Riverside Schools?": seg_sponsorships. "Record a $1,500 picnic sponsorship for Acme HR": seg_sponsorship_add.
- "Who at Riverside Health banks with us?": seg_relationships, members who say they work there.
- "Add a new SEG: …": seg_company_add. "Retire Valley Courier Service", "reactivate it": seg_company_active. Nothing is deleted.
- "Show the SEG map", "map our SEGs and prospects", "where do our members live?": seg_map, the branches, SEGs and prospects with a heatmap of where members live.
- "Directions to Acme HR", "how do I get to Riverside Schools?": seg_directions, from the company's branch.`,
    plan: (text) => {
      const t = clean(text);
      if (SEG_REACH_REQUEST.test(t)) return { tool: 'seg_reach', args: {} };
      // DI's SEG map and directions to a company on it.
      const to = /\b(?:directions? (?:to|for)|how (?:do I|to) get to)\s+(?:the )?((?:[A-Z][\w&'-]*\s?){1,5})/i.exec(text)?.[1]?.trim();
      if (/\bdirections?\b|\bhow (?:do I|to) get to\b/i.test(t)) return to ? { tool: 'seg_directions', args: { company: to } } : { say: 'Directions to which SEG or prospect?' };
      if (/\b(?:heat ?)?map\b|\bwhere (?:do )?(?:our )?members live\b/i.test(t)) return { tool: 'seg_map', args: {} };
      const name = company.exec(t)?.[1]?.trim();
      const stage = SEG_STAGES.find((s) => new RegExp(`\\b${s}\\b`, 'i').test(t));
      if (/\bmove\b/i.test(t) && stage) return { tool: 'seg_stage_prepare', args: { company: /\b[Mm]ove ((?:[A-Z][\w&'-]*\s?){1,4}?)\s+to\b/.exec(t)?.[1]?.trim() ?? '', stage, ...(/[:—]\s*(.+)$/.exec(t)?.[1] ? { note: /[:—]\s*(.+)$/.exec(t)![1] } : {}) } };
      if (/^\s*log\b/i.test(t)) return name ? { tool: 'seg_interaction_prepare', args: { company: name.replace(/[,.].*$/, ''), kind: /\bmeeting\b/i.test(t) ? 'Meeting' : 'Phone call', note: t } } : { say: 'Which company was it?' };
      if (/\b(prepare|brief)\b/i.test(t) && name) return { tool: 'seg_brief', args: { company: name } };
      if (/\bscore ?card\b|\bbusiness development (?:goals?|activity)\b/i.test(t)) return { tool: 'seg_bd_scorecard', args: {} };
      const when = /\b(?:on|for)\s+((?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{1,2})\b/i.exec(t)?.[1];
      if (/\bschedule\b[^.?!]*\bfollow[- ]?up\b/i.test(t) && name && when) {
        const d = new Date(`${when} ${today().slice(0, 4)} 12:00 UTC`);
        const iso = Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);
        return iso ? { tool: 'seg_follow_up_set', args: { company: name.replace(/\s+on$/i, '').trim(), date: iso < today() ? `${Number(iso.slice(0, 4)) + 1}${iso.slice(4)}` : iso, note: /[:—]\s*(.+)$/.exec(t)?.[1] ?? 'Follow up' } } : { say: 'What date should the follow-up be?' };
      }
      if (/\bfollow[- ]?ups?\b/i.test(t)) return { tool: 'seg_follow_ups', args: {} };
      const noteText = /\bnote (?:to|for|on) (?:the )?((?:[A-Z][\w&'-]*\s?){1,4}?)\s*[:—]\s*(.+)$/.exec(text);
      if (/\badd\b[^.?!:]*\bnote\b/i.test(t) && noteText) return { tool: 'seg_note_add', args: { company: noteText[1]!.trim(), note: noteText[2]!.trim() } };
      if (/\bnotes?\b/i.test(t) && name) return { tool: 'seg_notes', args: { company: name } };
      const gift = /\$\s?([\d,]+)/.exec(t);
      if (/\b(?:record|log|add)\b[^.?!]*\b(?:sponsorship|donation|in-kind)\b/i.test(t) && gift && name) return { tool: 'seg_sponsorship_add', args: { company: name, amount: Number(gift[1]!.replace(/,/g, '')), kind: /\bdonation\b/i.test(t) ? 'Donation' : /\bin-kind\b/i.test(t) ? 'In-kind' : 'Sponsorship', description: (/[:—]\s*(.+)$/.exec(t)?.[1] ?? /\b(?:sponsorship|donation) (?:of|for) (.+?) (?:for|to|at) /i.exec(t)?.[1] ?? 'Sponsorship').slice(0, 160) } };
      if (/\b(?:sponsorships?|donations?|in-kind|what have we given)\b/i.test(t)) return { tool: 'seg_sponsorships', args: name ? { company: name } : {} };
      if (/\bwho (?:at|from)\b[^.?!]*\bbanks? with us\b|\bmembers? (?:at|from|who work)\b|\brelationships?\b/i.test(t)) {
        const at = /\b(?:at|from|for)\s+((?:[A-Z][\w&'-]*\s?){1,4})/.exec(text)?.[1]?.trim();
        if (at) return { tool: 'seg_relationships', args: { company: at.replace(/\s+banks?$/i, '') } };
      }
      if (/\b(?:retire|deactivate|inactivate|archive|remove|delete)\b/i.test(t)) {
        const which = /\b(?:[Rr]etire|[Dd]eactivate|[Ii]nactivate|[Aa]rchive|[Rr]emove|[Dd]elete)\s+((?:[A-Z][\w&'-]*\s?){1,4})/.exec(text)?.[1]?.trim();
        if (which) return { tool: 'seg_company_active', args: { company: which, active: false } };
      }
      if (/\b(?:reactivate|restore)\b/i.test(t)) {
        const which = /\b(?:[Rr]eactivate|[Rr]estore)\s+((?:[A-Z][\w&'-]*\s?){1,4})/.exec(text)?.[1]?.trim();
        if (which) return { tool: 'seg_company_active', args: { company: which, active: true } };
      }
      if (/\b(?:list|show|which)\b[^.?!]*\bSEGs?\b|\binactive SEGs?\b/i.test(text) && (stage || /\binactive\b|\bemployees\b|\bfor [A-Z]|\bat [A-Z]/.test(text))) return { tool: 'seg_list', args: { ...(stage ? { stage } : {}), ...(/\binactive\b/i.test(t) ? { active: false } : {}), ...(/\b(\d+)\+? employees\b/.exec(t) ? { min_employees: Number(/\b(\d+)\+? employees\b/.exec(t)![1]) } : {}) } };
      return { tool: 'seg_performance', args: {} };
    },
    tools: [
      {
        name: 'seg_map',
        description: 'DI’s SEG map: the branches, SEGs and prospect companies, sized by how many of their people bank with us, over a heatmap of where members live. Clicking a company offers directions to it.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx: ModuleContext) => {
          need(ctx);
          const m = brm ? await brm.marketMap(ctx.purviewBranches) : null;
          if (!m) return { text: 'Addresses haven’t been geocoded for this institution yet, so there’s no map to draw.' };
          const segs = m.companies.filter((c) => c.kind === 'SEG');
          const prospects = m.companies.filter((c) => c.kind === 'Prospect');
          const members = m.density.reduce((s, c) => s + c.members, 0);
          const busiest = [...m.branches].sort((a, b) => b.members - a.members)[0]!;
          const top = [...segs].sort((a, b) => b.withUs - a.withUs)[0];
          const block = {
            id: newBlockId('cht'),
            type: 'chart',
            version: '2.0.0',
            title: 'SEGs and prospects in our market',
            subtitle: 'Sized by the people who bank with us; shading shows where members live',
            provenance: { agent: spec.agent, runId: ctx.runId, operations: ['seg.map'], sources: [{ kind: 'table', label: 'Businesses and their addresses', ref: 'table:brm_location' }, { kind: 'table', label: 'Geocoded member addresses', ref: 'table:cen_address_map' }] },
            freshness: { kind: 'nightly_build', asOf: `${today()}T00:00:00Z` },
            a11y: { summary: `Map of ${m.branches.length} branches, ${segs.length} SEGs and ${prospects.length} prospects over where ${members.toLocaleString('en-US')} members live; most live around ${busiest.name}.` },
            data: {
              chartType: 'map',
              dataset: {
                dimensions: [{ name: 'kind', type: 'ordinal' }, { name: 'name', type: 'ordinal' }, { name: 'lat', displayName: 'Latitude' }, { name: 'lng', displayName: 'Longitude' }, { name: 'weight', displayName: 'People' }],
                source: [
                  ...m.density.map((c) => ['Members', '', round5(c.lat), round5(c.lng), c.members]),
                  ...segs.map((c) => ['SEGs', c.name, round5(c.lat), round5(c.lng), c.withUs]),
                  ...prospects.map((c) => ['Prospects', c.name, round5(c.lat), round5(c.lng), c.withUs]),
                  ...m.branches.map((b) => ['Branches', b.name, round5(b.lat), round5(b.lng), b.members]),
                ],
              },
              series: [
                { name: 'Members', encode: { x: 'lng', y: 'lat' }, role: 'density' },
                { name: 'SEGs', encode: { x: 'lng', y: 'lat' } },
                { name: 'Prospects', encode: { x: 'lng', y: 'lat' } },
                { name: 'Branches', encode: { x: 'lng', y: 'lat' } },
              ],
              pointActions: [
                { id: 'dir', kind: 'drill', label: 'Directions to {x}', question: 'Directions to {x}' },
                { id: 'who', kind: 'rows', label: 'Who at {x} banks with us?', question: 'Who at {x} banks with us?' },
              ],
            },
          } as Block;
          return {
            text: `**${segs.length} SEGs** and **${prospects.length} prospects** across ${m.branches.length} branches, over where ${members.toLocaleString('en-US')} members live; most live around **${busiest.name}**.${top ? ` ${top.name} has the most people banking with us (${top.withUs.toLocaleString('en-US')}).` : ''} Click a company for directions.`,
            blocks: [block],
            sources: spec.sources,
            suggestions: top ? [`Directions to ${top.name}`] : [],
          };
        },
      },
      {
        name: 'seg_directions',
        description: 'Directions to a SEG or prospect company from its branch (or the nearest branch), as a Google Maps link, with the straight-line distance.',
        input: z.object({ company: z.string().min(2).max(80) }).strict(),
        run: async (a: { company: string }, ctx: ModuleContext) => {
          need(ctx);
          const d = brm ? await brm.directions(a.company, ctx.purviewBranches) : null;
          if (!d) return { text: 'Addresses haven’t been geocoded for this institution yet, so there are no directions to give.' };
          if (!d.found) return { text: `There’s no SEG or prospect called “${a.company}” on the map.` };
          return {
            text: `[Directions from ${d.from} to ${d.company.name}](${d.link}), about **${d.miles} miles** in a straight line${d.assigned ? '' : `; ${d.company.name} has no assigned branch, so this starts from the nearest one`}.`,
            sources: spec.sources,
            suggestions: [d.company.kind === 'SEG' ? `Prepare me for my SEG meeting with ${d.company.name}` : 'Show the SEG map'],
          };
        },
      },
      {
        name: 'seg_reach',
        description: 'Across SEGs: each one’s employees, how many bank with us (from the employers on file) and how many of those get paid by direct deposit, its primary contact, who receives its statements and how, and where its payroll comes from.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx: ModuleContext) => {
          need(ctx);
          const list = brm ? await brm.segs() : null;
          if (!list) return { text: 'No SEGs are on file yet.' };
          const active = list.filter((s) => s.status === 'Active');
          const withUs = active.reduce((n, s) => n + s.withUs, 0);
          const dd = active.reduce((n, s) => n + s.directDeposit, 0);
          const top = active[0];
          const lowDd = active.filter((s) => s.withUs >= 50).sort((a, b) => a.ddPct - b.ddPct)[0];
          // A company not yet a SEG whose people already bank with us: the strongest case to sign.
          const signable = list.filter((s) => s.status !== 'Active' && s.withUs >= 100).sort((a, b) => b.withUs - a.withUs)[0];
          return {
            text: [
              `Across ${active.length} active SEGs, **${withUs.toLocaleString('en-US')} members** work there by the employers on file, and ${Math.round((dd / Math.max(1, withUs)) * 100)}% of them get paid by direct deposit.`,
              top ? `${top.name} has the most, ${top.withUs.toLocaleString('en-US')}${top.withUsPct !== null ? ` of ${top.employees!.toLocaleString('en-US')} employees (${top.withUsPct}%)` : ''}.` : '',
              lowDd && lowDd !== top ? `${lowDd.name} has the lowest direct-deposit share, ${lowDd.ddPct}% of ${lowDd.withUs.toLocaleString('en-US')}: a payroll conversation worth having with ${lowDd.contact ?? 'their contact'}.` : '',
              signable ? `${signable.name} isn’t a SEG yet, but ${signable.withUs.toLocaleString('en-US')} members list it as their employer: the strongest case to sign.` : '',
            ].filter(Boolean).join(' '),
            blocks: [moduleTable(spec, 'SEGs: people with us, direct deposit and statements', ctx.runId, 'seg.reach', [{ field: 'name', headerName: 'SEG', type: 'text' }, { field: 'status', headerName: 'Status', type: 'text' }, { field: 'employees', headerName: 'Employees', type: 'count' }, { field: 'withUs', headerName: 'With us', type: 'count' }, { field: 'dd', headerName: 'Direct deposit', type: 'text' }, { field: 'contact', headerName: 'Contact', type: 'text' }, { field: 'statements', headerName: 'Statements to', type: 'text' }, { field: 'payroll', headerName: 'Payroll from', type: 'text' }], list.map((s) => ({ name: s.name, status: s.status, employees: s.employees ?? 0, withUs: s.withUs, dd: s.withUs ? `${s.ddPct}%` : '—', contact: s.contact ? `${s.contact}${s.title ? `, ${s.title}` : ''}` : '—', statements: s.statements ?? '—', payroll: s.payrollBank ?? '—' })))],
            sources: [{ kind: 'table', label: 'Business relationships', ref: 'table:brm_business' }],
          };
        },
      },
      {
        name: 'seg_list',
        description: 'The SEG list with filters: stage, business development manager, branch, active or retired, minimum employees, and words in the name.',
        input: z.object({ stage: z.string().max(60).optional(), bd_manager: z.string().max(80).optional(), branch: z.string().max(40).optional(), active: z.boolean().optional(), min_employees: z.number().int().min(0).optional(), search: z.string().max(60).optional() }).strict(),
        run: async (a: { stage?: string; bd_manager?: string; branch?: string; active?: boolean; min_employees?: number; search?: string }, ctx) => {
          need(ctx);
          const list = await seg.list({ stage: a.stage, bdManager: a.bd_manager, branch: a.branch, active: a.active, minEmployees: a.min_employees, search: a.search });
          const desc = [a.stage, a.bd_manager && `for ${a.bd_manager}`, a.branch && `at ${a.branch}`, a.active === false ? 'retired' : a.active ? 'active' : null, a.min_employees && `${a.min_employees}+ employees`, a.search && `named “${a.search}”`].filter(Boolean).join(', ');
          if (!list.length) return { text: `No SEGs match${desc ? ` (${desc})` : ''}.` };
          return {
            text: `**${list.length} SEGs**${desc ? ` (${desc})` : ''}, ${list.reduce((s, c) => s + c.members, 0).toLocaleString('en-US')} members among them.`,
            blocks: [moduleTable(spec, 'SEGs', ctx.runId, 'seg.list', [{ field: 'name', headerName: 'Company', type: 'text' }, { field: 'stage', headerName: 'Stage', type: 'text' }, { field: 'bd', headerName: 'BD manager', type: 'text' }, { field: 'branch', headerName: 'Branch', type: 'text' }, { field: 'employees', headerName: 'Employees', type: 'count' }, { field: 'members', headerName: 'Members', type: 'count' }, { field: 'deposits', headerName: 'Deposits', type: 'currency' }, { field: 'active', headerName: 'Active', type: 'text' }], list.map((c) => ({ name: c.name, stage: c.stage, bd: c.bdManager ?? c.owner ?? '—', branch: c.branch ?? '—', employees: c.employees ?? 0, members: c.members, deposits: Math.round(c.deposits), active: c.active ? 'Yes' : 'Retired' })))],
          };
        },
      },
      {
        name: 'seg_notes',
        description: 'The notes kept on one SEG, newest first.',
        input: z.object({ company: z.string().min(2).max(80) }).strict(),
        run: async (a: { company: string }, ctx) => {
          need(ctx);
          const c = await seg.companyNamed(a.company);
          const n = await seg.notes(c.companyId);
          if (!n.length) return { text: `There are no notes on ${c.name} yet.` };
          return { text: `${n.length} ${n.length === 1 ? 'note' : 'notes'} on **${c.name}**; the latest, ${n[0]!.at}: “${n[0]!.text}”`, blocks: [moduleTable(spec, `${c.name}: notes`, ctx.runId, 'seg.notes', [{ field: 'at', headerName: 'Date', type: 'date' }, { field: 'by', headerName: 'By', type: 'text' }, { field: 'text', headerName: 'Note', type: 'text' }], n)] };
        },
      },
      {
        name: 'seg_note_add',
        description: 'Add a note to a SEG. Needs approval.',
        input: z.object({ company: z.string().min(2).max(80), note: z.string().min(3).max(400) }).strict(),
        run: async (a: { company: string; note: string }, ctx) => {
          need(ctx);
          const c = await seg.companyNamed(a.company);
          return { change: { summary: `Add a note to ${c.name}`, changes: [{ label: c.name, before: '—', after: a.note.slice(0, 120) }], text: `I’ve prepared adding this note to **${c.name}**.`, done: `Noted on ${c.name}.`, risk: 'low', apply: { companyId: c.companyId, note: a.note } } };
        },
        apply: async (p: { companyId: number; note: string }, meta, ctx) => {
          await seg.addNote(p.companyId, p.note, { by: ctx.user.name, approvalId: meta.approvalId, today: today() });
        },
      },
      {
        name: 'seg_sponsorships',
        description: 'The sponsorships, donations and in-kind support given to SEGs: one company’s or all, newest first, with totals by year.',
        input: z.object({ company: z.string().max(80).optional() }).strict(),
        run: async (a: { company?: string }, ctx) => {
          need(ctx);
          const c = a.company ? await seg.companyNamed(a.company) : null;
          const x = await seg.sponsorships(c?.companyId);
          if (!x.items.length) return { text: c ? `Nothing has been given to ${c.name}.` : 'No sponsorships or donations are on record.' };
          const y = x.years[0]!;
          return {
            text: `${c ? `**${c.name}**: ` : ''}**${money(x.total)}** given in ${x.items.length} ${x.items.length === 1 ? 'entry' : 'entries'}; ${money(y.amount)} of it in ${y.year}.`,
            blocks: [moduleTable(spec, c ? `${c.name}: sponsorships and donations` : 'Sponsorships and donations', ctx.runId, 'seg.sponsorships', [{ field: 'givenOn', headerName: 'Date', type: 'date' }, ...(c ? [] : [{ field: 'company', headerName: 'Company', type: 'text' as const }]), { field: 'kind', headerName: 'Kind', type: 'text' }, { field: 'description', headerName: 'For', type: 'text' }, { field: 'amount', headerName: 'Amount', type: 'currency' }, { field: 'approvedBy', headerName: 'Approved by', type: 'text' }], x.items.slice(0, 200))],
          };
        },
      },
      {
        name: 'seg_sponsorship_add',
        description: 'Record a sponsorship, donation or in-kind support given to a SEG. Needs approval.',
        input: z.object({ company: z.string().min(2).max(80), amount: z.number().positive().max(1_000_000), kind: z.enum(['Sponsorship', 'Donation', 'In-kind']), description: z.string().min(3).max(160), given_on: z.string().regex(/^20\d\d-\d\d-\d\d$/).optional() }).strict(),
        run: async (a: { company: string; amount: number; kind: string; description: string; given_on?: string }, ctx) => {
          need(ctx);
          const c = await seg.companyNamed(a.company);
          return { change: { summary: `Record a ${money(a.amount)} ${a.kind.toLowerCase()} for ${c.name}`, changes: [{ label: c.name, before: '—', after: `${a.kind}, ${money(a.amount)}: ${a.description}`.slice(0, 120) }], text: `I’ve prepared recording a **${money(a.amount)} ${a.kind.toLowerCase()}** for **${c.name}** (${a.description}).`, done: `Recorded the ${a.kind.toLowerCase()} for ${c.name}.`, risk: 'medium', apply: { companyId: c.companyId, givenOn: a.given_on ?? today(), kind: a.kind, amount: a.amount, description: a.description } } };
        },
        apply: async (p: { companyId: number; givenOn: string; kind: string; amount: number; description: string }, meta, ctx) => {
          await seg.addSponsorship(p, { by: ctx.user.name, approvalId: meta.approvalId });
        },
      },
      {
        name: 'seg_relationships',
        description: 'Members who say they work at a company (from their employment details): how many, their deposits and loans, and the largest relationships.',
        input: z.object({ company: z.string().min(2).max(80) }).strict(),
        run: async (a: { company: string }, ctx) => {
          need(ctx);
          const c = await seg.companyNamed(a.company).catch(() => null);
          const name = c?.name ?? a.company;
          const r = await seg.relationships(name);
          if (!r.count) return { text: `No members have said they work at ${name}.` };
          return {
            text: `**${r.count} members** say they work at **${name}**, with **${money(r.deposits)}** in deposits and **${money(r.loans)}** in loans.`,
            blocks: [aboutPeople(moduleTable(spec, `Members at ${name}`, ctx.runId, 'seg.relationships', [{ field: 'name', headerName: 'Member', type: 'text' }, { field: 'occupation', headerName: 'Occupation', type: 'text' }, { field: 'deposits', headerName: 'Deposits', type: 'currency' }, { field: 'loans', headerName: 'Loans', type: 'currency' }], r.people), r.partyIds)],
          };
        },
      },
      {
        name: 'seg_company_add',
        description: 'Add a company to SEG Management at the Identification stage, with its contact (name, title, phone, email), branch, business development manager and employee count. Needs approval.',
        input: z.object({ name: z.string().min(2).max(80), contact: z.string().min(3).max(80), title: z.string().max(80).default('HR Director'), phone: z.string().max(30).default(''), email: z.string().max(120).default(''), branch: z.string().min(2).max(40), bd_manager: z.string().min(3).max(80), employees: z.number().int().min(0).default(0) }).strict(),
        run: async (a: { name: string; contact: string; title?: string; phone?: string; email?: string; branch: string; bd_manager: string; employees?: number }, ctx) => {
          need(ctx);
          const exists = (await seg.companies()).find((c) => c.name.toLowerCase() === a.name.toLowerCase());
          if (exists) return { text: `${exists.name} is already in SEG Management, at ${exists.stage}.` };
          return {
            change: {
              summary: `Add ${a.name} as a SEG`,
              changes: [{ label: 'Company', before: '—', after: `${a.name}, Identification` }, { label: 'Contact', before: '—', after: `${a.contact}, ${a.title ?? 'HR Director'}` }, { label: 'Owner', before: '—', after: `${a.bd_manager}, ${a.branch}` }],
              text: `I’ve prepared adding **${a.name}** at the Identification stage, with ${a.bd_manager} as business development manager.`,
              done: `Added ${a.name} to SEG Management.`,
              risk: 'low',
              apply: { name: a.name, contact: a.contact, title: a.title ?? 'HR Director', phone: a.phone ?? '', email: a.email ?? '', branch: a.branch, bdManager: a.bd_manager, employees: a.employees ?? 0 },
            },
          };
        },
        apply: async (p: Parameters<SegService['createCompany']>[0], meta) => {
          await seg.createCompany(p, { approvalId: meta.approvalId });
        },
      },
      {
        name: 'seg_company_active',
        description: 'Retire a SEG (it stays on record with its history, and its follow-up is cleared) or bring it back. Nothing is deleted. Needs approval.',
        input: z.object({ company: z.string().min(2).max(80), active: z.boolean() }).strict(),
        run: async (a: { company: string; active: boolean }, ctx) => {
          need(ctx);
          const c = await seg.companyNamed(a.company);
          return { change: { summary: `${a.active ? 'Reactivate' : 'Retire'} ${c.name}`, changes: [{ label: c.name, before: a.active ? 'Retired' : 'Active', after: a.active ? 'Active' : 'Retired' }], text: `I’ve prepared ${a.active ? 'reactivating' : 'retiring'} **${c.name}**. ${a.active ? '' : 'Its history stays; nothing is deleted.'}`, done: `${c.name} is ${a.active ? 'active again' : 'retired'}.`, risk: 'low', apply: { companyId: c.companyId, active: a.active } } };
        },
        apply: async (p: { companyId: number; active: boolean }) => {
          await seg.setActive(p.companyId, p.active);
        },
      },
      {
        name: 'seg_follow_ups',
        description: 'SEG follow-ups due in the next 14 days or past due, soonest first, with the contact and the business development manager.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          need(ctx);
          const list = await seg.followUps(14, today());
          if (!list.length) return { text: 'No SEG follow-ups are due in the next two weeks.' };
          const late = list.filter((f) => f.overdue);
          return {
            text: `**${list.length} SEG follow-ups** are due in the next two weeks${late.length ? `, ${late.length} already past due (${late.slice(0, 3).map((f) => f.company).join(', ')})` : ''}. The first is ${list[0]!.company}, ${list[0]!.due}: ${list[0]!.note.toLowerCase()}.`,
            blocks: [moduleTable(spec, 'SEG follow-ups', ctx.runId, 'seg.follow_ups', [{ field: 'due', headerName: 'Due', type: 'text' }, { field: 'company', headerName: 'Company', type: 'text' }, { field: 'stage', headerName: 'Stage', type: 'text' }, { field: 'contact', headerName: 'Contact', type: 'text' }, { field: 'phone', headerName: 'Phone', type: 'text' }, { field: 'note', headerName: 'For', type: 'text' }, { field: 'bd', headerName: 'BD manager', type: 'text' }], list.map((f) => ({ due: `${f.due}${f.overdue ? ', past due' : ''}`, company: f.company, stage: f.stage, contact: f.contact, phone: f.phone, note: f.note, bd: f.bdManager })))],
          };
        },
      },
      {
        name: 'seg_follow_up_set',
        description: 'Schedule the next follow-up with a company: date and what it is for. Returns approval_required.',
        input: z.object({ company: z.string().min(2).max(80), date: z.string().regex(/^20\d\d-\d\d-\d\d$/), note: z.string().min(2).max(200) }).strict(),
        run: async (a: { company: string; date: string; note: string }, ctx) => {
          need(ctx);
          const c = await seg.company(a.company);
          return { change: { summary: `Follow up with ${c.name} on ${a.date}`, changes: [{ label: 'Next follow-up', before: c.contact?.nextFollowUp ?? '—', after: `${a.date}: ${a.note}` }], text: `I’ve prepared the next follow-up with **${c.name}** for ${a.date}.`, done: `The follow-up with **${c.name}** is set for ${a.date}.`, risk: 'low', apply: { companyId: c.companyId, date: a.date, note: a.note } } };
        },
        apply: async (p: { companyId: number; date: string; note: string }) => seg.scheduleFollowUp(p.companyId, p.date, p.note),
      },
      {
        name: 'seg_bd_scorecard',
        description: 'The business development scorecard this month: each BD manager’s calls and emails, meetings, events, new members, new checking, new loan dollars and referrals against the monthly goals.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          need(ctx);
          // The month the data runs to: today's, or the last build's when today is past it.
          const asOf = await seg.asOf();
          const x = await seg.bdScorecard(today() < asOf ? today() : asOf);
          if (!x.people.length) return { text: 'No business development activity is logged this month yet.' };
          const fmt = (v: number, unit: string) => (unit === 'currency' ? money(v) : String(v));
          const lead = [...x.people].sort((a, b) => Object.values(b.pct).reduce((s, v) => s + v, 0) - Object.values(a.pct).reduce((s, v) => s + v, 0))[0]!;
          return {
            text: `Business development so far this month, against the monthly goals: **${lead.name}** is furthest along. ${x.people.map((p) => `${p.name}: ${p.actual.contacts} calls and emails (${p.pct.contacts}%), ${p.actual.meetings} meetings, ${p.actual.new_members} new members`).join('; ')}.`,
            blocks: [moduleTable(spec, 'BD scorecard, this month', ctx.runId, 'seg.bd_scorecard', [{ field: 'name', headerName: 'BD manager', type: 'text' }, ...x.goals.map((g) => ({ field: g.metric, headerName: `${g.label} (goal ${fmt(g.target, g.unit)})`, type: 'text' as const }))], x.people.map((p) => ({ name: p.name, ...Object.fromEntries(x.goals.map((g) => [g.metric, `${fmt(p.actual[g.metric]!, g.unit)} (${p.pct[g.metric]}%)`])) })))],
          };
        },
      },
      {
        name: 'seg_performance',
        description: 'Companies by new members, with stage, loans and deposits.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          need(ctx);
          const list = await seg.companies();
          const [top] = list;
          return { text: top ? `**${top.name}** added the most members this quarter, with **${top.newMembers}** new.` : 'No SEGs are set up.', blocks: [moduleTable(spec, 'SEG performance', ctx.runId, 'seg.performance', [{ field: 'name', headerName: 'Company', type: 'text' }, { field: 'stage', headerName: 'Stage', type: 'text' }, { field: 'members', headerName: 'Members', type: 'count' }, { field: 'newMembers', headerName: 'New', type: 'count' }, { field: 'loans', headerName: 'Loans', type: 'currency' }, { field: 'deposits', headerName: 'Deposits', type: 'currency' }], list.map(({ name, stage, members, newMembers, loans, deposits }) => ({ name, stage, members, newMembers, loans, deposits })))] };
        },
      },
      {
        name: 'seg_brief',
        description: 'A meeting brief: performance, sponsorship and the last three interactions.',
        input: z.object({ company: z.string().min(2).max(80) }).strict(),
        run: async (a: { company: string }, ctx) => {
          need(ctx);
          const c = await seg.company(a.company);
          return { text: `**${c.name}** is at **${c.stage}**, with ${c.members} members, ${money(c.loans)} in loans and ${money(c.deposits)} in deposits.${c.sponsorship ? ` Sponsorship: ${c.sponsorship}.` : ''}${c.interactions.length ? `\n\nLast interactions:\n${c.interactions.map((i) => `- ${i.at}, ${i.kind}: ${i.note}`).join('\n')}` : ' There are no interactions yet.'}${c.contact ? `\n\nContact: **${c.contact.name}**, ${c.contact.title}, ${c.contact.phone}, ${c.contact.email}. Branch ${c.contact.branch}; business development manager ${c.contact.bdManager}; about ${c.contact.employees.toLocaleString('en-US')} employees.${c.contact.nextFollowUp ? ` Next follow-up ${c.contact.nextFollowUp}${c.contact.followUpNote ? `: ${c.contact.followUpNote}` : ''}.` : ''}` : ''}${c.events.length ? `\n\nRecent events: ${c.events.map((e) => `${e.kind} on ${e.held} (${e.attendees} attended, ${e.newMembers} joined)`).join('; ')}.` : ''}` };
        },
      },
      {
        name: 'seg_interaction_prepare',
        description: 'Prepare logging a call or meeting with a company. Returns approval_required.',
        input: z.object({ company: z.string().min(2).max(80), kind: z.enum(['Phone call', 'Meeting', 'Email']), note: z.string().min(2).max(300) }).strict(),
        run: async (a: { company: string; kind: string; note: string }, ctx) => {
          need(ctx);
          const c = await seg.company(a.company);
          return { change: { summary: `Log a ${a.kind.toLowerCase()} with ${c.name}`, changes: [{ label: a.kind, before: '—', after: a.note }], text: `I’ve prepared the ${a.kind.toLowerCase()} for **${c.name}**.`, done: `Logged the ${a.kind.toLowerCase()} with **${c.name}**.`, risk: 'low', apply: { companyId: c.companyId, kind: a.kind, note: a.note } } };
        },
        apply: async (p: { companyId: number; kind: string; note: string }, meta, ctx) => seg.log(p, { approvalId: meta.approvalId, actor: ctx.user.name, on: today() }),
      },
      {
        name: 'seg_stage_prepare',
        description: 'Prepare moving a company to a stage. A board-related stage needs a note. Returns approval_required.',
        input: z.object({ company: z.string().min(2).max(80), stage: z.string().max(40), note: z.string().max(300).optional() }).strict(),
        run: async (a: { company: string; stage: string; note?: string }, ctx) => {
          need(ctx);
          const stage = SEG_STAGES.find((s) => s.toLowerCase() === a.stage.toLowerCase());
          if (!stage) throw new CoreError('INVALID', `Which stage: ${SEG_STAGES.join(', ')}?`);
          if (SEG_STAGES.indexOf(stage) >= 4 && !a.note?.trim()) throw new CoreError('INVALID', `Moving to ${stage} needs a note. What should it say?`);
          const c = await seg.company(a.company);
          return { change: { summary: `Move ${c.name} to ${stage}`, changes: [{ label: c.name, before: c.stage, after: stage }, ...(a.note ? [{ label: 'Note', before: '—', after: a.note }] : [])], text: `I’ve prepared moving **${c.name}** to ${stage}.`, done: `**${c.name}** is now at ${stage}.`, risk: 'medium', apply: { companyId: c.companyId, stage, note: a.note ?? null } } };
        },
        apply: async (p: { companyId: number; stage: string; note: string | null }, meta, ctx) => seg.setStage(p.companyId, p.stage, p.note, { approvalId: meta.approvalId, actor: ctx.user.name, on: today() }),
      },
    ],
  };
  return spec;
}

