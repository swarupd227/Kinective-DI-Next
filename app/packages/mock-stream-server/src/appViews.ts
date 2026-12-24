// The workspace pages (spec 8.10 to 8.15, 8.19, 8.22). Each page opens on DI's view, then the figures
// and records to check. They read the same DI Core services the agents use, under the same purview,
// so a page and an answer always agree. Changes happen in a task, behind an approval card.
import { RAMP_COLUMNS, bankText, cfoScorecard, rampRows } from '@dinext/agents';
/** A long 5300 caption, cut at its first comma so the table stays readable. */
const shortName = (name: string) => (name.length > 40 && name.includes(',') ? name.split(',')[0]! : name);
import type { SemanticService } from '@dinext/semantic';
import type { AppTile, AppView, AppViewId, Block, ListBlock, TableBlock } from '@dinext/block-schemas';
import { FundingRiskService, memberNumber, WorkflowDefService, WorksheetService, TaskService, workToday, CampaignService, CollectionsService, IndirectService, ProspectService, attritionBand, CalendarService, CalendarStore, CallReportService, DataLogService, DelinquencyService, DQ_BUCKETS, IrrService, LiquidityService, pctAgainst, MEMBERSHIP_BENCHMARKS, MembershipService, FILE_FOLDERS, FILE_LIBRARY, FileStore, foldersFor, GovernanceService, IssueService, OnboardingService, OperationsService, RetentionService, SAVED_QUERIES, SegService, type CalendarEvent, type CoreContext } from '@dinext/di-core';
import type { Pool } from '@dinext/tenant-db';
import { BuildService, SourceService, TableService, secretKeyFrom } from '@dinext/di-core';
import { ApiService, apiHosts, stampUtc } from '@dinext/di-core';
import { OffcoreService } from '@dinext/di-core';
import { AttritionModelService, modelMonthLabel } from '@dinext/di-core';
import { NextProductModelService } from '@dinext/di-core';
import { SurvivalModelService } from '@dinext/di-core';
import { BALANCE_BANDS, GlService, PredictiveService } from '@dinext/di-core';
import { CONNECTION_COLUMNS, LOG_COLUMNS, connectionRows, logRows } from '@dinext/agents';
import { EmailOutbox } from '@dinext/di-core';

type ColumnSpec = TableBlock['data']['columns'][number];

export interface ViewDeps {
  pool: Pool;
  blockId: () => string;
  person: 'member' | 'customer';
  ctx: CoreContext;
  employeeId?: number;
  user: { id: string; name: string };
  leads: boolean;
  modules: string[];
  retention: boolean;
  /** Calendar events and uploads are loaded (Slice 23 or later). */
  workspace?: boolean;
  /** The semantic catalog, for pages built from governed metrics (the CFO Scorecard). */
  semantic?: SemanticService;
  bank?: boolean;
  /** Core connections with the network allow-list, for pages that read the core (Core mapping). */
  sources?: SourceService;
  /** Opens a member's record from a row, by party id (F1). */
  memberLink?: ((partyId: number) => string) | null;
}

/** A request handed to DI from a row or a page: "/c/new?q=…". */
const askLink = (question: string) => `/c/new?q=${encodeURIComponent(question)}`;
type RowAction = NonNullable<TableBlock['data']['rowActions']>[number];
/** Gives a page table's rows what they open and what can be done with them (F1). */
const withRows = (block: Block, actions: RowAction[]): Block => (block.type === 'table' && actions.some((a) => a.link || a.actions?.length || a.notes) ? ({ ...block, data: { ...block.data, rowActions: actions } } as Block) : block);
/** What can be done with a whole page table at once (F2). */
const withList = (block: Block, actions: { label: string; ask: string }[]): Block => (block.type === 'table' && actions.length ? ({ ...block, data: { ...block.data, tableActions: actions.map((a) => ({ label: a.label, link: askLink(a.ask) })) } } as Block) : block);

const usd = (n: number) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }).format(n);
// "26 Oct 2026", the same as the freshness line under every block, never a raw "2026-10-26".
// Built by hand: en-GB writes "Sept".
/** A 24-hour time as a person reads it: "05:15" is "5:15 am". */
const clock = (hhmm: string) => hhmm.replace(/^(\d{1,2}):(\d{2})$/, (_, h: string, m: string) => `${Number(h) % 12 || 12}:${m} ${Number(h) < 12 ? 'am' : 'pm'}`);
const day = (iso: string) => {
  if (!/^\d{4}-\d{2}-\d{2}/.test(iso)) return iso;
  const d = new Date(`${iso.slice(0, 10)}T00:00:00Z`);
  return `${d.getUTCDate()} ${new Intl.DateTimeFormat('en-US', { month: 'short', timeZone: 'UTC' }).format(d)} ${d.getUTCFullYear()}`;
};
// "November 2026" from "2026-11".
const monthName = (ym: string) => (/^\d{4}-\d{2}$/.test(ym) ? new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${ym}-15T00:00:00Z`)) : ym);
// A state word as a figure: "Completed", not "completed".
const title = (w: string) => w.charAt(0).toUpperCase() + w.slice(1);
const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
const text = (field: string, headerName: string): ColumnSpec => ({ field, headerName, type: 'text' });

export function createAppViews(deps: ViewDeps) {
  const { pool, blockId, ctx } = deps;
  const openList = (items: ListBlock['data']['items']): Block => ({ id: blockId(), type: 'list', version: '1.0.0', title: 'Open', provenance: { agent: 'DI', operations: ['task.list'], sources: [] }, freshness: { kind: 'workflow_event' }, data: { items, layout: 'list' } }) as ListBlock;
  const table = (title: string, operation: string, columns: ColumnSpec[], rows: Record<string, string | number>[]): Block => ({ id: blockId(), type: 'table', version: '1.0.0', title, provenance: { agent: 'DI', operations: [operation], sources: [] }, freshness: { kind: 'workflow_event' }, data: { columns, rows, rowCount: rows.length } });
  /** A bar chart for a page's main breakdown, so each page opens on a picture as well as figures. */
  const bar = (title: string, operation: string, rows: [string, number][], unit: 'count' | 'currency' | 'percent', valueName: string, subtitle?: string): Block => ({ id: blockId(), type: 'chart', version: '2.0.0', title, ...(subtitle ? { subtitle } : {}), provenance: { agent: 'DI', operations: [operation], sources: [] }, freshness: { kind: 'workflow_event' }, data: { chartType: 'bar', dataset: { dimensions: [{ name: 'label', displayName: title, type: 'ordinal' }, { name: 'value', displayName: valueName, type: 'number' }], source: rows }, series: [{ name: valueName, encode: { x: 'label', y: 'value' } }], axes: { y: [{ unit }] }, legend: false } } as Block);
  /** Counts of items by a field, largest first. */
  const countBy = <T,>(items: T[], key: (t: T) => string): [string, number][] => [...items.reduce((m, t) => m.set(key(t), (m.get(key(t)) ?? 0) + 1), new Map<string, number>())].sort((a, b) => b[1] - a[1]);
  const operations = new OperationsService(pool);
  const issues = new IssueService(pool);
  const onboarding = new OnboardingService(pool);
  const logs = new DataLogService(pool);
  const retention = new RetentionService(pool);

  const calendarEvents = async () => {
    const service = new CalendarService({ onboarding: onboarding as never, issues: issues as never, retention: retention as never, meetings: deps.workspace ? new CalendarStore(pool) : null });
    // A branch manager sees the team's dated work in their branches; someone who sees every branch
    // (an executive) sees their own, or the whole institution's touch points would bury it.
    const team = deps.leads && !!ctx.purviewBranches?.length;
    const items = await service.events({ employeeId: team ? undefined : deps.employeeId, ownWorkOnly: !team, userId: deps.user.id || undefined, canUse: (s) => (s === 'retention' ? deps.retention : deps.modules.includes(s)), ctx });
    // The calendar runs on the work day, the day the latest build finished, like Tasks and Home.
    const asOf = (await onboarding.list({ overdueOnly: true }, ctx)).asOf;
    const today = await workToday(pool);
    const work = new Set(['Touch point', 'Issue due']);
    return { today, asOf, items: items.map((e) => ({ ...e, late: e.late || (work.has(e.kind) && e.date < today) })) };
  };

  const views: Record<AppViewId, () => Promise<AppView>> = {
    async calendar() {
      const { today, asOf, items } = await calendarEvents();
      const overdue = items.filter((e) => e.late);
      const inDays = (e: CalendarEvent, n: number) => e.date >= today && (Date.parse(e.date) - Date.parse(today)) / 86_400_000 <= n;
      const week = items.filter((e) => inDays(e, 7));
      const next = overdue[0] ?? week[0];
      return {
        title: 'Calendar',
        lede: `Your events, and dated work from your modules. Their status is from the last build, with data as of ${day(asOf)}. Ask DI to add, move or cancel an event.`,
        take: { headline: overdue.length ? `${count(overdue.length, 'item')} overdue. Start with ${next?.title}.` : next ? `Next up: ${next.title}, on ${day(next.date)}.` : 'Nothing is scheduled in the next few weeks.', action: { label: 'What’s due this week?', ask: 'What’s due this week?' } },
        tiles: [{ label: 'Overdue', value: String(overdue.length), tone: overdue.length ? 'danger' : 'neutral', ...(overdue.length ? { ask: 'What’s due this week?' } : {}) }, { label: 'Today', value: String(items.filter((e) => e.date === today).length) }, { label: 'Next 7 days', value: String(week.length) }],
        prompts: ['What’s due this week?', 'Show the calendar for the next two weeks', 'Block out an hour next Tuesday at 2 pm for planning'],
        notice: 'Events live in DI only. Syncing with Outlook or Google Calendar isn’t built.',
        events: items.map(({ date, kind, title, detail, late, ask }) => ({ date, kind, title, detail, late, ask })),
        today,
        blocks: [],
      };
    },
    async files() {
      // Only the folders this person can see; a file anywhere else isn't listed or counted.
      const folders = foldersFor(deps.modules);
      const uploads = deps.workspace ? await new FileStore(pool).list(deps.user.id, folders) : [];
      // The Recycle Bin: deleted uploads from the same folders, each one restored by asking DI.
      const bin = deps.workspace ? await new FileStore(pool).binned(deps.user.id, folders) : [];
      const all = [...uploads, ...FILE_LIBRARY.filter((f) => folders.includes(f.folder))].sort((a, b) => b.modified.localeCompare(a.modified));
      const newest = all[0];
      // Prompts about the person's own files and folders only: never a folder they can't see.
      const sample = all.find((f) => !f.fileId) ?? newest;
      const find = sample ? `Find ${sample.name.replace(/\.[a-z0-9]+$/i, '')}` : null;
      const prompts = [...(find ? [find] : []), ...(folders[0] ? [`Who can see the ${folders[0]} folder?`] : []), ...bin.slice(0, 3).map((f) => `Restore ${f.name}`)];
      return {
        title: 'Files',
        lede: 'Documents your institution keeps in DI, in the folders you can see.',
        take: { headline: newest ? `${count(all.length, 'file')} in ${count(folders.length, 'folder')}. The newest is ${newest.name}.` : 'There are no files in your folders yet.', ...(find ? { action: { label: 'Find a document', ask: find } } : {}) },
        tiles: [{ label: 'Files', value: String(all.length) }, { label: 'Uploaded', value: String(uploads.length) }, { label: 'Total size', value: `${(all.reduce((n, f) => n + f.sizeKb, 0) / 1024).toFixed(1)} MB` }],
        prompts,
        notice: deps.workspace ? 'Uploads aren’t virus scanned: scanning isn’t available yet. Only open files from people you trust. Sample documents are names only, with no content to download.' : 'Uploading isn’t set up in this environment. These are sample documents with no content.',
        files: all.map((f) => ({ name: f.name, folder: f.folder, type: f.type, sizeKb: f.sizeKb, owner: f.owner, modified: f.modified, ...(f.fileId ? { download: `/v1/files/${f.fileId}/content` } : {}) })),
        folders: deps.workspace ? folders : [],
        blocks: [table('Folders', 'files.folders', [text('folder', 'Folder'), { field: 'files', headerName: 'Files', type: 'count' }, text('access', 'Who can see it')], folders.map((folder) => ({ folder, files: all.filter((f) => f.folder === folder).length, access: FILE_FOLDERS[folder]! }))), ...(bin.length ? [table(`Recycle Bin (${bin.length})`, 'files.bin', [text('name', 'Name'), text('folder', 'Deleted from'), text('owner', 'Owner')], bin.map((f) => ({ name: f.name, folder: f.folder, owner: f.owner })))] : [])],
      };
    },
    async tables() {
      // Saved views and snapshots this person can open, and their own Recycle Bin. A tenant seeded
      // before the Tables slice has neither, so both read as empty.
      const svc = new TableService(pool, deps.person);
      const [saved, bin] = await Promise.all([svc.objects(deps.user.id).catch(() => []), svc.objects(deps.user.id, { status: 'Recycle Bin' }).catch(() => [])]);
      const label = (id: string) => svc.catalog.find((c) => c.id === id)?.label ?? id;
      const shared = (cls: string | null) => (!cls ? 'Only you' : cls === 'Everyone' ? 'Everyone' : `${cls} class`);
      const row = (o: (typeof saved)[number]) => ({ name: o.name, kind: o.kind === 'View' ? 'Saved view' : o.kind === 'Upload' ? 'Uploaded table' : 'Snapshot', table: o.kind === 'Upload' ? 'From a file' : label(o.tableId), rows: o.kind === 'View' ? 'Runs when opened' : o.rowCount.toLocaleString('en-US'), owner: o.ownerName, shared: shared(o.sharedClass), made: o.recycledOn ?? o.createdOn });
      const columns = [text('name', 'Name'), text('kind', 'Kind'), text('table', 'Table'), text('rows', 'Rows'), text('owner', 'Owner'), text('shared', 'Who can see it')];
      const views = saved.filter((o) => o.kind === 'View').length;
      return {
        title: 'Tables',
        lede: 'Curated tables from the nightly build, and the saved views and snapshots made from them.',
        take: { headline: saved.length ? `${count(saved.length, 'saved view, snapshot or uploaded table', 'saved views, snapshots and uploaded tables')} you can open${bin.length ? `, and ${count(bin.length, 'item')} in your Recycle Bin` : ''}.` : 'No saved views, snapshots or uploaded tables yet. Ask DI to snapshot a table, merge two into a saved view, or load a file on Integrations.', action: { label: 'Summarize Loan Accounts', ask: 'Profile the Loan Accounts table' } },
        tiles: [{ label: 'Curated tables', value: String(svc.catalog.length) }, { label: 'Saved views', value: String(views) }, { label: 'Snapshots', value: String(saved.filter((o) => o.kind === 'Snapshot').length) }, ...(saved.some((o) => o.kind === 'Upload') ? [{ label: 'Uploaded tables', value: String(saved.filter((o) => o.kind === 'Upload').length) }] : []), { label: 'Recycle Bin', value: String(bin.length) }],
        prompts: ['Which tables link to Loan Accounts?', 'Snapshot the Loan Accounts table', 'Show my saved views and snapshots', ...bin.slice(0, 3).map((o) => (o.kind === 'View' ? `Restore the ${o.name} view` : `Restore ${o.name}`))],
        notice: 'Curated tables come from the core system in each nightly build, so their rows can’t be added or edited here. Uploaded tables are your own data, loaded from a file on Integrations. Comparing two snapshots isn’t built yet.',
        links: saved.map((o) => ({ label: `Open ${o.name}`, to: `/tables/${o.kind === 'View' ? 'view' : o.kind === 'Upload' ? 'upload' : 'snapshot'}-${o.objId}` })),
        blocks: [...(saved.length ? [table('Saved views and snapshots', 'tables.objects', columns, saved.map(row))] : []), ...(bin.length ? [table(`Recycle Bin (${bin.length})`, 'tables.bin', [...columns.slice(0, 3), text('made', 'Deleted on')], bin.map(row))] : [])],
      };
    },
    // ---- Email notifications: my simulated outbox and preferences; counts across people for admins.
    async emails() {
      const outbox = new EmailOutbox(pool);
      const [mine, prefs] = await Promise.all([outbox.recent(deps.user.id, { limit: 50 }).catch(() => []), outbox.prefs(deps.user.id).catch(() => [])]);
      const admin = deps.modules.includes('admin');
      const counts = admin ? await outbox.deliveryCounts().catch(() => []) : [];
      const todayIso = new Date().toISOString().slice(0, 10);
      const today = mine.filter((e) => e.createdAt.slice(0, 10) === todayIso).length;
      const on = prefs.filter((p) => p.on);
      const when = (s: string) => new Date(s).toLocaleString('en-US', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' });
      return {
        title: 'Email notifications',
        lede: 'The emails DI sends you about your own work, and which kinds you get. Ask DI to change them.',
        take: { headline: mine.length ? `DI sent you ${count(mine.length, 'email')} lately${today ? `, ${today} today` : ''}. The latest: ${mine[0]!.subject.replace(/^DI: /, '')}.` : `DI hasn’t emailed you yet. You get ${on.length} of ${prefs.length} kinds.`, action: { label: 'What did DI send me today?', ask: 'What emails did DI send me today?' } },
        tiles: [{ label: 'Today', value: String(today) }, { label: 'In your outbox', value: String(mine.length), detail: 'Latest 50' }, { label: 'Kinds on', value: `${on.length} of ${prefs.length}` }, ...(admin ? [{ label: 'All emails', value: String(counts.reduce((n, c) => n + c.emails, 0)), detail: 'Everyone, counts only' }] : [])],
        prompts: ['What emails did DI send me today?', on.some((p) => p.kind === 'follow_up') ? 'Stop emailing me follow-up reminders' : 'Email me follow-up reminders', prefs.find((p) => p.kind === 'digest')?.on ? 'Stop the morning digest' : 'Send me a morning digest', ...(admin ? ['How many emails went out by kind?'] : [])],
        notice: 'Delivery is simulated in this demo: nothing leaves DI, and addresses are fictional. Emails carry a name and a link, never account numbers. DI never emails other people on your behalf.',
        blocks: [
          // Each kind switches on or off where it's listed: the switch is a request to DI, which records the change.
          { ...openList(prefs.map((p) => ({ id: `ntf_${p.label}`, title: p.label, subtitle: p.changed ? 'Set by you' : 'Default', badge: { label: p.on ? 'On' : 'Off', tone: p.on ? ('success' as const) : ('neutral' as const) }, actions: [{ label: p.on ? 'Turn off' : 'Turn on', link: `/c/new?q=${encodeURIComponent(`${p.on ? 'Stop' : 'Start'} emailing me ${p.label.toLowerCase().replace(/ \(digest\)$/, ' digest')}`)}` }] }))), title: 'My email notifications' } as Block,
          ...(mine.length ? [table('My outbox, latest 50', 'ntf.outbox', [text('when', 'When'), text('kind', 'Kind'), text('subject', 'Subject'), text('to', 'To'), text('status', 'Status')], mine.map((e) => ({ when: when(e.createdAt), kind: prefs.find((p) => p.kind === e.kind)?.label ?? e.kind, subject: e.subject, to: e.toAddress, status: e.status })))] : []),
          ...(admin ? [table('Delivery by kind, everyone', 'ntf.delivery', [text('kind', 'Kind'), { field: 'emails', headerName: 'Emails', type: 'count' }, { field: 'people', headerName: 'People', type: 'count' }, text('latest', 'Latest')], counts.map((c) => ({ kind: c.label, emails: c.emails, people: c.people, latest: c.latest ? when(c.latest) : '—' })))] : []),
        ],
      };
    },
    async queries() {
      return {
        title: 'Queries',
        lede: 'Run read-only SQL over curated tables. Up to 500 rows.',
        take: { headline: `${count(SAVED_QUERIES.length, 'saved query', 'saved queries')} ready to run. For most questions, asking DI is quicker.`, action: { label: 'Ask: loan growth by branch', ask: 'Show loan growth by branch for Q3 vs Q2' } },
        tiles: [],
        prompts: [],
        blocks: [],
        saved: SAVED_QUERIES,
      };
    },
    async users() {
      const all = await operations.users();
      const locked = all.filter((u) => u.status === 'Locked');
      const classes = new Set(all.map((u) => u.userClass));
      // Names two or more people share. The user ID tells them apart, so DI says so rather than leave it to a guess.
      const seen = new Map<string, number>();
      for (const u of all) seen.set(u.name.toLowerCase(), (seen.get(u.name.toLowerCase()) ?? 0) + 1);
      const shared = [...seen].filter(([, n]) => n > 1).map(([name]) => all.find((u) => u.name.toLowerCase() === name)!.name);
      const id = (userId: string) => userId.replace(/^(user|emp):/, '');
      return {
        title: 'Users',
        lede: 'Everyone with DI access, their class and their purview. Ask DI to add, change or offboard someone; access changes need a second approver.',
        take: {
          headline: `${count(all.length, 'user')} in ${count(classes.size, 'class', 'classes')}${locked.length ? `, ${locked.length} locked` : ', none locked'}.${shared.length ? ` ${shared.map((n) => `“${n}”`).join(' and ')} ${shared.length === 1 ? 'is' : 'are'} shared by more than one person, so check the user ID before you change one.` : ''}`,
          action: { label: 'Remove Sofia Ruiz’s access', ask: 'Sofia Ruiz has left the credit union. Remove her access' },
        },
        tiles: [{ label: 'Users', value: String(all.length) }, { label: 'Classes', value: String(classes.size) }, { label: 'Locked', value: String(locked.length), tone: locked.length ? 'danger' : 'neutral' }],
        prompts: ['Why can’t Tom Walsh see the Westport referrals?', 'Change Ana Ruiz at Westport to the Manager class', 'Who hasn’t signed in for 90 days?', 'Create a user for Maria Gomez as a Westport MSR'],
        blocks: [table('Users', 'iam.user.list', [text('name', 'Name'), text('userId', 'User ID'), text('userClass', 'Class'), text('branch', 'Branch'), text('status', 'Status')], [...locked, ...all.filter((u) => u.status !== 'Locked')].map((u) => ({ name: u.name, userId: id(u.userId), userClass: u.userClass, branch: u.branch ?? 'All branches', status: u.status })))],
      };
    },
    async admin() {
      const build = await operations.build();
      const checks = await operations.checks(false);
      const late = build.uploads.filter((u) => u.late);
      const governance = deps.modules.includes('ai-admin') ? new GovernanceService(pool) : null;
      const month = await governance?.latestMonth().catch(() => null);
      const usage = governance && month ? await governance.usage(month, 'agent') : null;
      return {
        title: 'Admin',
        lede: `Platform health. Data as of ${day(build.asOf)}.`,
        take: { headline: `${build.stale ? `No new build for ${build.ageDays} days. The latest finished ${day(build.finishedOn)}, with data as of ${day(build.asOf)}.` : `The ${day(build.asOf)} build ${build.state}.`} ${checks.failed ? `${count(checks.failed, 'check')} failed` : 'All checks passed'}${late.length ? `, and ${late[0]!.source} arrived late` : ''}.`, action: { label: 'Which checks failed?', ask: 'Which checks failed?' } },
        tiles: [build.stale ? { label: 'Since the last build', value: `${build.ageDays} days`, detail: `Finished ${day(build.finishedOn)}`, tone: 'danger' as const } : { label: 'Build', value: title(build.state), detail: day(build.asOf) }, { label: 'Checks failed', value: `${checks.failed} of ${checks.total}`, tone: checks.failed ? 'danger' : 'neutral' }, { label: 'Late uploads', value: String(late.length), tone: late.length ? 'warning' : 'neutral' }, ...(usage ? [{ label: 'AI cost', value: `$${usage.totals.cost.toFixed(2)}`, detail: monthName(month!) } satisfies AppTile] : [])],
        prompts: ['Which checks failed?', 'Show AI cost by agent for October', 'Show the negative feedback'],
        // Admin shows only what needs someone; Integrations and Data Quality hold the full lists.
        notice: late.length || checks.failed ? undefined : 'Nothing needs you: every source arrived on time and every check passed.',
        links: [{ label: 'Every source on Integrations', to: '/integrations' }, { label: 'Every check on Data Quality', to: '/dq' }],
        blocks: [
          ...(late.length ? [table('Late uploads', 'build.state.get', [text('source', 'Source'), text('dueBy', 'Due by'), text('arrived', 'Arrived')], late.map((u) => ({ source: u.source, dueBy: u.dueBy, arrived: u.arrived })))] : []),
          ...(checks.failed ? [table('Failed checks', 'dq.status_report', [text('name', 'Check'), text('result', 'Result'), text('domain', 'Domain')], checks.items.filter((c) => !c.passed).map((c) => ({ domain: c.domain, name: c.name, result: `Failed, ${c.rowsFailed.toLocaleString('en-US')} rows` })))] : []),
        ],
      };
    },
    async datalogs() {
      const { items } = await logs.list({}, ctx);
      const open = items.filter((l) => !['Approved', 'Posted', 'Closed'].includes(l.status));
      const byStatus = new Map<string, number>();
      for (const l of items) byStatus.set(l.status, (byStatus.get(l.status) ?? 0) + 1);
      const waiting = byStatus.get('Submitted') ?? 0;
      return {
        title: 'Data Logs',
        lede: 'Manual entries, with their approval state.',
        take: { headline: waiting ? `${count(waiting, 'log')} waiting for approval.` : 'No logs are waiting for approval.', action: { label: 'Show what’s waiting', ask: 'Show the data logs waiting for approval' } },
        tiles: [...byStatus].slice(0, 4).map(([label, n]) => ({ label, value: String(n) })),
        prompts: ['Show the data logs waiting for approval', 'Show my returned data logs'],
        blocks: [table('Data logs', 'datalog.list', [text('id', 'Log'), text('type', 'Type'), text('title', 'Title'), { field: 'amount', headerName: 'Amount', type: 'currency' }, text('branch', 'Branch'), text('status', 'Status'), text('by', 'Created by')], (open.length ? open : items).slice(0, 100).map((l) => ({ id: `#${l.logId}`, type: l.type, title: l.title, amount: l.amount ?? 0, branch: l.branch, status: l.status, by: l.createdName })))],
      };
    },
    async seg() {
      const list = await new SegService(pool).companies();
      const top = list[0];
      return {
        title: 'SEG Management',
        lede: 'Select employee groups and their progress.',
        take: { headline: top ? `${top.name} added the most members, with ${top.newMembers} new.` : 'No SEGs are set up.', action: { label: 'Prepare for Albany Medical', ask: 'Prepare me for my SEG meeting with Albany Medical' } },
        tiles: [{ label: 'Companies', value: String(list.length) }, { label: 'SEG members', value: list.reduce((n, c) => n + c.members, 0).toLocaleString('en-US') }, { label: 'New members', value: String(list.reduce((n, c) => n + c.newMembers, 0)) }, { label: 'Loans', value: usd(list.reduce((n, c) => n + c.loans, 0)) }],
        prompts: ['Which SEGs had the most new members?', 'Prepare me for my SEG meeting with Albany Medical'],
        blocks: [table('SEG companies', 'seg.performance', [text('name', 'Company'), text('stage', 'Stage'), { field: 'members', headerName: 'Members', type: 'count' }, { field: 'newMembers', headerName: 'New', type: 'count' }, { field: 'loans', headerName: 'Loans', type: 'currency' }, { field: 'deposits', headerName: 'Deposits', type: 'currency' }], list.map(({ name, stage, members, newMembers, loans, deposits }) => ({ name, stage, members, newMembers, loans, deposits })))],
      };
    },
    async delinquency() {
      const svc = new DelinquencyService(pool);
      const scope = { purviewBranches: ctx.purviewBranches };
      const [g, trend, r, vint, seg, loans, losses] = await Promise.all([svc.aging(scope), svc.trend(scope), svc.rolls(scope), svc.vintages(scope), svc.segments(scope), svc.loans({ ...scope, minDays: 60, limit: 15 }), svc.losses()]);
      const p2 = (n: number) => `${n.toFixed(2)}%`;
      const p1 = (n: number) => `${n.toFixed(1)}%`;
      const prev = trend[trend.length - 2];
      const moved = prev ? Math.round((g.ratio60 - prev.ratio60) * 100) : 0;
      const yearAgo = trend[0]!;
      const roll = (name: string) => r.series.find((x) => x.name === name)!.rates;
      const c30 = roll('Current to 30');
      const r3060 = roll('30 to 60');
      const worst = seg[0];
      const scopeWord = ctx.purviewBranches?.length === 1 ? ctx.purviewBranches[0] : null;
      // Every row leads somewhere (F1, D3): a category or segment to its loans, a loan to the member's record,
      // and late loans to the collections team.
      const collect = deps.modules.includes('collections');
      const assign = (q: string) => (collect ? [{ label: 'Assign to collections', link: askLink(q) }] : []);
      const memberRow = (l: { loanId: number; partyId: number }): RowAction => ({ ...(deps.memberLink && deps.modules.includes('records-members') ? { link: deps.memberLink(l.partyId) } : {}), ...(collect ? { actions: assign(`Assign loan ${l.loanId} to collections`) } : {}) });
      // 30+ and 60+ by month, the trend credit committees read first.
      const trendChart = {
        id: blockId(), type: 'chart', version: '2.0.0', title: '30+ and 60+ delinquency by month', subtitle: `Share of loan balances past due at each month-end${scopeWord ? `, ${scopeWord}` : ''}.`,
        provenance: { agent: 'DI', operations: ['dq.trend'], sources: [] }, freshness: { kind: 'workflow_event' },
        data: { chartType: 'line', dataset: { dimensions: [{ name: 'label', displayName: 'Month', type: 'ordinal' }, { name: 'r30', displayName: '30+ days', type: 'number' }, { name: 'r60', displayName: '60+ days', type: 'number' }], source: trend.map((x) => [x.label, Math.round(x.ratio30 * 100) / 100, Math.round(x.ratio60 * 100) / 100]) }, series: [{ name: '30+ days', encode: { x: 'label', y: 'r30' } }, { name: '60+ days', encode: { x: 'label', y: 'r60' } }], axes: { y: [{ unit: 'percent' }] }, legend: true },
      } as Block;
      return {
        title: `Delinquency${scopeWord ? ` · ${scopeWord}` : ''}`,
        lede: `Aging, roll rates, vintages and the loans to work, from the month-end delinquency history (latest ${g.label}). 60 days and over is reportable delinquency on the 5300.`,
        take: {
          headline: `60+ delinquency is ${p2(g.ratio60)} at ${g.label}, ${moved > 0 ? `up ${moved} bp` : moved < 0 ? `down ${-moved} bp` : 'flat'} on the month and ${g.ratio60 >= yearAgo.ratio60 ? 'up' : 'down'} from ${p2(yearAgo.ratio60)} a year ago. ${p2(c30[c30.length - 1]!.rate)} of current balances rolled to 30 days, and ${p1(r3060[r3060.length - 1]!.rate)} of 30-day balances to 60.${worst ? ` The worst segment is ${worst.category} at ${worst.branch}, ${p2(worst.ratio60)}.` : ''}`,
          // The next step is the action when there is one (F3): the worst segment's loans to the collections team.
          action: collect && worst ? { label: 'Assign the worst segment’s loans', ask: `Assign the 60+ ${worst.category} loans at ${worst.branch} to collections` } : { label: 'What are our roll rates?', ask: 'What are our roll rates?' },
        },
        tiles: [
          { label: '60+ delinquency', value: p2(g.ratio60), detail: `${moved >= 0 ? '+' : ''}${moved} bp on the month`, tone: moved > 0 ? 'warning' : 'neutral' },
          { label: '30+ delinquency', value: p2(g.ratio30) },
          { label: 'Current to 30, monthly', value: p2(c30[c30.length - 1]!.rate) },
          ...(losses ? [{ label: 'Net charge-offs to average loans', value: p2(losses.ncoRatio), detail: 'annualized' }, { label: 'Allowance coverage of 60+', value: losses.coverage !== null ? `${losses.coverage.toFixed(2)}×` : '–' }] : []),
        ],
        prompts: ['What are our roll rates?', 'Is our 60+ delinquency new loans or older ones?', 'Who makes our below-prime loans?', 'Which branches and products are worst?'],
        blocks: [
          trendChart,
          table(`Aging at ${g.label}`, 'dq.aging', [text('bucket', 'Days past due'), { field: 'balance', headerName: 'Balance', type: 'currency' }, { field: 'count', headerName: 'Loans', type: 'number' }, text('pct', 'Share of loans')], g.buckets.map((b) => ({ bucket: b.bucket, balance: Math.round(b.balance), count: b.count, pct: p2(b.pct) }))),
          withRows(
            table('Loan categories by days past due', 'dq.aging.category', [text('category', 'Category'), ...DQ_BUCKETS.slice(1).map((b) => ({ field: b, headerName: b, type: 'currency' as const })), text('r30', '30+'), text('r60', '60+')], g.categories.map((c) => ({ category: c.category, ...Object.fromEntries(DQ_BUCKETS.slice(1).map((b) => [b, Math.round(c.by[b] ?? 0)])), r30: p2(c.ratio30), r60: p2(c.ratio60) }))),
            g.categories.map((c) => ({ link: askLink(`Show the largest delinquent ${c.category} loans`), ...(c.ratio60 > 0 && collect ? { actions: assign(`Assign the 60+ ${c.category} loans to collections`) } : {}) })),
          ),
          table(`Roll rates, ${r.label}: where last month’s balances went`, 'dq.rolls.matrix', [text('from', 'Last month'), ...[...DQ_BUCKETS, 'Charged off'].map((b) => text(b, b))], r.matrix.map((row) => ({ from: row.from, ...Object.fromEntries(Object.entries(row.to).map(([k, v]) => [k, v ? p1(v) : '–'])) }))),
          table('Forward rolls by month', 'dq.rolls.series', [text('name', 'Roll'), ...c30.map((x) => text(x.month, x.label))], [...r.series.map((x) => ({ name: x.name, ...Object.fromEntries(x.rates.map((y) => [y.month, p2(y.rate)])) })), { name: '30-day cure', ...Object.fromEntries(r.cure.map((y, i) => [c30[i]!.month, p1(y.rate)])) }]),
          withRows(
            table('Highest 60+ by branch and product', 'dq.segments', [text('branch', 'Branch'), text('category', 'Category'), { field: 'balance', headerName: 'Balance', type: 'currency' }, text('r60', '60+'), text('change', 'Change, 3 months')], seg.map((x) => ({ branch: x.branch, category: x.category, balance: Math.round(x.balance), r60: p2(x.ratio60), change: `${x.changeBp > 0 ? '+' : x.changeBp < 0 ? '−' : ''}${Math.abs(x.changeBp)} bp` }))),
            seg.map((x) => ({ link: askLink(`Show the largest delinquent ${x.category} loans at ${x.branch}`), ...(collect ? { actions: assign(`Assign the 60+ ${x.category} loans at ${x.branch} to collections`) } : {}) })),
          ),
          table('Delinquency by vintage', 'dq.vintages', [text('vintage', 'Year opened'), { field: 'balance', headerName: 'Balance', type: 'currency' }, { field: 'loans', headerName: 'Loans', type: 'number' }, text('r30', '30+'), text('r60', '60+')], [...vint].filter((x) => x.balance > 0).reverse().slice(0, 12).map((x) => ({ vintage: String(x.vintage), balance: Math.round(x.balance), loans: x.loans, r30: p2(x.ratio30), r60: p2(x.ratio60) }))),
          withList(
            withRows(
              table('Largest loans 60+ days past due', 'dq.loans', [text('name', deps.person === 'customer' ? 'Customer' : 'Member'), text('member', 'Number'), text('category', 'Category'), text('branch', 'Branch'), { field: 'balance', headerName: 'Balance', type: 'currency' }, { field: 'days', headerName: 'Days past due', type: 'number' }, text('bucket', 'Bucket'), text('channel', 'Channel')], loans.map((l) => ({ name: l.name, member: `…${l.last4}`, category: l.category, branch: l.branch, balance: Math.round(l.balance), days: l.days, bucket: l.bucket, channel: l.channel }))),
              loans.map(memberRow),
            ),
            collect && loans.length ? [{ label: 'Assign all 60+ loans to collections', ask: `Assign the 60+ loans${scopeWord ? ` at ${scopeWord}` : ''} to collections` }] : [],
          ),
        ],
      };
    },
    async membership() {
      const svc = new MembershipService(pool);
      const scope = { purviewBranches: ctx.purviewBranches };
      const [g, bs, x, p, nm] = await Promise.all([svc.growth(scope), svc.branches(scope), svc.exits(scope), svc.penetration(scope), svc.newMembers(scope)]);
      const who = deps.person === 'customer' ? 'customers' : 'members';
      const Who = deps.person === 'customer' ? 'Customers' : 'Members';
      const p1 = (n: number) => `${n.toFixed(1)}%`;
      const n0 = (n: number) => Math.round(n).toLocaleString('en-US');
      const scopeWord = ctx.purviewBranches?.length === 1 ? ctx.purviewBranches[0] : null;
      const [lo, hi] = MEMBERSHIP_BENCHMARKS.attritionPct;
      const youngest = p.ages[0];
      const peak = [...p.ages].sort((a, b) => b.productsPerMember - a.productsPerMember)[0];
      const flows = {
        id: blockId(), type: 'chart', version: '2.0.0', title: `Joined and left by month`, subtitle: `${Who} who joined and ${who} whose ${deps.person === 'customer' ? 'relationships' : 'memberships'} closed, each month${scopeWord ? `, ${scopeWord}` : ''}.`,
        provenance: { agent: 'DI', operations: ['mem.growth'], sources: [] }, freshness: { kind: 'workflow_event' },
        data: { chartType: 'bar', dataset: { dimensions: [{ name: 'label', displayName: 'Month', type: 'ordinal' }, { name: 'joined', displayName: 'Joined', type: 'number' }, { name: 'left', displayName: 'Left', type: 'number' }], source: g.months.slice(-12).map((m) => [m.label, m.joined, m.left]) }, series: [{ name: 'Joined', encode: { x: 'label', y: 'joined' } }, { name: 'Left', encode: { x: 'label', y: 'left' } }], axes: { y: [{ unit: 'count' }] }, legend: true },
        a11y: { summary: `Bar chart of ${who} joining and leaving each month: ${n0(g.joined)} joined and ${n0(g.left)} left over twelve months.` },
      } as Block;
      const depthChart = {
        id: blockId(), type: 'chart', version: '2.0.0', title: 'Penetration by age band', subtitle: `Share of ${who} in each age band with checking, a loan and direct deposit, at ${p.label}.`,
        provenance: { agent: 'DI', operations: ['mem.penetration.age'], sources: [] }, freshness: { kind: 'workflow_event' },
        data: { chartType: 'bar', dataset: { dimensions: [{ name: 'band', displayName: 'Age', type: 'ordinal' }, { name: 'c', displayName: 'Checking', type: 'number' }, { name: 'l', displayName: 'A loan', type: 'number' }, { name: 'd', displayName: 'Direct deposit', type: 'number' }], source: p.ages.map((a) => [a.band, Math.round(a.checking * 10) / 10, Math.round(a.loan * 10) / 10, Math.round(a.directDeposit * 10) / 10]) }, series: [{ name: 'Checking', encode: { x: 'band', y: 'c' } }, { name: 'A loan', encode: { x: 'band', y: 'l' } }, { name: 'Direct deposit', encode: { x: 'band', y: 'd' } }], axes: { y: [{ unit: 'percent' }] }, legend: true },
        a11y: { summary: `Bar chart of penetration by age band; ${youngest ? `${p1(youngest.loan)} of ${youngest.band} have a loan` : ''}.` },
      } as Block;
      const depthCols: ColumnSpec[] = [{ field: 'members', headerName: Who, type: 'count' }, text('checking', 'Checking'), text('loan', 'A loan'), text('dd', 'Direct deposit'), text('digital', 'Digital, active'), text('ppm', 'Products each')];
      const depthRow = (d: { members: number; checking: number; loan: number; directDeposit: number; digital: number; productsPerMember: number }) => ({ members: d.members, checking: p1(d.checking), loan: p1(d.loan), dd: p1(d.directDeposit), digital: p1(d.digital), ppm: d.productsPerMember.toFixed(2) });
      return {
        title: `${deps.person === 'customer' ? 'Customer' : 'Membership'} growth & penetration${scopeWord ? ` · ${scopeWord}` : ''}`,
        lede: `Who joined, who left and why, and how deep ${deps.person === 'customer' ? 'customer' : 'member'} relationships are, from the month-end ${deps.person === 'customer' ? 'customer' : 'member'} history and the core’s ${deps.person === 'customer' ? 'closed-relationship' : 'closed-membership'} extract (latest ${g.latest.label}).`,
        take: {
          headline: `${Who} grew ${p1(g.netGrowthPct)} over the year to ${n0(g.members)}: ${n0(g.joined)} joined and ${n0(g.left)} left, an attrition rate of ${p1(g.attritionPct)}${g.attritionPct >= lo && g.attritionPct <= hi ? `, within the usual ${lo}–${hi}%` : ''}. ${p1(x.firstYearPct)} of those who left had joined within a year. ${youngest && peak ? `${who[0]!.toUpperCase()}${who.slice(1)} aged ${youngest.band} hold ${youngest.productsPerMember.toFixed(2)} products against ${peak.productsPerMember.toFixed(2)} at ${peak.band}.` : ''}`,
          // The next step is keeping people (D6, F3): follow-ups for those the model says may leave next.
          action: deps.modules.includes('predictive') ? { label: 'Follow up with those at risk', ask: `Find ${who} at risk of leaving and draft follow-ups` } : { label: `Why are ${who} leaving?`, ask: `Why are ${who} leaving?` },
        },
        tiles: [
          { label: `Net ${deps.person === 'customer' ? 'customer' : 'member'} growth, 12 months`, value: p1(g.netGrowthPct), detail: `${g.net >= 0 ? '+' : '−'}${n0(Math.abs(g.net))} ${who}` },
          { label: 'Attrition rate', value: p1(g.attritionPct), detail: `typical ${lo}–${hi}%`, tone: g.attritionPct > hi ? 'warning' : 'neutral' },
          { label: `${Who} with checking`, value: p1(p.now.checking) },
          { label: `${Who} with a loan`, value: p1(p.now.loan) },
          { label: `Products per ${deps.person === 'customer' ? 'customer' : 'member'}`, value: p.now.productsPerMember.toFixed(2), detail: p.yearAgo ? `${p.yearAgo.productsPerMember.toFixed(2)} a year ago` : undefined },
        ],
        prompts: [`Why are ${who} leaving?`, `Are new ${who} staying?`, 'Show penetration by age band', 'Which branches are growing?'],
        blocks: [
          flows,
          withRows(table(`Joins, exits and ${who} by month`, 'mem.growth', [text('month', 'Month'), { field: 'joined', headerName: 'Joined', type: 'count' }, { field: 'left', headerName: 'Left', type: 'count' }, { field: 'net', headerName: 'Net', type: 'count' }, { field: 'members', headerName: Who, type: 'count' }], g.months.slice(-12).map((m) => ({ month: m.label, joined: m.joined, left: m.left, net: m.net, members: m.members }))), g.months.slice(-12).map((m) => ({ link: askLink(`Show membership changes in ${m.label}`) }))),
          withRows(table(`Why ${who} left, last 12 months`, 'mem.exits', [text('reason', 'Reason recorded at closing'), { field: 'count', headerName: Who, type: 'count' }, text('pct', 'Share')], x.reasons.map((r) => ({ reason: r.reason, count: r.count, pct: p1(r.pct) }))), x.reasons.map((r) => ({ link: askLink(`Show members who left: ${r.reason.toLowerCase()}`) }))),
          ...(bs.length > 1 ? [withRows(table('By branch, last 12 months', 'mem.branches', [text('branch', 'Branch'), { field: 'members', headerName: Who, type: 'count' }, { field: 'joined', headerName: 'Joined', type: 'count' }, { field: 'left', headerName: 'Left', type: 'count' }, text('growth', 'Net growth'), text('attrition', 'Attrition')], bs.map((b) => ({ branch: b.branch, members: b.members, joined: b.joined, left: b.left, growth: p1(b.netGrowthPct), attrition: p1(b.attritionPct) }))), bs.map((b) => ({ link: askLink(`Show membership at ${b.branch}`) })))] : []),
          depthChart,
          withRows(table('Penetration by age band', 'mem.penetration.age', [text('band', 'Age'), ...depthCols], p.ages.map((a) => ({ band: a.band, ...depthRow(a) }))), p.ages.map((a) => ({ link: askLink(`Show members aged ${a.band} by branch`) }))),
          ...(p.branches.length > 1 ? [withRows(table('Penetration by branch', 'mem.penetration.branch', [text('branch', 'Branch'), ...depthCols], p.branches.map((b) => ({ branch: b.branch, ...depthRow(b) }))), p.branches.map((b) => ({ link: askLink(`Show membership at ${b.branch}`) })))] : []),
          withRows(table(`New ${who}, last 12 months`, 'mem.new', [text('item', 'Measure'), text('value', `New ${who}`), text('all', `All ${who}`)], [
            { item: 'Have checking', value: p1(nm.checking), all: p1(p.now.checking) },
            { item: 'Have a loan', value: p1(nm.loan), all: p1(p.now.loan) },
            { item: `Products per ${deps.person === 'customer' ? 'customer' : 'member'}`, value: nm.productsPerMember.toFixed(2), all: p.now.productsPerMember.toFixed(2) },
            { item: 'Already left', value: `${n0(nm.left)} of ${n0(nm.joined)}`, all: '—' },
          ]), [0, 1, 2, 3].map(() => ({ link: askLink('Are new members staying?') }))),
        ],
      };
    },
    async liquidity() {
      const a = await new LiquidityService(pool, deps.person === 'customer' ? 'bank' : 'credit_union').analysis();
      const m = (n: number) => (Math.abs(n) >= 1e9 ? `$${(n / 1e9).toFixed(2)}B` : `$${(n / 1e6).toFixed(1)}M`);
      const p1 = (n: number) => `${n.toFixed(1)}%`;
      const la = a.ratios[0]!;
      const s20 = a.stress.find((x) => x.pct === 20)!;
      const s30 = a.stress.find((x) => x.pct === 30)!;
      const fhlb = a.capacity[0]!;
      const asOf = new Date(`${a.asOf}T00:00:00Z`).toLocaleDateString('en-US', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
      const view: AppView = {
        title: 'Liquidity',
        lede: `Liquidity ratios, the cash-flow ladder, borrowing capacity and survival under share runoff, from the balances as of ${asOf}. Capacity is DI’s estimate at typical lendable values; the FHLB’s and the Reserve Bank’s collateral rules set the real figures.`,
        take: {
          headline: `Available liquidity is ${m(a.available)}, ${p1(a.availableToShares)} of shares: ${m(a.liquid)} on the balance sheet and ${m(a.contingent)} of borrowing capacity. ${la.value < a.policy.liquidToAssetsMinPct ? `Liquid assets are ${pctAgainst(la.value, a.policy.liquidToAssetsMinPct)} of total assets, just below the ${a.policy.liquidToAssetsMinPct}% policy.` : `Liquid assets are ${p1(la.value)} of total assets, within policy.`} A 30% share run within 30 days would be covered ${s30.coverage.toFixed(1)} times.`,
          // Close to the liquid-assets minimum, the next step is the early warning (E2): when it would cross, and the draw that holds it.
          action: la.value < a.policy.liquidToAssetsMinPct * 1.2 ? { label: 'When could it fall below policy?', ask: 'When could liquid assets fall below policy?' } : { label: 'How much could we borrow tomorrow?', ask: 'How much could we borrow tomorrow?' },
        },
        tiles: [
          { label: 'Liquid assets to total assets', value: pctAgainst(la.value, a.policy.liquidToAssetsMinPct), detail: `policy ${a.policy.liquidToAssetsMinPct}%+`, tone: la.value < a.policy.liquidToAssetsMinPct ? 'warning' : 'neutral' },
          { label: 'Available liquidity to shares', value: p1(a.availableToShares), detail: `policy ${a.policy.availableToSharesMinPct}%+` },
          { label: 'FHLB capacity available', value: m(fhlb.available), detail: `${m(fhlb.used)} drawn` },
          { label: '20% share run, covered', value: `${s20.coverage.toFixed(1)}×`, detail: `${s20.days} days` },
          { label: 'Loan-to-share', value: p1(a.ratios[2]!.value) },
        ],
        prompts: ['How much could we borrow tomorrow?', 'Can we survive a 30% deposit run?', 'Show the cash-flow ladder', 'What assumptions does the liquidity view use?'],
        blocks: [
          table('Liquidity ratios', 'liq.ratios', [text('name', 'Ratio'), text('value', 'Value'), text('note', 'What it shows')], a.ratios.map((r) => ({ name: r.name, value: r.limit ? pctAgainst(r.value, r.limit) : p1(r.value), note: r.note }))),
          bar('Cash-flow ladder: cumulative position from cash', 'liq.ladder.chart', a.ladder.map((l) => [l.label, Math.round(l.cumulative)] as [string, number]), 'currency', 'Cumulative position', 'Inflows from loan payments and maturing investments, less share runoff, certificates that don’t renew and borrowings.'),
          table('Cash-flow ladder', 'liq.ladder', [text('band', 'Band'), { field: 'inflows', headerName: 'Inflows', type: 'currency' }, { field: 'outflows', headerName: 'Outflows', type: 'currency' }, { field: 'net', headerName: 'Net', type: 'currency' }, { field: 'cumulative', headerName: 'Cumulative, from cash', type: 'currency' }], a.ladder.map((l) => ({ band: l.label, inflows: Math.round(l.inflows), outflows: Math.round(l.outflows), net: Math.round(l.net), cumulative: Math.round(l.cumulative) }))),
          table('Borrowing capacity', 'liq.capacity', [text('source', 'Source'), text('collateral', 'Collateral'), { field: 'value', headerName: 'Collateral value', type: 'currency' }, { field: 'lendable', headerName: 'Lendable value', type: 'currency' }, { field: 'used', headerName: 'Used', type: 'currency' }, { field: 'available', headerName: 'Available', type: 'currency' }], [...a.capacity.map((c) => ({ source: c.source, collateral: c.collateral, value: Math.round(c.collateralValue), lendable: Math.round(c.lendable), used: Math.round(c.used), available: Math.round(c.available) })), ...(a.clf ? [{ source: 'Central Liquidity Facility', collateral: a.clf, value: 0, lendable: 0, used: 0, available: 0 }] : [])]),
          table('Share runoff within 30 days', 'liq.stress', [text('pct', 'Runoff'), { field: 'runoff', headerName: 'Shares leaving', type: 'currency' }, { field: 'available', headerName: 'Available liquidity', type: 'currency' }, text('coverage', 'Coverage'), { field: 'days', headerName: 'Days covered', type: 'number' }, text('draw', 'Drawn from, in order')], a.stress.map((x) => ({ pct: `${x.pct}%`, runoff: Math.round(x.runoff), available: Math.round(x.available), coverage: `${x.coverage.toFixed(2)}×`, days: x.days, draw: x.used.map((u) => `${u.name} ${m(u.amount)}`).join('; ') }))),
          table('Assumptions', 'liq.assumptions', [text('item', 'Assumption'), text('detail', 'What DI uses')], a.assumptions.map(([item, detail]) => ({ item, detail }))),
        ],
      };
      // A bank's board asks the post-SVB question first: 30 days of withdrawals without selling at a loss.
      const f = deps.person === 'customer' ? await new FundingRiskService(pool).analysis().catch(() => null) : null;
      const ltd = f ? await new FundingRiskService(pool).loanToDeposit().catch(() => null) : null;
      const dep = f ? await new FundingRiskService(pool).deposits().catch(() => null) : null;
      const sec = f ? await new FundingRiskService(pool).securities().catch(() => null) : null;
      if (f) {
        const [u, sev] = f.scenarios;
        view.take = {
          headline: `${f.scenarios.every((x) => x.covered) ? 'The bank could survive 30 days of withdrawals without selling at a loss' : 'Not every run can be met without selling at a loss'}: a run on ${u!.uninsuredPct}% of uninsured deposits (${m(u!.runoff)}) is met from ${m(f.lossFreeTotal)} of loss-free sources${sev!.covered ? ', and so is a severe, SVB-like one' : ''}. Unrealized securities losses are ${m(f.unrealized.total)}, ${p1(f.capital.lossToTier1Pct)} of tier 1. Estimated LCR ${f.lcr.pct.toFixed(0)}%, NSFR ${f.nsfr.pct.toFixed(0)}%.`,
          action: { label: 'Can we survive 30 days?', ask: 'Can we survive 30 days of withdrawals without selling assets at a loss?' },
        };
        view.tiles = [
          { label: 'LCR, estimated', value: `${f.lcr.pct.toFixed(0)}%`, detail: 'Minimum 100%', tone: f.lcr.pct < 100 ? 'danger' : 'neutral' },
          { label: 'NSFR, estimated', value: `${f.nsfr.pct.toFixed(0)}%`, detail: 'Minimum 100%', tone: f.nsfr.pct < 100 ? 'danger' : 'neutral' },
          { label: 'Uninsured deposits', value: p1(f.uninsuredPct), detail: m(f.uninsured), ...(f.uninsuredPct >= 40 ? { tone: 'warning' as const } : {}) },
          { label: 'Unrealized losses to tier 1', value: p1(f.capital.lossToTier1Pct), detail: m(f.unrealized.total), ...(f.capital.lossToTier1Pct >= 25 ? { tone: 'warning' as const } : {}), ask: 'What are our unrealized losses?' },
          ...(ltd ? [{ label: 'Loan-to-deposit', value: p1(ltd.pct), detail: `Band ${ltd.band.low}–${ltd.band.high}% · wholesale ${m(ltd.wholesale)}`, ...(ltd.band.zone !== 'healthy' ? { tone: 'warning' as const } : {}), ask: 'Is our loan-to-deposit ratio too low or too high?' }] : []),
          ...view.tiles.slice(1, 3),
        ];
        view.prompts = ['Can we survive 30 days of withdrawals without selling assets at a loss?', 'How fast will deposits leave if rates rise?', 'How much of our deposits are uninsured?', 'What’s our LCR and NSFR?', 'Is our loan-to-deposit ratio too low or too high?', 'How much could we borrow tomorrow?'];
        view.blocks = [
          table('Thirty days of withdrawals, without selling at a loss', 'liquidity.funding', [text('scenario', 'Scenario'), { field: 'runoff', headerName: 'Leaves in 30 days', type: 'currency' }, text('covered', 'Met without a sale?'), text('days', 'Days the sources last'), { field: 'loss', headerName: 'Loss if sold instead', type: 'currency' }, text('capital', 'Of tier 1')], f.scenarios.map((x) => ({ scenario: `${x.name} (${x.uninsuredPct}% uninsured, ${x.insuredPct}% insured)`, runoff: Math.round(x.runoff), covered: x.covered ? 'Yes' : `No, ${m(x.shortfall)} short`, days: x.days >= 365 ? 'A year or more' : `${x.days} days`, loss: Math.round(x.sale.loss), capital: p1(x.sale.capitalPct) }))),
          ...(dep ? [table('Deposit mix, and if rates rise', 'liquidity.deposits.mix', [text('product', 'Product'), { field: 'balance', headerName: 'Balance', type: 'currency' }, text('share', 'Share'), text('rate', 'Rate paid'), text('rising', 'Beta if rates rise'), { field: 'leaves', headerName: 'Leaving in 12 months at +200 bp', type: 'currency' }], dep.mix.map((x) => { const l = dep.scenarios.find((s) => s.bp === 200)!.lines.find((y) => y.product === x.product)!; return { product: x.product, balance: Math.round(x.balance), share: p1(x.sharePct), rate: `${x.ratePct.toFixed(2)}%`, rising: x.term ? 'At maturity' : x.betaRising.toFixed(2), leaves: Math.round(l.leaves) }; }))] : []),
          ...(sec ? [table('Securities: unrealized losses if rates rise', 'liquidity.unrealized.rates', [text('shock', 'Rates rise'), { field: 'loss', headerName: 'Unrealized loss', type: 'currency' }, text('down', 'Below book'), text('tier1', 'Of tier 1'), text('lev', 'Leverage if all sold')], [{ shock: 'Today', loss: Math.round(sec.loss), down: p1(sec.pctDown), tier1: p1(sec.lossToTier1Pct), lev: p1(sec.allSold.leverageAfter) }, ...sec.shocks.map((x) => ({ shock: `+${x.bp} bp`, loss: Math.round(x.loss), down: p1(x.pctDown), tier1: p1(x.lossToTier1Pct), lev: p1(x.leverageAfter) }))])] : []),
          table('Sources that realize no loss, in order', 'liquidity.funding.sources', [text('source', 'Source'), { field: 'available', headerName: 'Available', type: 'currency' }], f.sources.map((x) => ({ source: x.source, available: Math.round(x.available) }))),
          ...view.blocks,
        ];
      }
      // A bank reads deposits, not shares.
      return deps.person === 'customer' ? (JSON.parse(JSON.stringify(view), (_k, v: unknown) => (typeof v === 'string' ? bankText(v) : v)) as typeof view) : view;
    },
    async irr() {
      const a = await new IrrService(pool).analysis();
      const m = (n: number) => `${n < 0 ? '−' : ''}$${(Math.abs(n) / 1e6).toFixed(1)}M`;
      const pc = (n: number) => `${n > 0 ? '+' : n < 0 ? '−' : ''}${Math.abs(n).toFixed(1)}%`;
      const bp = (s: number) => (s === 0 ? 'Base' : `${s > 0 ? '+' : ''}${s} bp`);
      const up = a.scenarios.find((x) => x.shockBp === 300)!;
      const down = a.scenarios.find((x) => x.shockBp === -300)!;
      const worstNii = [...a.scenarios].sort((x, y) => x.niiPct - y.niiPct)[0]!;
      const worstNev = [...a.scenarios].sort((x, y) => x.nevPct - y.nevPct)[0]!;
      const breaches = a.scenarios.filter((x) => !x.withinLimits);
      const oneYear = a.gap.find((g) => g.label === '3–12 months')!;
      const asOf = new Date(`${a.asOf}T00:00:00Z`).toLocaleDateString('en-US', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
      const topNev = [...a.drivers].sort((x, y) => x.nevChange - y.nevChange)[0]!;
      if (a.bank) {
        // A bank: EVE and NII against the board's limit for each shock, and NII over two years as the Fed moves.
        const two = a.scenarios.find((x) => x.shockBp === 200)!;
        const ramp2 = a.ramps.find((r) => r.shockBp === 200 && r.ramp)!;
        const flagged = a.scenarios.filter((x) => x.status !== 'Within');
        const topEve = [...(a.driversByShock[200] ?? a.drivers)].sort((x, y) => x.nevChange - y.nevChange)[0]!;
        const tone = (x: { status: string }) => (x.status === 'Breach' ? 'danger' : x.status === 'Watch' ? 'warning' : 'neutral');
        return {
          title: 'Interest Rate Risk',
          lede: `Net interest income over the next 12 months and two years, the economic value of equity (EVE) and the repricing gap, under rate shocks and gradual moves, against the board’s limit for each shock, from the balances as of ${asOf}. DI’s estimate from core data; the ALM vendor’s model remains the one of record.`,
          take: {
            headline: `If the Fed raised rates 200 bp at once, EVE would fall ${Math.abs(two.nevPct).toFixed(1)}% (limit −${two.nevLimitPct}%) and net interest income ${Math.abs(two.niiPct).toFixed(1)}% over the next 12 months (limit −${two.niiLimitPct}%), mostly from ${topEve.name.toLowerCase()}; over a year, NII would be ${pc(ramp2.year1Pct)} then ${pc(ramp2.year2Pct)} in the second. ${flagged.length ? flagged.map((x) => `${bp(x.shockBp)} ${x.status === 'Breach' ? 'breaches' : 'is close to'} its limit (EVE ${pc(x.nevPct)} against −${x.nevLimitPct}%)`).join('; ') + '.' : 'Every shock is within the board’s limits.'}`,
            action: { label: 'What happens to our value?', ask: 'What happens to our value if the Fed hikes 200 bp?' },
          },
          tiles: [
            { label: 'EVE at +200 bp', value: pc(two.nevPct), detail: `limit −${two.nevLimitPct}%`, tone: tone(two) },
            { label: 'NII at +200 bp', value: pc(two.niiPct), detail: `limit −${two.niiLimitPct}%`, tone: two.niiPct < -two.niiLimitPct ? 'danger' : 'neutral' },
            { label: 'NII, +200 bp over a year', value: pc(ramp2.year2Pct), detail: `second year; first ${pc(ramp2.year1Pct)}` },
            { label: '1-year cumulative gap', value: `${oneYear.cumulativePct.toFixed(1)}%`, detail: 'of total assets' },
          ],
          prompts: ['What happens to our value if the Fed hikes 200 bp?', 'What if the Fed raises rates 200 bp gradually over a year?', 'What drives our interest rate risk at plus 300 basis points?', 'What assumptions does the model use?'],
          blocks: [
            table('Rate shocks against the board’s limits', 'irr.scenarios', [text('shock', 'Rate shock'), { field: 'nii', headerName: 'NII, next 12 months', type: 'currency' }, text('niiPct', 'NII change'), text('niiLimit', 'NII limit'), { field: 'nev', headerName: 'EVE', type: 'currency' }, text('nevPct', 'EVE change'), text('nevLimit', 'EVE limit'), text('limits', 'Status')], a.scenarios.map((x) => ({ shock: bp(x.shockBp), nii: Math.round(x.nii), niiPct: x.shockBp ? pc(x.niiPct) : '', niiLimit: x.shockBp ? `−${x.niiLimitPct}%` : '', nev: Math.round(x.nev), nevPct: x.shockBp ? pc(x.nevPct) : '', nevLimit: x.shockBp ? `−${x.nevLimitPct}%` : '', limits: x.shockBp ? x.status : '' }))),
            bar('Change in EVE', 'irr.nev', a.scenarios.filter((x) => x.shockBp).map((x) => [bp(x.shockBp), Math.round(x.nevChange)] as [string, number]), 'currency', 'Change in EVE', `Base ${m(a.base.nev)}. Worst: ${bp(worstNev.shockBp)}, ${pc(worstNev.nevPct)}; at −300 bp, ${pc(down.nevPct)}.`),
            bar('Change in 12-month net interest income', 'irr.nii', a.scenarios.filter((x) => x.shockBp).map((x) => [bp(x.shockBp), Math.round(x.niiChange)] as [string, number]), 'currency', 'Change in NII', `Base ${m(a.base.nii)}. Worst: ${bp(worstNii.shockBp)}, ${pc(worstNii.niiPct)}.`),
            table('Net interest income over two years: rates moving at once or over a year', 'irr.ramps', RAMP_COLUMNS, rampRows(a)),
            table('What drives the change at +200 bp', 'irr.drivers', [text('name', 'Product'), text('side', 'Side'), { field: 'balance', headerName: 'Balance', type: 'currency' }, text('rate', 'Rate'), { field: 'nii', headerName: 'NII change', type: 'currency' }, { field: 'nev', headerName: 'EVE change', type: 'currency' }], [...(a.driversByShock[200] ?? a.drivers)].sort((x, y) => Math.abs(y.nevChange) - Math.abs(x.nevChange)).map((d) => ({ name: d.name, side: d.side === 'asset' ? 'Asset' : 'Liability', balance: Math.round(d.balance), rate: `${d.rate.toFixed(2)}%`, nii: Math.round(d.niiChange), nev: Math.round(d.nevChange) }))),
            table('Repricing gap', 'irr.gap', [text('band', 'Reprices or matures in'), { field: 'assets', headerName: 'Assets', type: 'currency' }, { field: 'liabilities', headerName: 'Liabilities', type: 'currency' }, { field: 'gap', headerName: 'Gap', type: 'currency' }, { field: 'cumulative', headerName: 'Cumulative gap', type: 'currency' }, text('pct', 'Cumulative, % of assets')], a.gap.map((g) => ({ band: g.label, assets: Math.round(g.assets), liabilities: Math.round(g.liabilities), gap: Math.round(g.gap), cumulative: Math.round(g.cumulative), pct: `${g.cumulativePct.toFixed(1)}%` }))),
            table('Assumptions', 'irr.assumptions', [text('item', 'Assumption'), text('detail', 'What DI uses')], a.assumptions.map(([item, detail]) => ({ item, detail }))),
          ],
        };
      }
      return {
        title: 'Interest Rate Risk',
        lede: `Net interest income at risk over the next 12 months, net economic value (NEV) and the repricing gap under parallel rate shocks, from the balances as of ${asOf}. DI’s estimate from core data; the ALM vendor’s model remains the one of record.`,
        take: {
          headline: `At +300 bp, net interest income ${up.niiPct < 0 ? 'falls' : 'rises'} ${Math.abs(up.niiPct).toFixed(1)}% and NEV ${up.nevPct < 0 ? 'falls' : 'rises'} ${Math.abs(up.nevPct).toFixed(1)}%, mostly from ${topNev.name.toLowerCase()}. ${breaches.length ? `${breaches.map((b) => bp(b.shockBp)).join(' and ')} ${breaches.length === 1 ? 'breaches' : 'breach'} the board’s limits.` : 'Every scenario is within the board’s limits.'}`,
          action: { label: 'What drives our rate risk?', ask: 'What drives our interest rate risk at plus 300 basis points?' },
        },
        tiles: [
          { label: 'NII at +300 bp', value: pc(up.niiPct), detail: `limit −${a.limits.niiDeclinePct}%`, tone: up.niiPct < -a.limits.niiDeclinePct ? 'danger' : 'neutral' },
          { label: 'NEV at +300 bp', value: pc(up.nevPct), detail: `limit −${a.limits.nevDeclinePct}%`, tone: up.nevPct < -a.limits.nevDeclinePct ? 'danger' : 'neutral' },
          { label: 'NEV ratio at +300 bp', value: `${up.nevRatio.toFixed(1)}%`, detail: `minimum ${a.limits.nevRatioMinPct}%` },
          { label: '1-year cumulative gap', value: `${oneYear.cumulativePct.toFixed(1)}%`, detail: 'of total assets' },
        ],
        prompts: ['What happens to NII if rates rise 200 bp?', 'What drives our interest rate risk at plus 300 basis points?', 'Show the repricing gap', 'What assumptions does the model use?'],
        blocks: [
          bar('Change in 12-month net interest income', 'irr.nii', a.scenarios.filter((x) => x.shockBp).map((x) => [bp(x.shockBp), Math.round(x.niiChange)] as [string, number]), 'currency', 'Change in NII', `Base ${m(a.base.nii)}. Worst: ${bp(worstNii.shockBp)}, ${pc(worstNii.niiPct)}.`),
          table('Rate shocks', 'irr.scenarios', [text('shock', 'Rate shock'), { field: 'nii', headerName: 'NII, next 12 months', type: 'currency' }, text('niiPct', 'NII change'), { field: 'nev', headerName: 'NEV', type: 'currency' }, text('nevPct', 'NEV change'), text('ratio', 'NEV ratio'), text('limits', 'Board limits')], a.scenarios.map((x) => ({ shock: bp(x.shockBp), nii: Math.round(x.nii), niiPct: x.shockBp ? pc(x.niiPct) : '', nev: Math.round(x.nev), nevPct: x.shockBp ? pc(x.nevPct) : '', ratio: `${x.nevRatio.toFixed(2)}%`, limits: x.withinLimits ? 'Within' : 'Breach' }))),
          bar('Change in NEV', 'irr.nev', a.scenarios.filter((x) => x.shockBp).map((x) => [bp(x.shockBp), Math.round(x.nevChange)] as [string, number]), 'currency', 'Change in NEV', `Base ${m(a.base.nev)}. Worst: ${bp(worstNev.shockBp)}, ${pc(worstNev.nevPct)}; at −300 bp, ${pc(down.nevPct)}.`),
          table('What drives the change at +300 bp', 'irr.drivers', [text('name', 'Product'), text('side', 'Side'), { field: 'balance', headerName: 'Balance', type: 'currency' }, text('rate', 'Rate'), { field: 'nii', headerName: 'NII change', type: 'currency' }, { field: 'nev', headerName: 'NEV change', type: 'currency' }], [...a.drivers].sort((x, y) => Math.abs(y.nevChange) - Math.abs(x.nevChange)).map((d) => ({ name: d.name, side: d.side === 'asset' ? 'Asset' : 'Liability', balance: Math.round(d.balance), rate: `${d.rate.toFixed(2)}%`, nii: Math.round(d.niiChange), nev: Math.round(d.nevChange) }))),
          table('Repricing gap', 'irr.gap', [text('band', 'Reprices or matures in'), { field: 'assets', headerName: 'Assets', type: 'currency' }, { field: 'liabilities', headerName: 'Liabilities', type: 'currency' }, { field: 'gap', headerName: 'Gap', type: 'currency' }, { field: 'cumulative', headerName: 'Cumulative gap', type: 'currency' }, text('pct', 'Cumulative, % of assets')], a.gap.map((g) => ({ band: g.label, assets: Math.round(g.assets), liabilities: Math.round(g.liabilities), gap: Math.round(g.gap), cumulative: Math.round(g.cumulative), pct: `${g.cumulativePct.toFixed(1)}%` }))),
          table('Assumptions', 'irr.assumptions', [text('item', 'Assumption'), text('detail', 'What DI uses')], a.assumptions.map(([item, detail]) => ({ item, detail }))),
        ],
      };
    },
    async callreport() {
      const cr = new CallReportService(pool);
      if (deps.person === 'customer') {
        // A bank files the FFIEC 051: validity edits block, quality edits need an explanation, CBLR capital.
        const [lines, ready, form, moved] = await Promise.all([cr.lines(), cr.readiness(), cr.form(), cr.variance(10)]);
        const q = ready.quarter;
        const due = new Date(`${q.dueDate}T00:00:00Z`).toLocaleDateString('en-US', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
        const v = (code: string) => lines.find((l) => l.code === code);
        const needed = ready.explanations.filter((e) => e.status === 'Needed');
        const cols = [text('code', 'Item'), text('name', 'Caption'), { field: 'prior', headerName: q.priorLabel ?? 'Prior', type: 'currency' as const }, { field: 'current', headerName: q.label, type: 'currency' as const }, text('pct', 'Change')];
        const rowsOf = (ls: typeof lines) => ls.map((l) => ({ code: l.code, name: l.name, prior: l.prior ?? 0, current: l.current ?? 0, pct: l.text ?? (l.code === 'RCON7204' ? `${(l.current ?? 0).toFixed(2)}%` : l.pct === null ? '' : `${l.pct}%`) }));
        const sched = (id: string) => lines.filter((l) => l.schedule === id);
        const capitalBase = (v('RCON8274')?.current ?? 0) + (v('RCON3123')?.current ?? 0);
        const cre = ['RCONF159', 'RCON1460', 'RCONF161'].reduce((s, c) => s + (v(c)?.current ?? 0), 0);
        return {
          title: `${form.form} Call Report · ${q.label}`,
          downloads: [
            { label: 'Download data file (CSV)', href: '/v1/callreport/files/data', detail: 'Each MDRM item and its value, in thousands, for your Call Report software or CDR.' },
            { label: 'Download review workbook (Excel)', href: '/v1/callreport/files/review', detail: 'Every schedule with the prior quarter, the edits and the explanations, for sign-off.' },
          ],
          lede: `${form.edition}, for the quarter ending ${new Date(`${q.current}T00:00:00Z`).toLocaleDateString('en-US', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })}. Due ${due} in ${form.filedIn}. DI prepares and checks it; a person submits it with the officer’s attestation.`,
          take: {
            headline: ready.ready && !ready.warnings.length ? `${q.label} is ready to review and submit by ${due}.` : `${q.label} isn’t ready: ${[...ready.errors, ...ready.warnings].map((c) => c.detail).join(' ')}`,
            // The fix leads (F3, E4): map what blocks filing, then draft what needs explaining.
            action: ready.uncategorized.length
              ? { label: 'Map the GL accounts', ask: `Map the ${ready.uncategorized.length} uncategorized GL accounts to their likely items` }
              : needed.length
                ? { label: 'Draft the explanations', ask: `Draft the explanations for ${needed.map((e) => e.code).join(' and ')}` }
                : { label: 'Are we ready to file?', ask: 'Are we ready to file the Call Report?' },
          },
          tiles: [
            { label: 'Due in CDR', value: due },
            { label: 'Validity edits failing', value: String(ready.errors.length), tone: ready.errors.length ? 'danger' : 'neutral' },
            { label: 'Explanations needed', value: String(needed.length), tone: needed.length ? 'warning' : 'neutral' },
            { label: 'Leverage ratio (CBLR)', value: `${(v('RCON7204')?.current ?? 0).toFixed(2)}%`, detail: '8% required' },
            { label: 'CRE concentration', value: `${Math.round((cre / capitalBase) * 100)}%`, detail: 'guidance 300%' },
          ],
          prompts: ['Are we ready to file the Call Report?', ...(ready.uncategorized.length ? ['Which GL accounts are uncategorized?'] : []), ...(needed.length ? ['Which items need an explanation?'] : []), 'How is RCON2122 built?', 'What’s our CRE concentration?', 'Show capital'],
          blocks: [
            table('Edits', 'dq.status_report', [text('name', 'Edit'), text('severity', 'Type'), text('result', 'Result'), text('detail', 'Detail')], ready.checks.map((c) => ({ name: c.editCode ? `${c.editCode}: ${c.name}` : c.name, severity: c.severity === 'Error' ? 'Validity' : 'Quality', result: c.passed ? 'Passed' : 'Failed', detail: c.detail }))),
            ...(ready.uncategorized.length
              ? [
                  withList(
                    withRows(
                      table('Uncategorized GL accounts', 'callreport.gl_uncategorized', [text('gl', 'GL account'), text('name', 'Name'), { field: 'balance', headerName: 'Balance', type: 'currency' }, text('lastPosted', 'Last posted'), text('likely', 'Likely schedule'), text('note', 'Why it is open')], ready.uncategorized.map((g) => ({ gl: g.glNumber, name: g.name, balance: g.balance, lastPosted: g.lastPosted, likely: g.likelyLine ?? 'Not suggested', note: g.note ?? '' }))),
                      ready.uncategorized.map((g) => {
                        const item = lines.find((l) => l.kind === 'input' && l.name.toLowerCase() === (g.likelyLine ?? '').toLowerCase());
                        return item ? { actions: [{ label: `Map to ${item.code}`, link: askLink(`Map GL ${g.glNumber} to ${item.code}`) }] } : {};
                      }),
                    ),
                    [{ label: 'Map them all to their likely items', ask: `Map the ${ready.uncategorized.length} uncategorized GL accounts to their likely items` }],
                  ),
                ]
              : []),
            ...(moved.length
              ? [
                  withRows(
                    table(`Moved more than 10% since ${q.priorLabel}`, 'callreport.variance', [...cols, text('explanation', 'Explanation')], moved.map((l) => ({ ...rowsOf([l])[0]!, explanation: l.explanation ? (l.explanation.explanation ?? 'Needed') : '' }))),
                    moved.map((l) => ({ link: askLink(`How is ${l.code} built?`), ...(l.explanation?.status === 'Needed' ? { actions: [{ label: 'Draft explanation', link: askLink(`Draft the explanation for ${l.code}`) }] } : {}) })),
                  ),
                ]
              : []),
            table('RC-R Part I: regulatory capital (community bank leverage ratio)', 'callreport.capital', cols, rowsOf(sched('RC-R'))),
            table('RC: balance sheet', 'callreport.rc', cols, rowsOf(sched('RC'))),
            table('RI: income statement (year to date)', 'callreport.ri', cols, rowsOf(sched('RI'))),
            table('RC-C Part I: loans and leases', 'callreport.rcc', cols, rowsOf(sched('RC-C'))),
            table('RC-N: past due and nonaccrual', 'callreport.rcn', cols, rowsOf(sched('RC-N'))),
            table('RI-B: charge-offs and the allowance', 'callreport.rib', cols, rowsOf(sched('RI-B'))),
            table('RC-E, RC-O: deposits and uninsured deposits', 'callreport.rce', cols, rowsOf([...sched('RC-E'), ...sched('RC-O')])),
            table('RC-B, RC-K: securities and quarterly averages', 'callreport.rcb', cols, rowsOf([...sched('RC-B'), ...sched('RC-K')])),
          ],
        };
      }
      const [lines, ready, capital, moved, rec, adjustments] = await Promise.all([cr.lines(), cr.readiness(), cr.capital(), cr.variance(25), cr.reconcile(), cr.adjustments()]);
      const q = ready.quarter;
      const due = new Date(`${q.dueDate}T00:00:00Z`).toLocaleDateString('en-US', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
      const v = (code: string) => lines.find((l) => l.code === code);
      const needed = ready.explanations.filter((e) => e.status === 'Needed');
      const toExplain = moved.filter((l) => l.explanation).sort((a, b) => Number(a.explanation!.status !== 'Needed') - Number(b.explanation!.status !== 'Needed'));
      const cols = [text('code', 'Account'), text('name', 'Line'), { field: 'prior', headerName: q.priorLabel ?? 'Prior', type: 'currency' as const }, { field: 'current', headerName: q.label, type: 'currency' as const }, text('pct', 'Change')];
      const rowsOf = (ls: typeof lines) => ls.map((l) => ({ code: l.code, name: l.name, prior: l.prior ?? 0, current: l.current ?? 0, pct: l.text ?? (l.pct === null ? '' : `${l.pct}%`) }));
      const filed = (ls: typeof lines) => ls.filter((l) => l.kind === 'total' || (l.current ?? 0) !== 0 || l.text);
      const sched = (id: string, section?: string) => filed(lines.filter((l) => l.schedule === id && (!section || l.section.startsWith(section))));
      const errors = ready.errors.length;
      return {
        title: `5300 Call Report · ${q.label}`,
        downloads: [
          { label: 'Download data file (CSV)', href: '/v1/callreport/files/data', detail: 'Each account code and its value after manual adjustments, in dollars, for CUOnline or your Call Report software.' },
          { label: 'Download XML file', href: '/v1/callreport/files/xml', detail: 'The same items with the form, period, status and manual adjustments, in DI’s XML layout, to map to your import.' },
          { label: 'Download review workbook (Excel)', href: '/v1/callreport/files/review', detail: 'Every schedule with the prior quarter, the edits, the explanations, the manual adjustments and the check against your prepared figures, for sign-off.' },
        ],
        lede: `NCUA Form 5300, ${q.edition}, for the quarter ending ${new Date(`${q.current}T00:00:00Z`).toLocaleDateString('en-US', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })}. Due ${due} in CUOnline. DI prepares and checks it; a person files it.`,
        take: {
          headline: ready.ready && !ready.warnings.length ? `${q.label} is ready to review and file by ${due}.` : `${q.label} isn’t ready: ${[...ready.errors, ...ready.warnings].map((c) => c.detail).join(' ')}`,
          action: { label: 'Are we ready to file?', ask: `Are we ready to file ${q.label.split(' ')[0]}?` },
        },
        tiles: [
          { label: 'Due in CUOnline', value: due },
          { label: 'Errors blocking filing', value: String(errors), tone: errors ? 'danger' : 'neutral' },
          { label: 'Explanations needed', value: String(needed.length), tone: needed.length ? 'warning' : 'neutral' },
          ...(rec ? [{ label: 'Differences from your figures', value: String(rec.open.length), detail: `${rec.items.length} lines differ, ${rec.open.length} to settle`, tone: rec.open.length ? 'warning' : 'neutral', ask: 'Check our prepared figures against DI' } satisfies AppTile] : []),
          { label: 'Net worth ratio', value: `${capital.ratio.toFixed(2)}%`, detail: capital.classification },
          { label: 'Total assets', value: `$${((v('010')?.current ?? 0) / 1e9).toFixed(2)}B` },
        ],
        prompts: ['Are we ready to file Q3?', ...(ready.uncategorized.length ? ['Which GL accounts are uncategorized?'] : []), ...(needed.length ? ['Which lines need an explanation?'] : []), 'Show schedule A delinquency', 'How is 025B calculated?', 'What’s our net worth ratio?'],
        blocks: [
          table('Edits', 'dq.status_report', [text('name', 'Edit'), text('severity', 'Type'), text('result', 'Result'), text('detail', 'Detail')], ready.checks.map((c) => ({ name: c.editCode ? `${c.editCode}: ${c.name}` : c.name, severity: c.severity, result: c.passed ? 'Passed' : 'Failed', detail: c.detail }))),
          // The accounts behind a failed mapping check sit right under it.
          ...(ready.uncategorized.length
            ? [
                withList(
                  withRows(
                    table('Uncategorized GL accounts', 'callreport.gl_uncategorized', [text('gl', 'GL account'), { ...text('name', 'Name'), width: 160 }, { field: 'balance', headerName: 'Balance', type: 'currency' }, { ...text('likely', 'Likely 5300 line'), width: 160 }], ready.uncategorized.map((g) => {
                      const line = cr.lineFor(lines, g.likelyLine);
                      return { gl: g.glNumber, name: g.name, balance: g.balance, likely: line ? `${line.code} ${shortName(line.name)}` : (g.likelyLine ?? 'Not suggested') };
                    })),
                    ready.uncategorized.map((g) => {
                      const line = cr.lineFor(lines, g.likelyLine);
                      return line ? { actions: [{ label: `Map to ${line.code}`, link: askLink(`Map GL ${g.glNumber} to ${line.code}`) }] } : {};
                    }),
                  ),
                  ready.uncategorized.length > 1 ? [{ label: 'Map them all', ask: `Map the ${ready.uncategorized.length} uncategorized GL accounts to their likely lines` }] : [],
                ),
              ]
            : []),
          ...(rec?.items.length ? [withRows(table(`Against your prepared 5300: ${rec.matched} of ${rec.compared} lines match`, 'callreport.reconcile', [{ ...text('code', 'Account'), width: 90 }, { ...text('name', 'Line'), width: 130 }, { field: 'prepared', headerName: 'Prepared', type: 'currency' }, { field: 'di', headerName: 'DI', type: 'currency' }, { field: 'difference', headerName: 'Difference', type: 'currency' }, { ...text('settled', 'Settled'), width: 130 }], rec.items.map((i) => ({ code: i.code, name: i.name, prepared: i.prepared, di: i.di, difference: i.difference, settled: i.resolution ? i.resolution.resolution : i.follows ? 'Follows from a line under it' : 'Open' }))), rec.items.map((i) => (i.resolution ? { notes: { settled: `${i.resolution.reason} (${i.resolution.by})`.slice(0, 400) } } : {})))] : []),
          ...(adjustments.length ? [table('Manual adjustments', 'callreport.adjustments', [text('code', 'Account'), text('name', 'Line'), { field: 'amount', headerName: 'Amount', type: 'currency' }, text('reason', 'Reason'), text('note', 'Note'), text('by', 'By')], adjustments.map((a) => ({ code: a.code, name: a.name, amount: a.amount, reason: a.reason, note: a.note, by: a.by })))] : []),
          // Only the lines the check asks about, those still to write first.
          ...(toExplain.length
            ? [
                withRows(
                  table(`Large changes since ${q.priorLabel} to explain`, 'callreport.variance', [text('code', 'Account'), { ...text('name', 'Line'), width: 120 }, { field: 'current', headerName: q.label, type: 'currency' }, text('pct', 'Change'), { ...text('explanation', 'Explanation'), width: 110 }], toExplain.map((l) => ({ code: l.code, name: shortName(l.name), current: l.current ?? 0, pct: `${l.pct}%`, explanation: l.explanation!.status }))),
                  toExplain.map((l) => ({ link: askLink(`How is ${l.code} calculated?`), ...(l.explanation!.status === 'Needed' ? { actions: [{ label: 'Draft explanation', link: askLink(`Draft the explanation for ${l.code}`) }] } : {}) })),
                ),
              ]
            : []),
          table('Net worth (Schedule G)', 'callreport.capital', cols, rowsOf(filed(lines.filter((l) => l.schedule === 'G' || l.schedule === 'H')))),
          table('Statement of Financial Condition', 'callreport.sfc', cols, rowsOf(sched('SFC'))),
          table('Statement of Income and Expense (year to date)', 'callreport.sie', cols, rowsOf(sched('SIE'))),
          table('Schedule A: loans and leases', 'callreport.loans', cols, rowsOf(sched('A', 'Section 1'))),
          table('Schedule A: delinquent loans', 'callreport.delinquency', cols, rowsOf(filed(lines.filter((l) => l.schedule === 'A' && l.section.startsWith('Section 2') && (l.kind === 'total' || l.section.endsWith('(continued)')) && ((l.current ?? 0) !== 0 || l.section.endsWith('Total')))))),
          table('Schedule A: charge-offs and recoveries (year to date)', 'callreport.chargeoffs', cols, rowsOf(sched('A', 'Section 3'))),
          table('Schedules B and D: investments, shares and members', 'callreport.other', cols, rowsOf([...sched('B'), ...sched('D')])),
        ],
      };
    },
    async workflows() {
      // Referrals in the person's purview, by the member's home branch; a branch's count says it's the branch's.
      const branches = ctx.purviewBranches;
      const [referrals] = (await pool.query(
        `SELECT COUNT(*) AS n FROM esp_com_items i${branches ? ' JOIN cdm_party p ON p.party_id = i.party_id JOIN cdm_location b ON b.int_id = p.primary_branch_id' : ''} WHERE i.definition = 'referral' AND i.stage NOT IN ('Sold', 'Not Interested', 'Done', 'Expired')${branches ? ' AND b.name IN (?)' : ''}`,
        branches ? [branches.length ? branches : ['']] : [],
      )) as unknown as [{ n: number }[]];
      const where = branches?.length ? ` at ${branches.join(' and ')}` : '';
      // Each workflow opens where its work is done, or hands the question to DI.
      const open = [{ name: `Referrals${where}`, count: Number(referrals[0]?.n ?? 0), link: '/workflows/referrals', ask: 'What’s in my referrals inbox?' }];
      if (deps.modules.includes('compliance')) open.push({ name: 'Compliance issues', count: (await issues.list({}, ctx)).count, link: '/m/compliance', ask: 'Which regulatory issues are open more than 3 weeks?' });
      if (deps.modules.includes('onboarding')) open.push({ name: 'Onboarding touch points', count: (await onboarding.list({}, ctx)).count, link: '/m/onboarding', ask: 'Which onboarding touch points are overdue?' });
      if (deps.modules.includes('datalogs')) open.push({ name: 'Data logs', count: (await logs.list({ status: 'Submitted' }, ctx)).count, link: '/datalogs', ask: 'Which data logs are waiting for approval?' });
      const total = open.reduce((n, w) => n + w.count, 0);
      return {
        title: 'Workflows',
        lede: `Everything open across your workflows${where ? `, for everyone${where}` : ''}. Your own items are on To-dos.`,
        take: { headline: `${count(total, 'item')} open${where} across ${count(open.length, 'workflow')}.`, action: { label: 'What should I do today?', ask: 'What should I do today?' } },
        tiles: open.slice(0, 4).map((w) => ({ label: w.name, value: w.count.toLocaleString('en-US') })),
        prompts: ['What’s in my referrals inbox?', 'What should I do today?'],
        // The tiles carry the counts; the list says where each workflow's work is done.
        blocks: [{ ...openList(open.map((o) => ({ id: o.link, title: o.name, lead: o.count.toLocaleString('en-US'), icon: 'workflow' as const, link: o.link, actions: [{ label: 'Ask DI', link: `/c/new?q=${encodeURIComponent(o.ask)}` }] }))), title: 'Open work' } as Block],
      };
    },
    async indirect() {
      const ind = new IndirectService(pool);
      const p = await ind.performance('month', ctx);
      const sum = (k: 'received' | 'funded' | 'fundedAmount') => p.dealers.reduce((n, d) => n + d[k], 0);
      const prior = p.dealers.reduce((n, d) => n + d.prior.funded, 0);
      const drop = [...p.dealers].filter((d) => d.prior.funded > d.funded).sort((x, y) => (x.funded - x.prior.funded) - (y.funded - y.prior.funded))[0];
      return {
        title: 'Indirect Lending',
        lede: `Dealer performance for ${p.label}, against ${p.priorLabel}.`,
        take: { headline: p.partial ? `${count(sum('funded'), 'loan')} funded through dealers in ${p.label}, against ${prior} in all of ${p.priorLabel}. ${p.dealers.sort((x, y) => y.funded - x.funded)[0]?.name ?? ''} leads so far.` : `${count(sum('funded'), 'loan')} funded through dealers in ${p.label}, ${sum('funded') >= prior ? 'up' : 'down'} from ${prior}.${drop ? ` ${drop.name} fell most, to ${drop.funded} from ${drop.prior.funded}.` : ''}`, action: { label: 'Plan visits to my top 5 dealers', ask: `Plan visits for my top five dealers near ${p.dealers[0]?.branch ?? ''}` } },
        tiles: [{ label: 'Dealers', value: String(p.dealers.length) }, { label: 'Received', value: sum('received').toLocaleString('en-US') }, { label: 'Funded', value: sum('funded').toLocaleString('en-US') }, { label: 'Funded $', value: usd(sum('fundedAmount')) }],
        prompts: ['Which dealers had the biggest drop in funded loans this month?', 'How did Smith Ford do this quarter compared with last?', ...(deps.modules.includes('indirect-direct') ? ['How many indirect borrowers became direct members this year?'] : [])],
        notice: 'Dealer locations are shown as a visit list with miles between stops. A map isn’t built yet.',
        blocks: [bar(`Funded dollars by dealer, ${p.label}`, 'indirect.dealer.performance', p.dealers.map((d) => [d.name, d.fundedAmount]), 'currency', 'Funded $'), table(`Dealers, ${p.label}`, 'indirect.dealer.performance', [text('name', 'Dealer'), text('branch', 'Branch'), { field: 'received', headerName: 'Received', type: 'count' }, { field: 'approved', headerName: 'Approved', type: 'count' }, { field: 'funded', headerName: 'Funded', type: 'count' }, { field: 'amount', headerName: 'Funded $', type: 'currency' }, { field: 'fico', headerName: 'Avg FICO', type: 'number' }, text('rep', 'Rep'), text('status', 'Status')], p.dealers.map((d) => ({ name: d.name, branch: d.branch, received: d.received, approved: d.approved, funded: d.funded, amount: d.fundedAmount, fico: d.avgFico, rep: d.rep, status: d.status })))],
      };
    },
    async prospecting() {
      const prs = new ProspectService(pool);
      const [list, funnel] = await Promise.all([prs.list({}, ctx), prs.funnel(ctx)]);
      const workDay = await workToday(pool);
      const due = list.filter((p) => p.nextFollowUp && p.nextFollowUp <= workDay);
      const biggest = list[0];
      return {
        title: 'Prospecting',
        lede: 'Business prospects through the funnel.',
        take: { headline: `${count(list.length, 'prospect')} in the funnel${due.length ? `, ${due.length} with a follow-up due` : ''}.${biggest ? ` The largest is ${biggest.company}, in ${biggest.stage}.` : ''}`, action: { label: 'Route to nearby prospects', ask: `Plan a route to prospects within 10 miles of ${biggest?.branch ?? ''}` } },
        tiles: funnel.map((f) => ({ label: f.stage, value: String(f.count) })),
        prompts: ['Show my prospects in Qualified with assets over $5 million', 'What’s our conversion from Prospect to Application this quarter?'],
        notice: 'Routes are shown as a list with miles and a directions link. A map isn’t built yet.',
        blocks: [bar('Prospects by stage', 'prospect.list', countBy(list, (p) => p.stage), 'count', 'Prospects'), table('Prospects', 'prospect.list', [text('company', 'Company'), text('stage', 'Stage'), text('grade', 'Grade'), { field: 'assets', headerName: 'Assets', type: 'currency' }, text('disposition', 'Disposition'), text('owner', 'Owner'), text('next', 'Next follow-up'), text('branch', 'Branch')], list.map((p) => ({ company: p.company, stage: p.stage, grade: p.grade, assets: p.assets, disposition: p.disposition, owner: p.owner, next: p.nextFollowUp ? `${day(p.nextFollowUp)}${p.nextFollowUp < workDay ? ', overdue' : ''}` : '—', branch: p.branch })))],
      };
    },
    async campaigns() {
      const cmp = new CampaignService(pool);
      const list = await cmp.results();
      const history = await cmp.history().catch(() => null);
      const platform = await new ApiService(pool, { secretKey: secretKeyFrom(), allowedHosts: apiHosts() }).platformResults().catch(() => ({ metrics: [], pushes: [] }));
      const pct1 = (v: number) => `${v.toFixed(1)}%`;
      const platformBlocks = platform.metrics.length
        ? [
            table(`Email results from ${platform.metrics[0]!.connection}`, 'campaign.platform.results', [text('name', 'Campaign'), text('sentAt', 'Sent on'), { field: 'delivered', headerName: 'Delivered', type: 'count' }, text('open', 'Opened'), text('click', 'Clicked'), { field: 'unsubscribed', headerName: 'Unsubscribed', type: 'count' }, text('source', 'Sent from')], platform.metrics.map((m) => ({ name: m.name, sentAt: m.sentAt ? day(m.sentAt) : '—', delivered: m.delivered, open: pct1(m.openPct), click: pct1(m.clickPct), unsubscribed: m.unsubscribed, source: m.pushId !== null ? 'DI audience' : m.campaignId !== null ? 'DI campaign' : 'The platform' }))),
            ...(platform.pushes.length ? [table('Audiences sent from DI', 'campaign.push.list', [text('audience', 'Audience'), text('campaign', 'Campaign'), { field: 'contacts', headerName: 'Members', type: 'count' }, text('fields', 'Fields sent'), text('by', 'Approved by'), text('at', 'Sent')], platform.pushes.map((x) => ({ audience: x.audience, campaign: x.campaign, contacts: x.contacts, fields: x.fields, by: x.by, at: stampUtc(x.at) })))] : []),
          ]
        : [];
      const sum = (k: 'sent' | 'applications' | 'dollars') => list.reduce((n, c) => n + c[k], 0);
      const measured = list.filter((c) => c.roiPct !== null);
      const byRoi = [...measured].sort((a, b) => (b.roiPct ?? 0) - (a.roiPct ?? 0));
      const spend = measured.reduce((n, c) => n + c.cost, 0);
      const caused = measured.reduce((n, c) => n + (c.value ?? 0), 0);
      const losers = measured.filter((c) => (c.roiPct ?? 0) < 0);
      const short = (n: number) => (Math.abs(n) >= 1e6 ? `$${(n / 1e6).toFixed(2)}M` : Math.abs(n) >= 1e3 ? `$${Math.round(n / 1e3)}K` : usd(n));
      const pctOf = (n: number | null) => (n === null ? '—' : `${n < 0 ? '−' : ''}${Math.abs(Math.round(n)).toLocaleString('en-US')}%`);
      return {
        title: 'Campaign Success',
        lede: 'Campaigns by what they caused: each one held back a random 10% control group, so lift is measured against members who weren’t contacted, and the return weighs the lifetime contribution of what it caused against its cost.',
        take: { headline: byRoi[0] ? `${short(spend)} of spend caused about ${short(caused)} of lifetime contribution. ${byRoi[0].name} returned the most, ${pctOf(byRoi[0].roiPct)}.${losers.length ? ` ${losers.length > 1 ? `${losers.slice(0, -1).map((c) => c.name).join(', ')} and ${losers.at(-1)!.name}` : losers[0]!.name} didn’t pay for ${losers.length === 1 ? 'itself' : 'themselves'}.` : ''}` : list[0] ? `${list[0].name} produced the most loan dollars, ${usd(list[0].dollars)}.` : 'No campaigns have run.', action: { label: 'Which campaigns paid for themselves?', ask: 'Which campaigns paid for themselves?' } },
        tiles: [{ label: 'Campaigns', value: String(list.length) }, { label: 'Spend', value: short(spend) }, { label: 'Value caused', value: short(caused) }, { label: 'Return on spend', value: spend ? pctOf(((caused - spend) / spend) * 100) : '—' }, { label: 'Loan dollars', value: short(sum('dollars')) }],
        prompts: platform.metrics.length ? ['Which campaigns paid for themselves?', 'Send members with no auto loan to Relay', 'How did the email do?'] : ['Which campaigns paid for themselves?', 'Which campaigns produced the most loan dollars?', 'Build an audience of members with no auto loan'],
        ...(platform.metrics.length ? { notice: `Email opens and clicks come from ${platform.metrics[0]!.connection} over its API, pulled ${stampUtc(platform.metrics.map((m) => m.pulledAt).sort().at(-1)!)}. Applications, loan dollars and lift come from DI’s own data.` } : {}),
        blocks: [
          bar('Return on spend by campaign', 'campaign.roi', byRoi.map((c) => [c.name, Math.round(c.roiPct ?? 0)]), 'percent', 'Return'),
          table('Lift and return', 'campaign.roi', [text('name', 'Campaign'), text('channel', 'Channel'), text('launched', 'Launched'), text('rate', 'Responded'), text('control', 'Control'), text('lift', 'Lift (pts)'), { field: 'caused', headerName: 'Caused', type: 'count' }, { field: 'cost', headerName: 'Cost', type: 'currency' }, { field: 'value', headerName: 'Value caused', type: 'currency' }, text('roi', 'Return')], byRoi.map((c) => ({ name: c.name, channel: c.channel, launched: c.launched ?? '', rate: `${c.responseRatePct.toFixed(2)}%`, control: `${c.controlRatePct!.toFixed(2)}%`, lift: c.liftPts!.toFixed(2), caused: c.incremental ?? 0, cost: Math.round(c.cost), value: Math.round(c.value ?? 0), roi: pctOf(c.roiPct) }))),
          ...(history ? [table('Return on spend by quarter launched', 'campaign.roi.history', [text('quarter', 'Quarter'), { field: 'campaigns', headerName: 'Campaigns', type: 'count' }, { field: 'cost', headerName: 'Spend', type: 'currency' }, { field: 'value', headerName: 'Value caused', type: 'currency' }, text('roi', 'Return')], history.quarters.map((q) => ({ quarter: q.quarter, campaigns: q.total.campaigns, cost: q.total.cost, value: q.total.value, roi: pctOf(q.total.roiPct) })))] : []),
          ...platformBlocks,
          table('Campaigns', 'campaign.results', [text('name', 'Campaign'), text('channel', 'Channel'), text('product', 'Product'), { field: 'sent', headerName: 'Sent', type: 'count' }, { field: 'applications', headerName: 'Applications', type: 'count' }, text('response', 'Response'), { field: 'dollars', headerName: 'Loan dollars', type: 'currency' }, { field: 'deposits', headerName: 'Deposits raised', type: 'currency' }], list.map((c) => ({ name: c.name, channel: c.channel, product: c.product, sent: c.sent, applications: c.applications, response: `${Math.round((c.applications / c.sent) * 1000) / 10}%`, dollars: c.dollars, deposits: c.depositDollars }))),
        ],
      };
    },
    async onboarding() {
      const [open, noDd] = await Promise.all([onboarding.list({ employeeId: deps.leads ? undefined : deps.employeeId, withinDays: 14 }, ctx), onboarding.noDirectDeposit(ctx)]);
      const first = open.items.find((t) => t.daysLate > 0) ?? open.items[0];
      return {
        title: 'Onboarding Manager',
        lede: `New ${deps.person}s’ touch points, as of the last build on ${day(open.asOf)}. Seven days late counts as missed.`,
        take: { headline: open.overdue ? `${count(open.overdue, 'touch point')} overdue, ${open.missed} missed. Start with ${first?.member}, ${first?.touch.toLowerCase()}.` : 'No touch points are overdue.', action: { label: 'Show what’s overdue', ask: 'Show my overdue onboarding touch points' } },
        tiles: [{ label: 'Open, next two weeks', value: String(open.count) }, { label: 'Overdue', value: String(open.overdue), tone: open.overdue ? 'danger' : 'neutral', ask: 'Show my overdue onboarding touch points' }, { label: 'Missed', value: String(open.missed), tone: open.missed ? 'danger' : 'neutral' }, { label: 'No direct deposit after 30 days', value: String(noDd.items.length), tone: noDd.items.length ? 'warning' : 'neutral' }],
        prompts: ['Show my overdue onboarding touch points', 'Which new members haven’t set up direct deposit after 30 days?'],
        blocks: [bar('Open touch points by state', 'onboarding.task.list', countBy(open.items, (t) => t.state), 'count', 'Touch points'), table('Touch points', 'onboarding.task.list', [text('member', deps.person === 'member' ? 'Member' : 'Customer'), text('touch', 'Touch point'), text('due', 'Due'), text('state', 'State'), text('assignee', 'With'), text('branch', 'Branch')], open.items.slice(0, 100).map((t) => ({ member: `${t.member} (…${t.last4})`, touch: t.touch, due: day(t.due), state: t.state, assignee: t.assignee ?? 'Branch queue', branch: t.branch })))],
      };
    },
    async compliance() {
      const all = await issues.list({}, ctx);
      const regulatory = all.items.filter((i) => i.kind === 'regulatory');
      const overdue = all.items.filter((i) => i.overdue);
      return {
        title: 'Compliance',
        lede: `Open issues and complaints, as of ${day(all.asOf)}. Regulatory issues must be resolved in 15 days, others in 30.`,
        take: { headline: overdue.length ? `${count(overdue.length, 'issue')} past their resolve-by date, ${overdue.filter((i) => i.kind === 'regulatory').length} regulatory. The oldest is ${all.oldestDays} days.` : `${count(all.count, 'issue')} open, none overdue.`, action: { label: 'Show regulatory issues', ask: 'Which regulatory issues are open more than 3 weeks?' } },
        tiles: [{ label: 'Open', value: String(all.count) }, { label: 'Regulatory', value: String(regulatory.length) }, { label: 'Past due', value: String(overdue.length), tone: overdue.length ? 'danger' : 'neutral', ask: 'Which regulatory issues are open more than 3 weeks?' }, { label: 'Oldest', value: `${all.oldestDays} days` }],
        prompts: ['Which regulatory issues are open more than 3 weeks?', 'Show the past-due compliance issues'],
        blocks: [bar('Open issues by category', 'cpm.issue.list', countBy(all.items, (i) => i.category), 'count', 'Issues'), table('Open issues', 'cpm.issue.list', [text('id', 'Issue'), text('kind', 'Kind'), text('source', 'Source'), text('category', 'Category'), text('member', 'Member'), { field: 'age', headerName: 'Age (days)', type: 'number' }, text('due', 'Resolve by'), text('owner', 'Owner'), text('branch', 'Branch')], all.items.slice(0, 100).map((i) => ({ id: `#${i.issueId}`, kind: i.kind === 'regulatory' ? 'Regulatory' : 'Customer', source: i.source, category: i.category, member: `${i.member} (…${i.last4})`, age: i.ageDays, due: `${day(i.resolveBy)}${i.overdue ? ', overdue' : ''}`, owner: i.owner ?? 'Unassigned', branch: i.branch })))],
      };
    },
    async predictive() {
      // The same people Relationship Manager counts: members (or customers) with a home branch, in purview.
      const scope = ` JOIN cdm_party p ON p.party_id = s.party_id JOIN cdm_location b ON b.int_id = p.primary_branch_id WHERE p.is_member = 1${ctx.purviewBranches ? ' AND b.name IN (?)' : ''}`;
      const [bands] = (await pool.query(`SELECT s.score, COUNT(*) AS n, MAX(s.model_version) AS model, MAX(s.run_date) AS run FROM cdm_attrition_score s${scope} GROUP BY s.score`, ctx.purviewBranches ? [ctx.purviewBranches.length ? ctx.purviewBranches : ['']] : [])) as unknown as [{ score: number; n: number; model: string; run: unknown }[]];
      const by = (band: string) => bands.filter((b) => attritionBand(b.score) === band).reduce((n, b) => n + Number(b.n), 0);
      const model = bands[0]?.model ?? '—';
      const run = String(bands[0]?.run instanceof Date ? (bands[0].run as Date).toISOString() : bands[0]?.run ?? '').slice(0, 10);
      const pred = new PredictiveService(pool);
      const [watch, certificates, suggest, success] = await Promise.all([new CollectionsService(pool).watchlist(ctx), deps.retention ? retention.maturing({ days: 90, atRiskOnly: true }, ctx) : null, pred.suggestions(ctx).catch(() => null), pred.successes(ctx).catch(() => null)]);
      const p1 = (n: number) => `${n.toFixed(1)}%`;
      // The trained attrition model beside the rule score: its bands each month and who left next.
      const attr = new AttritionModelService(pool);
      const mdl = await attr.active().catch(() => null);
      const mdlHist = mdl ? await attr.history(mdl.modelId, ctx.purviewBranches).catch(() => []) : [];
      const lastMonth = mdlHist.at(-1)?.month;
      const modelBlocks = mdl
        ? [
            table(`Trained attrition model v${mdl.version}: each band, and who left by the next month-end`, 'model.history', [text('month', 'Month-end'), text('band', 'Band'), { field: 'members', headerName: deps.person === 'member' ? 'Members' : 'Customers', type: 'count' }, text('expected', 'Expected to leave by next month-end'), text('left', 'Left by next month-end'), text('expected90', 'Expected to leave in 90 days')], mdlHist.map((h) => ({ month: modelMonthLabel(h.month), band: h.band, members: h.members, expected: p1(h.avgMonth * 100), expected90: p1(h.avg90 * 100), left: h.month === lastMonth ? 'Not yet known' : `${h.leftNext.toLocaleString('en-US')} (${p1(h.members ? (h.leftNext / h.members) * 100 : 0)})` }))),
          ]
        : [];
      // The trained next-best-product model beside the seeded suggestions: each product's model and its bands.
      const nbp = await new NextProductModelService(pool).summary(ctx.purviewBranches).catch(() => null);
      const nbpBlocks = nbp?.length
        ? [table(`Trained next-best-product model v${nbp[0]!.version}: each product, checked on months it never saw`, 'nbp.models', [text('product', 'Product'), text('auc', 'AUC'), text('top', 'Top 10% caught'), { field: 'high', headerName: 'High this month', type: 'count' }, { field: 'medium', headerName: 'Medium', type: 'count' }], nbp.map((m) => ({ product: m.product, auc: m.metrics.auc.toFixed(2), top: p1(m.metrics.captured10 * 100), high: m.high, medium: m.medium })))]
        : [];
      // How long they stay: the retention curve's milestones, and the deposits the survival model puts at risk over the next year.
      const sv = new SurvivalModelService(pool, deps.person === 'customer' ? 'bank' : 'credit_union');
      const [curve, risk] = await Promise.all([sv.curves('all', ctx.purviewBranches).catch(() => null), sv.atRisk({ limit: 1, purviewBranches: ctx.purviewBranches }).catch(() => null)]);
      const svAll = curve?.groups[0];
      const svBlocks = svAll
        ? [
            table(
              `How long ${deps.person}s stay: still here after joining${risk ? `, and deposits at risk over the next year (survival model v${risk.model.version})` : ''}`,
              'sv.curves',
              [text('m12', 'After 1 year'), text('m36', 'After 3 years'), text('m60', 'After 5 years'), text('m120', 'After 10 years'), text('median', 'Half have left by'), ...(risk ? [text('leave', 'Expected to leave in 12 months'), { field: 'atRisk', headerName: 'Deposits at risk', type: 'currency' as const }] : [])],
              [{ m12: p1(svAll.at[12]! * 100), m36: p1(svAll.at[36]! * 100), m60: p1(svAll.at[60]! * 100), m120: p1(svAll.at[120]! * 100), median: svAll.median === null ? 'More than 30 years' : `${(svAll.median / 12).toFixed(1)} years`, ...(risk ? { leave: risk.branches.reduce((s, b) => s + b.leave, 0).toLocaleString('en-US', { maximumFractionDigits: 0 }), atRisk: Math.round(risk.branches.reduce((s, b) => s + b.atRisk, 0)) } : {}) }],
            ),
          ]
        : [];
      // DI's Products to Suggest and Successful Suggestions: the model across the book, and whether it was right.
      const suggestBlocks = suggest ? [table(`Products to suggest, by deposit balance (score ${suggest.minLikelihood} or more)`, 'pred.suggest', [text('product', 'Product'), ...BALANCE_BANDS.map((b, i) => ({ field: `b${i}`, headerName: b, type: 'count' as const })), { field: 'total', headerName: 'Total', type: 'count' as const }], suggest.products.map((p) => ({ product: p.product, ...Object.fromEntries(BALANCE_BANDS.map((b, i) => [`b${i}`, p.byBand[b]])), total: p.total })))] : [];
      const successBlocks = success ? [table('Successful suggestions, by product', 'pred.success.products', [text('product', 'Product'), { field: 'suggested', headerName: 'Suggested', type: 'count' }, { field: 'opened', headerName: 'Opened within 90 days', type: 'count' }, text('rate', 'Taken up')], success.products.map((r) => ({ product: r.label, suggested: r.suggested, opened: r.opened, rate: p1(r.ratePct) }))), table('Taken up, by score', 'pred.success.scores', [text('score', 'Score'), { field: 'suggested', headerName: 'Suggested', type: 'count' }, { field: 'opened', headerName: 'Opened', type: 'count' }, text('rate', 'Taken up')], success.scores.map((r) => ({ score: r.label, suggested: r.suggested, opened: r.opened, rate: p1(r.ratePct) })))] : [];
      return {
        title: 'Predictive Analytics',
        lede: `Scores from the attrition model${/\d/.test(model) ? ` (version ${model.replace(/^\D+/, '')})` : ''}, run ${day(run)}. A score of 7 or more is high risk of leaving, 4 to 6 medium.`,
        take: { headline: `${by('High').toLocaleString('en-US')} ${deps.person}s are at high risk of leaving and ${by('Medium').toLocaleString('en-US')} at medium risk. ${watch.count.toLocaleString('en-US')} current loans show stress.`, action: { label: 'Who’s at risk of leaving?', ask: `Find ${deps.person}s at risk of leaving and draft follow-ups` } },
        tiles: [{ label: 'High risk of leaving', value: by('High').toLocaleString('en-US'), tone: 'danger', ask: `Find ${deps.person}s at risk of leaving and draft follow-ups` }, { label: 'Medium risk', value: by('Medium').toLocaleString('en-US'), tone: 'warning' }, { label: 'Loans showing stress', value: watch.count.toLocaleString('en-US') }, ...(certificates ? [{ label: 'Certificates at risk, 90 days', value: usd(certificates.atRisk.dollars), detail: `${certificates.atRisk.count} certificates` } satisfies AppTile] : []), ...(suggest ? [{ label: 'High-scoring suggestions', value: suggest.total.toLocaleString('en-US'), ask: 'Show products to suggest by balance' } satisfies AppTile] : []), ...(success ? [{ label: 'Suggestions taken up', value: p1(success.total.ratePct), detail: `${success.total.opened.toLocaleString('en-US')} of ${success.total.suggested.toLocaleString('en-US')}`, ask: 'Which suggestions were taken up?' } satisfies AppTile] : [])],
        prompts: [`Find ${deps.person}s at risk of leaving and draft follow-ups`, ...(mdl ? ['How good is the attrition model?', 'Who does the attrition model say will leave?'] : []), ...(nbpBlocks.length ? ['How good is the next-best-product model?'] : []), 'Show products to suggest by balance', 'Which suggestions were taken up?', 'Show the early-warning list', ...(deps.retention ? ['Which certificates mature in the next 90 days and are at risk?'] : [])],
        ...(mdl ? { notice: `Two scores sit side by side. The attrition score (0 to 10) is fixed weighted rules. The trained model, v${mdl.version}, learned from ${modelMonthLabel(mdl.trainFrom)} to ${modelMonthLabel(mdl.trainTo)} and was checked on the three months after: its top 10% held ${p1(mdl.metrics.captured10 * 100)} of those who left.` } : {}),
        blocks: [...modelBlocks, ...nbpBlocks, ...svBlocks, bar(`${deps.person === 'member' ? 'Members' : 'Customers'} by attrition score`, 'predictive.scores.distribution', [...bands].sort((a, b) => a.score - b.score).map((b) => [String(b.score), Number(b.n)]), 'count', deps.person === 'member' ? 'Members' : 'Customers', '7 or more is high risk'), table('Attrition score distribution', 'predictive.scores.distribution', [{ field: 'score', headerName: 'Score', type: 'number' }, text('band', 'Band'), { field: 'members', headerName: deps.person === 'member' ? 'Members' : 'Customers', type: 'count' }], [...bands].sort((a, b) => b.score - a.score).map((b) => ({ score: b.score, band: attritionBand(b.score), members: Number(b.n) }))), ...suggestBlocks, ...successBlocks, table('Loan stress signals', 'collections.watchlist.signals', [text('label', 'Signal'), { field: 'count', headerName: 'Loans', type: 'count' }], watch.signals.map((s) => ({ label: s.label, count: s.count })))],
      };
    },
    async dq() {
      const checks = await operations.checks(false);
      const dims = [...new Set(checks.items.map((c) => c.dimension))];
      const domains = [...new Set(checks.items.map((c) => c.domain))];
      const passed = (list: typeof checks.items) => `${list.filter((c) => c.passed).length} of ${list.length}`;
      // A check that passed nine days ago says nothing about today: the page dates its checks and,
      // when no build has run since, says the timeliness result is out of date.
      const build = await operations.build();
      return {
        title: 'Data Quality',
        lede: build.stale
          ? `Checks from the build that finished ${day(build.finishedOn)}. No build has run for ${build.ageDays} days, so these results, timeliness included, are out of date.`
          : `Checks from the build that finished ${day(build.finishedOn)}, across six dimensions and by data domain.`,
        take: { headline: checks.failed ? `${count(checks.failed, 'check')} failed of ${checks.total}: ${checks.items.filter((c) => !c.passed).map((c) => `${c.name} (${c.rowsFailed.toLocaleString('en-US')} rows)`).join(', ')}.` : `All ${checks.total} checks passed.`, action: { label: 'Where does 60+ delinquency come from?', ask: 'Where does 60+ delinquency come from?' } },
        tiles: dims.map((d) => { const own = checks.items.filter((c) => c.dimension === d); const late = d === 'Timeliness' && build.stale; return { label: `${d} checks passed`, value: passed(own), ...(late ? { detail: `Out of date: no build for ${build.ageDays} days` } : {}), tone: own.some((c) => !c.passed) ? ('danger' as const) : late ? ('warning' as const) : ('neutral' as const) }; }),
        prompts: ['Which checks failed?', 'Where does 60+ delinquency come from?'],
        blocks: [table('By domain', 'dq.status_report', [text('domain', 'Domain'), text('passed', 'Passed'), { field: 'rows', headerName: 'Rows failing', type: 'count' }], domains.map((d) => { const own = checks.items.filter((c) => c.domain === d); return { domain: d, passed: passed(own), rows: own.reduce((n, c) => n + c.rowsFailed, 0) }; })), table('Checks', 'dq.status_report', [text('name', 'Check'), text('result', 'Result'), text('domain', 'Domain'), text('dimension', 'Dimension')], checks.items.map((c) => ({ domain: c.domain, dimension: c.dimension, name: c.name, result: c.passed ? 'Passed' : `Failed, ${c.rowsFailed} rows` })))],
      };
    },
    async gl() {
      const svc = new GlService(pool);
      const meta = await svc.meta();
      const [bs, is, mtd, budget, budgetYtd] = await Promise.all([svc.statement('BS', { compare: 'prior_month' }), svc.statement('IS', { compare: 'prior_month' }), svc.statement('BS', { day: meta.latestDay, compare: 'prior_month' }), svc.budget({ by: 'department' }), svc.budget({ by: 'department', ytd: true })]);
      const short = (n: number) => (Math.abs(n) >= 1e9 ? `$${(n / 1e9).toFixed(2)}B` : Math.abs(n) >= 1e6 ? `$${(n / 1e6).toFixed(1)}M` : usd(n));
      const t = bs.totals as { assets: number[]; liabilities: number[]; equity: number[] };
      const n = is.totals as { income: number[]; expenses: number[]; net: number[] };
      const over = budgetYtd.lines.filter((l) => l.type === 'expense' && !l.favorable).sort((a, b) => b.variance - a.variance);
      const statement = (x: typeof bs, title: string) => {
        const cols = [text('line', 'Group'), ...x.periods.map((p, i) => ({ field: `v${i}`, headerName: p, type: 'currency' as const }))];
        const out: Record<string, string | number>[] = [];
        for (const side of x.kind === 'BS' ? ['Assets', 'Liabilities', 'Equity'] : ['Income', 'Expenses']) {
          for (const g of x.groups.filter((gr) => gr.side === side)) out.push({ line: g.group, ...Object.fromEntries(g.values.map((v, i) => [`v${i}`, Math.round(v)])) });
          const tot = x.kind === 'BS' ? (x.totals as typeof t)[side.toLowerCase() as 'assets'] : (x.totals as typeof n)[side === 'Income' ? 'income' : 'expenses'];
          out.push({ line: `Total ${side.toLowerCase()}`, ...Object.fromEntries(tot.map((v, i) => [`v${i}`, Math.round(v)])) });
        }
        if (x.kind === 'IS') out.push({ line: 'Net income', ...Object.fromEntries((x.totals as typeof n).net.map((v, i) => [`v${i}`, Math.round(v)])) });
        return table(title, 'gl.statement', cols, out);
      };
      const budgetTable = (b: typeof budget) => table(`Budget against actual by department, ${b.label}`, 'gl.budget', [text('name', 'Department'), text('type', 'Type'), { field: 'actual', headerName: 'Actual', type: 'currency' }, { field: 'budget', headerName: 'Budget', type: 'currency' }, { field: 'variance', headerName: 'Variance', type: 'currency' }, text('pct', '%'), text('fav', '')], b.lines.map((l) => ({ name: l.name, type: l.type === 'income' ? 'Income' : 'Expense', actual: Math.round(l.actual), budget: Math.round(l.budget), variance: Math.round(l.variance), pct: l.pct === null ? '' : `${l.pct > 0 ? '+' : ''}${l.pct.toFixed(1)}%`, fav: l.favorable ? 'Favorable' : 'Unfavorable' })));
      return {
        title: 'General Ledger',
        lede: `Statements from the general ledger, ${bs.scope.charAt(0).toLowerCase()}${bs.scope.slice(1)}. September 30 ties to the Call Report. ${new Date(`${meta.openMonth}T00:00:00Z`).toLocaleDateString('en-US', { month: 'long', timeZone: 'UTC' })} is open, with daily balances through ${day(meta.latestDay)}. Journal entries are kept for September and October.`,
        take: { headline: `Net income was ${short(n.net[0]!)} in ${is.periods[0]} and ${short(n.net.at(-1)!)} year to date.${over.length ? ` ${over[0]!.name} is ${over[0]!.pct?.toFixed(1)}% over budget for the year, ${short(over[0]!.variance)}.` : ' Every department is within budget for the year.'}`, action: { label: 'Which departments are over budget?', ask: 'Which departments are over budget this year?' } },
        tiles: [
          { label: `Total assets, ${bs.periods[0]}`, value: short(t.assets[0]!) },
          { label: `Total assets, ${day(meta.latestDay)}`, value: short((mtd.totals as typeof t).assets[0]!) },
          { label: `Net income, ${is.periods[0]}`, value: short(n.net[0]!) },
          { label: 'Net income, year to date', value: short(n.net.at(-1)!), detail: `Budget ${short(budgetYtd.totals.net.budget)}`, tone: n.net.at(-1)! >= budgetYtd.totals.net.budget ? 'neutral' : 'warning' },
          { label: 'Departments over budget, YTD', value: String(over.length), tone: over.length ? 'warning' : 'neutral', ask: 'Which departments are over budget this year?' },
        ],
        prompts: ['Which departments are over budget this year?', 'Show the balance sheet by account', 'Show the income statement for the last six months', `Show the balance sheet as of October ${Number(meta.latestDay.slice(8))}`, 'Show the journal entries for marketing in September', 'Show budget against actual by cost center'],
        blocks: [statement(bs, `Balance sheet, ${bs.periods[0]}`), statement(is, `Income statement, ${is.periods[0]}`), budgetTable(budgetYtd), budgetTable(budget)],
      };
    },
    async coremap() {
      // Kinective's standard Symitar columns, locked, and this institution's own, with what's not mapped yet.
      const svc = deps.sources ?? new SourceService(pool, { secretKey: secretKeyFrom(), allowedHosts: [] });
      const all = await svc.columnMaps().catch(() => []);
      const custom = all.filter((r) => r.origin === 'Custom');
      const standard = all.filter((r) => r.origin === 'Kinective');
      const connected = (await svc.connections().catch(() => [])).length > 0;
      const suggestions = connected ? await svc.suggestColumnMaps().catch(() => []) : [];
      const target = (t: string) => ({ members: 'Members', deposits: 'Deposit accounts', loans: 'Loans' })[t] ?? t;
      const kind = (t?: string) => (t === 'flag' ? 'Yes or no' : t ? title(t) : '—');
      return {
        title: 'Core mapping',
        lede: 'How the core’s columns become DI’s. Kinective’s standard columns are locked; your institution’s own, such as Symitar tracking records, are added by asking DI, tried on real rows and approved before they’re used.',
        take: {
          headline: custom.length
            ? `${count(standard.length, 'standard column')} from Kinective and ${count(custom.length, 'custom column')} of your own.${suggestions.length ? ` ${count(suggestions.length, 'tracking field')} with values ${suggestions.length === 1 ? 'isn’t' : 'aren’t'} mapped yet.` : ''}`
            : `${count(standard.length, 'standard column')} from Kinective, and none of your own yet.${suggestions.length ? ` ${count(suggestions.length, 'tracking field')} in the core ${suggestions.length === 1 ? 'has' : 'have'} values DI doesn’t read.` : ''}`,
          action: suggestions.length ? { label: 'Suggest mappings', ask: 'What core fields aren’t mapped yet?' } : { label: 'Map a field', ask: 'Show the custom mappings' },
        },
        tiles: [{ label: 'Standard columns', value: String(standard.length), detail: 'Kinective, locked' }, { label: 'Custom columns', value: String(custom.length) }, { label: 'Not mapped yet', value: String(suggestions.length), ...(suggestions.length ? { tone: 'warning' as const, ask: 'What core fields aren’t mapped yet?' } : {}) }],
        prompts: ['What core fields aren’t mapped yet?', 'Show the custom mappings', 'Pull from the Symitar replica now'],
        ...(connected ? {} : { notice: 'Connect the core replica first: a mapping is tried on the core’s real rows before it’s saved.' }),
        blocks: [
          ...(custom.length
            ? [{ ...openList(custom.map((c) => ({ id: `map_${c.mapId}`, title: `${c.label} · ${target(c.target)}`, subtitle: `${c.source} · ${kind(c.valueType)} · ${(c.filled ?? 0).toLocaleString('en-US')} with a value · added by ${c.addedBy ?? '—'}${c.addedOn ? `, ${day(c.addedOn)}` : ''}`, icon: 'database' as const, badge: { label: 'Custom', tone: 'accent' as const }, actions: [{ label: 'Remove', link: `/c/new?q=${encodeURIComponent(`Remove the ${c.label} mapping`)}` }] }))), title: 'Your custom mappings' } as Block]
            : []),
          ...(suggestions.length
            ? [{ ...openList(suggestions.map((x, i) => ({ id: `sug_${i}`, title: x.label, subtitle: `${x.filled.toLocaleString('en-US')} members with a value, such as ${x.samples.slice(0, 3).join(', ')} · ${kind(x.valueType)}`, icon: 'alert' as const, badge: { label: 'Not mapped', tone: 'warning' as const }, why: x.why, actions: [{ label: 'Try it', link: `/c/new?q=${encodeURIComponent(`Try mapping ${x.expression} to ${x.label} as ${x.valueType === 'flag' ? 'a yes or no' : x.valueType}`)}` }] }))), title: 'In the core, not mapped yet' } as Block]
            : []),
          table('Kinective’s standard mapping (locked)', 'coremap.list', [text('target', 'In DI'), text('field', 'DI column'), text('source', 'From the core'), text('how', 'As'), text('by', 'Mapped by')], standard.map((r) => ({ target: target(r.target), field: r.field, source: r.source, how: r.how, by: 'Kinective, locked' }))),
        ],
      };
    },
    async cfo() {
      // A bank's finance page: capital, earnings and credit quality from the catalog, with plan and peers.
      if (!deps.bank || !deps.semantic) return { title: 'CFO Scorecard', lede: 'The CFO Scorecard is for banks. A credit union’s finance figures are on the Board report.', take: { headline: 'The CFO Scorecard is for banks.' }, tiles: [], prompts: ['Show the board report'], blocks: [] };
      const s = await cfoScorecard(deps.semantic, pool);
      const pc = (n: number | null, places: number) => (n === null ? '—' : `${n.toFixed(places)}%`);
      const tone = (r: string) => (r === 'Concern' ? ('danger' as const) : r === 'Watch' ? ('warning' as const) : ('neutral' as const));
      const ask: Record<string, string> = { unrealized_loss_to_tier1: 'What are our unrealized losses on securities?', tbv_per_share_growth: 'What’s our EPS and tangible book value per share, and is TBV falling?', allowance_to_cecl_estimate: 'Is our allowance enough under CECL?', uninsured_deposit_ratio: 'How much of our deposits are uninsured?', loan_to_share_ratio: 'Is our loan-to-deposit ratio too low or too high?', cet1_ratio: 'What are our Basel III ratios?', net_worth_ratio: 'Should we stay in the CBLR?', net_interest_margin: 'Why is our net interest margin below plan?', nii_growth: 'Why did net interest income change?', non_interest_income_share: 'How much of our revenue doesn’t depend on rates?', return_on_equity: 'Chart our return on equity by quarter', return_on_assets: 'What drives our return on assets?', efficiency_ratio: 'What does it cost us to make $1?', npl_ratio: 'What is our NPL ratio and net charge-off rate?', net_charge_off_ratio: 'Why are net charge-offs above peers?', allowance_coverage: 'Is our allowance enough for our nonperforming loans?' };
      const chart = (titleText: string, op: string, metrics: string[]): Block | null => {
        const ls = s.lines.filter((l) => metrics.includes(l.metric) && l.trend.length);
        if (!ls.length) return null;
        const periods = ls[0]!.trend.map((t) => t.period);
        return { id: blockId(), type: 'chart', version: '2.0.0', title: titleText, provenance: { agent: 'DI', operations: [op], sources: [{ kind: 'table', label: 'FFIEC 051 Call Report values', ref: 'table:cr_value' }] }, freshness: { kind: 'workflow_event' }, data: { chartType: 'line', dataset: { dimensions: [{ name: 'period', displayName: 'Quarter', type: 'ordinal' }, ...ls.map((l) => ({ name: l.metric, displayName: l.label, type: 'number' as const }))], source: periods.map((p, i) => [p, ...ls.map((l) => (l.trend[i]?.value === null || l.trend[i]?.value === undefined ? null : Math.round(l.trend[i]!.value! * 100) / 100))]) }, series: ls.map((l) => ({ name: l.label, encode: { x: 'period', y: l.metric } })), axes: { y: [{ unit: 'percent' }] }, legend: ls.length > 1 } } as Block;
      };
      return {
        title: 'CFO Scorecard',
        lede: `Capital, earnings and credit quality for ${s.quarter}, from the Call Report, against plan, peers and regulatory minimums. Each figure is the catalog’s, so it matches DI’s answers.`,
        take: { headline: s.headline, action: { label: 'What should I look at?', ask: 'Which CFO measures need attention, and why?' } },
        tiles: s.lines.filter((l) => l.metric !== 'allowance_coverage').map((l) => ({ label: l.label, value: pc(l.now, l.places), detail: l.cecl ? `$${(l.cecl.booked / 1e6).toFixed(2)}M booked · DI $${(l.cecl.estimate / 1e6).toFixed(2)}M` : l.floor ? `${l.floor.tile}: ${pc(l.floor.value, l.places)}` : l.levels ? `Watch above ${l.levels.watch}%` : l.growth ? `Watch below ${l.growth.watch}%${l.dollars ? ` · ${`$${(l.dollars.now / 1e6).toFixed(1)}M`} a year` : ''}` : l.band ? `Band ${l.band.low}–${l.band.high}%${l.plan !== null ? ` · plan ${pc(l.plan, l.places)}` : ''}` : l.plan !== null ? `Plan ${pc(l.plan, l.places)}${l.peer !== null ? ` · peers ${pc(l.peer, l.places)}` : ''}` : l.yearAgo !== null ? `A year ago ${pc(l.yearAgo, l.places)}` : undefined, tone: tone(l.read), ...(l.read !== 'Strong' && ask[l.metric] ? { ask: ask[l.metric] } : {}) })),
        prompts: ['What are our Basel III ratios?', 'How much did our net interest income grow?', 'What is our NPL ratio and net charge-off rate?'],
        blocks: [
          table('Scorecard', 'cfo.scorecard', [text('group', 'Area'), text('measure', 'Measure'), text('now', s.quarter || 'Now'), text('yearAgo', 'A year ago'), text('plan', 'Plan'), text('peer', 'Peers'), text('read', 'DI’s read'), text('why', 'Why')], s.lines.map((l) => ({ group: l.group, measure: l.label, now: pc(l.now, l.places), yearAgo: pc(l.yearAgo, l.places), plan: l.floor ? `${pc(l.floor.value, l.places)} (min.)` : pc(l.plan, l.places), peer: pc(l.peer, l.places), read: l.read, why: l.why }))),
          ...[chart('Capital, last five quarters', 'cfo.capital', ['cet1_ratio', 'net_worth_ratio']), chart('Margin and returns on assets', 'cfo.earnings', ['net_interest_margin', 'return_on_assets']), chart('Return on equity', 'cfo.roe', ['return_on_equity']), chart('Loan-to-deposit ratio', 'cfo.ltd', ['loan_to_share_ratio']), chart('Credit quality', 'cfo.credit', ['npl_ratio', 'net_charge_off_ratio'])].filter((b): b is Block => b !== null),
        ],
      };
    },
    async tasks() {
      const svc = new TaskService(pool);
      const m = await svc.mine({ userId: deps.user.id, name: deps.user.name, employeeId: deps.employeeId }, ctx);
      const time = deps.modules.includes('mytime') ? await svc.hours(deps.user.id) : null;
      const first = m.items[0];
      // A person's own tasks read as "Personal"; the source column and per-source tiles only appear when work comes from more than one place.
      const sourceName = (x: string) => (x === 'Task' ? 'Personal' : x);
      const several = m.bySource.length > 1;
      const fromBuild = m.bySource.some((x) => /onboarding/i.test(x.source));
      return {
        title: 'To-dos',
        lede: `Everything open for you${several ? ', from every source' : ''}. Past due counts from today${fromBuild ? `; onboarding work is from the build that finished ${day(m.asOf)}` : ''}.`,
        take: { headline: m.items.length ? `${count(m.items.length, 'item')} open${m.late ? `, ${m.late} past due` : ''}. ${first ? `First: ${first.title}.` : ''}` : 'You have nothing open.', action: { label: 'Add a to-do', ask: 'Create a to-do to ' } },
        tiles: [{ label: 'Open', value: String(m.items.length) }, ...(several ? m.bySource.map((x) => ({ label: sourceName(x.source), value: String(x.count) })) : []), { label: 'Past due', value: String(m.late), tone: m.late ? ('danger' as const) : ('neutral' as const) }, ...(time?.month ? [{ label: `Hours, ${new Intl.DateTimeFormat('en-US', { month: 'long', timeZone: 'UTC' }).format(new Date(`${time.month}-15T00:00:00Z`))}`, value: String(time.total) } satisfies AppTile] : [])],
        prompts: ['What are my to-dos today?', ...(time ? ['Show my hours this month'] : [])],
        blocks: [openList(m.items.map((i) => {
          const late = Boolean(i.due && i.due < m.today);
          const ask = (q: string) => `/c/new?q=${encodeURIComponent(q)}`;
          // A person's own task is finished through DI (an approval records it); work from elsewhere opens where it lives.
          const actions = i.taskId !== undefined ? [{ label: 'Mark done', link: ask(`Mark the ${i.title} to-do done`) }, { label: 'Ask DI', link: ask(`What do I need for “${i.title}”?`) }] : [{ label: 'Open', link: i.link }];
          return { id: i.ref, title: i.title, subtitle: [several ? sourceName(i.source) : null, i.due ? `Due ${day(i.due)}` : 'No due date'].filter(Boolean).join(' · '), icon: 'task' as const, ...(late ? { badge: { label: 'Past due', tone: 'danger' as const } } : i.status !== 'Open' ? { badge: { label: i.status, tone: 'neutral' as const } } : {}), actions };
        })), ...(time?.month ? [table(`My hours, ${monthName(time.month)}`, 'time.summary', [text('project', 'Project'), { field: 'hours', headerName: 'Hours', type: 'number' }], time.byProject)] : [])],
      };
    },
    async integrations() {
      const build = await operations.build();
      const late = build.uploads.filter((u) => u.late);
      // Direct core connections, once the tenant has the source tables. Listing needs no key.
      const connections = await new SourceService(deps.pool, { secretKey: secretKeyFrom(), allowedHosts: [] }).connections().catch(() => []);
      const feeding = connections.find((c) => c.inUse);
      const published = await new BuildService(deps.pool, () => deps.pool, new SourceService(deps.pool, { secretKey: secretKeyFrom(), allowedHosts: [] })).builds().catch(() => []);
      // API connections and their request log, once the tenant has the API tables.
      const apiSvc = new ApiService(deps.pool, { secretKey: secretKeyFrom(), allowedHosts: apiHosts() });
      const [apis, apiLog] = await Promise.all([apiSvc.connections().catch(() => []), apiSvc.log({ limit: 10 }).catch(() => [])]);
      // Off-core loans: listing needs no build account, so none is given.
      const offSvc = new OffcoreService(deps.pool, deps.person === 'customer' ? 'bank' : 'credit_union', () => {
        throw new Error('Listing only');
      }, '');
      const [offFeeds, bySource] = await Promise.all([offSvc.feeds().catch(() => []), offSvc.bySource().catch(() => [])]);
      return {
        title: 'Integrations',
        lede: `Where the data comes from, and how the latest loads went. Data as of ${day(build.asOf)}.`,
        take: { headline: (build.stale ? `No new build for ${build.ageDays} days; the latest finished ${day(build.finishedOn)}, with data as of ${day(build.asOf)}. ` : '') + (late.length ? `${count(late.length, 'source')} arrived late: ${late.map((u) => `${u.source}, due ${u.dueBy}, arrived ${u.arrived}`).join('; ')}. The build ${build.state} with what was there.` : `Every source arrived on time, and the build ${build.state}.`), action: { label: 'Which data files arrived late?', ask: 'Which uploaders missed their late-file time?' } },
        // The column mapping behind the core connection has its own page.
        links: [{ label: 'Core mapping', to: '/integrations/mappings' }],
        tiles: [{ label: 'Sources', value: String(build.uploads.length) }, { label: 'Late', value: String(late.length), tone: late.length ? 'warning' : 'neutral' }, build.stale ? { label: 'Since the last build', value: `${build.ageDays} days`, detail: `Finished ${day(build.finishedOn)}`, tone: 'danger' as const } : { label: 'Last build', value: title(build.state), detail: day(build.asOf) }],
        prompts: ['Which uploaders missed their late-file time?', build.stale ? 'Why hasn’t a new build run?' : 'Did last night’s build finish?'],
        notice: `Connect the core’s reporting replica below with a read-only login: DI tests it, maps its tables and checks every row before anything changes. Or load a CSV or Excel file into a table of your own.${feeding ? ` Members, deposits and loans come from the ${feeding.name} each time you publish its pull.` : ''}`,
        blocks: [
          ...(connections.length
            ? [
                table(
                  'Core connections',
                  'src.connections',
                  [text('name', 'Connection'), text('core', 'Core'), text('tables', 'Tables'), text('schedule', 'Schedule'), text('last', 'Last pull'), text('use', 'Builds use it')],
                  connections.map((c) => ({ name: c.name, core: `${c.system.label} · ${c.login}, read-only`, tables: c.tables.map((t) => t.label).join(', '), schedule: c.schedule, last: c.lastRun ? `${c.lastRun.state === 'Done' ? c.lastRun.rows.toLocaleString('en-US') + ' rows' : c.lastRun.state}, ${day(c.lastRun.at)} ${c.lastRun.at.slice(11, 16)} UTC` : 'Not yet', use: c.inUse ? `Since ${day(c.inUseSince ?? '')}` : 'Not yet' })),
                ),
              ]
            : []),
          ...(published.length
            ? [
                table(
                  'Builds published from the core',
                  'src.builds',
                  [text('at', 'Published'), text('source', 'From'), text('asOf', 'Data as of'), { field: 'records', headerName: 'Records changed', type: 'count' }, text('by', 'Approved by'), text('state', 'State')],
                  published.slice(0, 10).map((b) => ({ at: `${day(b.publishedAt)} ${b.publishedAt.slice(11, 16)}`, source: b.connection, asOf: day(b.asOf), records: b.tables.reduce((x, y) => x + y.changed + y.added + y.removed, 0), by: b.publishedBy, state: b.state === 'published' ? 'In use' : `Taken back by ${b.undoneBy ?? '—'}` })),
                ),
              ]
            : []),
          ...(apis.length ? [table('API connections', 'api.connection.list', CONNECTION_COLUMNS, connectionRows(apis))] : []),
          ...(apiLog.length ? [table('Request log', 'api.log.list', LOG_COLUMNS, logRows(apiLog))] : []),
          ...(offFeeds.length
            ? [
                table('Off-core loans', 'offcore.feed.list', [text('name', 'Spreadsheet'), text('servicer', 'Servicer'), text('asOf', 'As of'), { field: 'loans', headerName: 'Loans', type: 'count' }, { field: 'balance', headerName: 'Balance', type: 'currency' }, { field: 'skipped', headerName: 'Rows not loaded', type: 'count' }, text('loaded', 'Loaded')], offFeeds.map((f) => ({ name: f.name, servicer: f.servicer ?? '—', asOf: f.asOf ? day(f.asOf) : '—', loans: f.loans, balance: f.balance, skipped: f.skipped, loaded: f.loadedAt ? `${day(f.loadedAt.slice(0, 10))} by ${f.loadedBy ?? '—'}` : '—' }))),
                table('Loans by source', 'offcore.by_source', [text('source', 'Source'), { field: 'loans', headerName: 'Loans', type: 'count' }, { field: 'balance', headerName: 'Balance', type: 'currency' }], bySource.map((x) => ({ source: x.source, loans: x.loans, balance: x.balance }))),
              ]
            : []),
          table('Data sources', 'ingestion.sources', [text('source', 'Source'), text('method', 'How it arrives'), text('dueBy', 'Due by'), text('arrived', 'Arrived'), text('state', 'Last load')], build.uploads.map((u) => ({ source: u.source, method: u.source === 'Core extract' && feeding ? `Replaced by the ${feeding.name}, when its pull is published` : u.method, dueBy: u.dueBy, arrived: u.arrived, state: u.late ? 'Late' : 'On time' }))),
        ],
      };
    },
    async classes() {
      const list = await operations.classes();
      return {
        title: 'Classes',
        lede: 'Roles, what each can do in DI, and who holds them.',
        take: { headline: `${count(list.length, 'class', 'classes')} and ${list.reduce((n, c) => n + c.active, 0)} active users. Ask DI who can do something, or why someone can’t.`, action: { label: 'Who can approve incentives?', ask: 'Who can approve incentives?' } },
        tiles: list.map((c) => ({ label: c.userClass, value: String(c.active) })),
        prompts: ['Who can approve incentives?', 'Why can’t Sofia Ruiz approve incentives?'],
        notice: 'Read only. Changing what a class can do isn’t built yet; changing a person’s user goes through DI with an approval.',
        blocks: [table('Classes', 'iam.class.list', [text('userClass', 'Class'), text('capabilities', 'Can'), { field: 'active', headerName: 'Active users', type: 'count' }, { field: 'locked', headerName: 'Locked', type: 'count' }], list.map((c) => ({ userClass: c.userClass, capabilities: c.capabilities.join(', '), active: c.active, locked: c.locked })))],
      };
    },
    async wfbuilder() {
      const defs = await new WorkflowDefService(pool).list();
      const live = defs.filter((d) => d.status === 'Active');
      const drafts = defs.filter((d) => d.status === 'Draft');
      const types = await new WorksheetService(pool).list().catch(() => []);
      return {
        title: 'Workflow Builder',
        lede: 'Workflow definitions: fields, stages and routing. Describe a workflow or a change; it becomes a draft, and nothing is live until it’s published.',
        take: { headline: `${count(live.length, 'live workflow')}${drafts.length ? ` and ${count(drafts.length, 'draft')}: ${drafts.map((d) => d.name).join(', ')}` : ''}. ${live.reduce((n, d) => n + d.openItems, 0)} open items run on them.`, action: { label: 'Try a sample workflow', ask: 'Create a workflow for branch maintenance requests with category, location, urgency and photo, routed to Facilities by location' } },
        tiles: [{ label: 'Live', value: String(live.length) }, { label: 'Drafts', value: String(drafts.length), tone: drafts.length ? 'warning' : 'neutral' }, { label: 'Open items', value: String(live.reduce((n, d) => n + d.openItems, 0)) }],
        prompts: ['Create a workflow for branch maintenance requests with category, location, urgency and photo, routed to Facilities by location', 'Add a "Waiting on member" stage between Active and Sold for referrals', 'Show the referral form', 'Move Best time to contact above Preferred contact method on the referral form', 'Show the worksheet for HELOC', ...drafts.map((d) => `Test the routing for the ${d.name} workflow`)],
        notice: 'Publishing records the definition and creates its queue. A stage published on the Referral workflow appears on every referral’s stage bar. Form layouts change by asking DI, with a preview of the form before you approve.',
        blocks: [table('Definitions', 'workflow.definition.list', [{ field: 'id', headerName: 'ID', type: 'number' }, text('name', 'Name'), text('status', 'Status'), { field: 'open', headerName: 'Open items', type: 'count' }, text('folder', 'Folder'), text('persistent', 'Saved fields'), text('nonPersistent', 'Form-only fields'), text('stages', 'Stages'), text('routing', 'Routing')], [...live, ...drafts].map((d) => ({ id: d.defId, name: d.name, folder: d.folder, persistent: d.spec.persistent.map((f) => f.label).join(', '), nonPersistent: d.spec.nonPersistent.map((f) => f.label).join(', ') || '—', stages: d.spec.stages.join(' → '), routing: `${d.spec.route.queue}${d.spec.route.byLocation ? ' by location' : ''}${d.spec.route.fallback ? `; fallback ${d.spec.route.fallback}` : ''}`, status: d.status === 'Draft' ? 'Draft' : `Live v${d.version}`, open: d.openItems }))), ...(types.length ? [table('Referral types (Referral Builder Worksheet)', 'referral.worksheet.list', [text('type', 'Referral type'), text('products', 'What is referred'), text('creators', 'Who creates it'), text('fields', 'Fields'), text('receives', 'Who receives it'), text('success', 'Success'), text('credit', 'Credit')], types.map((t) => ({ type: t.label, products: t.worksheet.products.join(', '), creators: t.worksheet.creators.join(', '), fields: t.fields.map((f) => f.label).join(', '), receives: t.receives, success: t.worksheet.success, credit: t.worksheet.credit })))] : [])],
      };
    },
    async rm() {
      // The same people Home counts as members (the semantic layer's member_count): members only, in purview.
      const scope = ` WHERE p.is_member = 1${ctx.purviewBranches ? ' AND b.name IN (?)' : ''}`;
      const params = ctx.purviewBranches ? [ctx.purviewBranches.length ? ctx.purviewBranches : ['']] : [];
      const who = deps.person === 'member' ? 'member' : 'customer';
      const Who = who === 'member' ? 'Members' : 'Customers';
      // The largest relationships first, with how likely each is to leave and what they'd take next.
      const [[totals], [top]] = (await Promise.all([
        pool.query(`SELECT COUNT(*) AS n, SUM(s.score >= 7) AS high, SUM(COALESCE(d.dep, 0)) AS deposits, SUM(COALESCE(l.loan, 0)) AS loans FROM cdm_party p JOIN cdm_location b ON b.int_id = p.primary_branch_id LEFT JOIN cdm_attrition_score s ON s.party_id = p.party_id LEFT JOIN (SELECT party_id, SUM(balance) AS dep FROM cdm_deposit_account WHERE close_date IS NULL GROUP BY party_id) d ON d.party_id = p.party_id LEFT JOIN (SELECT party_id, SUM(balance) AS loan FROM cdm_loan WHERE close_date IS NULL AND charge_off_date IS NULL GROUP BY party_id) l ON l.party_id = p.party_id${scope}`, params),
        pool.query(`SELECT p.party_id, p.first_name, p.last_name, b.name AS branch, p.join_date, COALESCE(d.dep, 0) AS deposits, COALESCE(l.loan, 0) AS loans, s.score, (SELECT x.product FROM cdm_suggestion x WHERE x.party_id = p.party_id AND NOT EXISTS (SELECT 1 FROM cdm_party_detail pd WHERE pd.party_id = x.party_id AND pd.deceased_date IS NOT NULL) AND ${await PredictiveService.notHeldCredit(pool)} ORDER BY x.likelihood DESC LIMIT 1) AS next FROM cdm_party p JOIN cdm_location b ON b.int_id = p.primary_branch_id LEFT JOIN cdm_attrition_score s ON s.party_id = p.party_id LEFT JOIN (SELECT party_id, SUM(balance) AS dep FROM cdm_deposit_account WHERE close_date IS NULL GROUP BY party_id) d ON d.party_id = p.party_id LEFT JOIN (SELECT party_id, SUM(balance) AS loan FROM cdm_loan WHERE close_date IS NULL AND charge_off_date IS NULL GROUP BY party_id) l ON l.party_id = p.party_id${scope} ORDER BY COALESCE(d.dep, 0) + COALESCE(l.loan, 0) DESC LIMIT 25`, params),
      ])) as unknown as [[{ n: number; high: number; deposits: number; loans: number }[]], [{ party_id: number; first_name: string; last_name: string; branch: string; join_date: unknown; deposits: number; loans: number; score: number | null; next: string | null }[]]];
      const t = totals[0] ?? { n: 0, high: 0, deposits: 0, loans: 0 };
      const n = Number(t.n);
      const high = top.filter((r) => Number(r.score ?? 0) >= 7);
      const years = (d: unknown) => Math.round(((Date.now() - new Date(d instanceof Date ? d : String(d)).getTime()) / 31_557_600_000) * 10) / 10;
      const compact = (v: number) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', notation: 'compact', maximumFractionDigits: 1 }).format(v);
      return {
        title: 'Relationship Manager',
        lede: `${Who} 360: your largest relationships, how likely each is to leave, and what they'd take next. Search to open anyone's record.`,
        take: { headline: high.length ? `${count(high.length, who)} among your 25 largest ${high.length === 1 ? 'is' : 'are'} at high risk of leaving. Start with ${high[0]!.first_name} ${high[0]!.last_name} (…${memberNumber(high[0]!.party_id).slice(-4)}), ${compact(Number(high[0]!.deposits) + Number(high[0]!.loans))} with you.` : `${count(n, who)} in your purview. None of your 25 largest is at high risk of leaving.`, action: { label: 'Who’s at risk of leaving?', ask: `Find ${who}s at risk of leaving and draft follow-ups` } },
        tiles: [{ label: `${Who} in your purview`, value: n.toLocaleString('en-US') }, { label: 'Their deposits', value: compact(Number(t.deposits)), detail: 'Wherever the account is held' }, { label: 'Their loans', value: compact(Number(t.loans)), detail: 'Open, not charged off' }, { label: 'High risk of leaving', value: Number(t.high ?? 0).toLocaleString('en-US'), tone: Number(t.high) ? 'danger' : 'neutral', ask: `Find ${who}s at risk of leaving and draft follow-ups` }],
        // The meeting to prepare is with the person the take names: the largest relationship at risk, by last 4.
        prompts: [`Find ${who}s at risk of leaving and draft follow-ups`, ...(high[0] ? [`Prepare me for my meeting with ${high[0].first_name} ${high[0].last_name}, ending ${memberNumber(high[0].party_id).slice(-4)}`] : top[0] ? [`Prepare me for my meeting with ${top[0].first_name} ${top[0].last_name}, ending ${memberNumber(top[0].party_id).slice(-4)}`] : [])],
        blocks: [table(`Largest relationships`, 'rm.relationships.top', [text('member', who === 'member' ? 'Member' : 'Customer'), text('branch', 'Branch'), { field: 'tenure', headerName: 'Tenure (yrs)', type: 'number' }, { field: 'deposits', headerName: 'Deposits', type: 'currency' }, { field: 'loans', headerName: 'Loans', type: 'currency' }, { field: 'risk', headerName: 'Attrition risk', type: 'number' }, text('next', 'Next best product')], top.map((r) => ({ member: `${r.first_name} ${r.last_name} (…${memberNumber(r.party_id).slice(-4)})`, branch: r.branch, tenure: years(r.join_date), deposits: Number(r.deposits), loans: Number(r.loans), risk: r.score ?? 0, next: r.next ?? '—' })))],
      };
    },
  };
  /** Home's Platform health for an administrator: the build's age, checks, late feeds and access, worst first. */
  const platform = async (): Promise<ListBlock> => {
    const [build, checks, users] = await Promise.all([operations.build(), operations.checks(false), operations.users()]);
    const late = build.uploads.filter((u) => u.late);
    const failed = checks.items.filter((c) => !c.passed);
    const locked = users.filter((u) => u.status !== 'Active').length;
    const items: ListBlock['data']['items'] = [
      build.stale
        ? { id: 'build', lead: `${build.ageDays}d`, title: `No new build for ${build.ageDays} days`, subtitle: `The latest finished ${day(build.finishedOn)}, with data as of ${day(build.asOf)}. Every figure in DI comes from it.`, badge: { label: 'Stale', tone: 'danger' }, link: '/integrations', why: 'A nightly build is expected every night. Check the core extract and the build schedule.' }
        : { id: 'build', lead: '✓', title: `The ${day(build.asOf)} build ${build.state}`, subtitle: 'Figures are current.', badge: { label: 'Current', tone: 'success' }, link: '/integrations' },
      ...(failed.length ? [{ id: 'checks', lead: String(failed.length), title: `Data quality ${failed.length === 1 ? 'check' : 'checks'} failed`, subtitle: failed.map((c) => `${c.name} (${c.rowsFailed.toLocaleString('en-US')} rows)`).join('; ').slice(0, 240), badge: { label: 'Failed', tone: 'danger' as const }, link: '/dq' }] : []),
      ...late.map((u) => ({ id: `late-${u.source}`, lead: clock(u.arrived), title: `${u.source} arrived late`, subtitle: `Due by ${clock(u.dueBy)}, arrived ${clock(u.arrived)}. The build ran with what was there.`, badge: { label: 'Late', tone: 'warning' as const }, link: '/integrations' })),
      { id: 'access', lead: String(users.length - locked), title: `Active users, ${locked ? `${locked} locked` : 'none locked'}`, subtitle: 'Access changes need a second approver.', link: '/admin/users' },
    ];
    return { id: blockId(), type: 'list', version: '1.0.0', title: 'Platform health', provenance: { agent: 'DI', operations: ['build.state.get', 'dq.status_report', 'iam.user.list'], sources: [] }, freshness: { kind: 'workflow_event' }, data: { items, layout: 'list' } } as ListBlock;
  };
  return { views, calendarEvents, platform };
}
