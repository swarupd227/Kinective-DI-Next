// Tasks and My Time (spec 8.17) on the shared agent. Creating or completing your own task is low
// risk; giving a task to someone else is medium. My Time shows only where the tenant has it
// (FE-TASK-003).
import { z } from 'zod';
import { CoreError, shortDay, type OperationsService, type ReferralService, type TaskService } from '@dinext/di-core';
import { moduleTable, type ModuleContext, type ModuleSpec } from './moduleAgent.ts';

const clean = (t: string) => t.trim().replace(/[.!?]+$/, '').replace(/’/g, "'");
const plusDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** 2026-10-25 → 25 Oct 2026. */
const dayLabel = (d: string) => (/^\d{4}-\d{2}-\d{2}$/.test(d) ? new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${d}T00:00:00Z`)).replace('Sept', 'Sep') : d);

/** "Ask Ana Ruiz about referral #92686: they called for an update": a question to whoever holds it. */
export const ASK_HOLDER = /^\s*ask [^:?]{2,60}? about referral #?(\d{1,9})\s*[.!?]?\s*(?::\s*([\s\S]*))?$/i;
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** `workDay` is the day the app's pages count from (the day the latest build finished). */
export function tasksModule(tasks: TaskService, people: OperationsService, today: () => string, referrals?: Pick<ReferralService, 'item'>, workDay: () => string = today): ModuleSpec {
  const noAccess = 'Tasks aren’t part of your DI access.';
  const need = (ctx: ModuleContext) => {
    if (!ctx.modules.includes('tasks')) throw new CoreError('NO_ACCESS', noAccess);
  };
  const time = (ctx: ModuleContext) => {
    if (!ctx.modules.includes('mytime')) throw new CoreError('NO_ACCESS', 'My Time isn’t turned on for you.');
  };
  const who = (ctx: ModuleContext) => ({ userId: ctx.user.id, name: ctx.user.name, employeeId: ctx.employeeId });
  const due = (t: string) => (/\btomorrow\b/i.test(t) ? plusDays(today(), 1) : /\btoday\b/i.test(t) ? today() : undefined);
  const spec: ModuleSpec = {
    id: 'tasks',
    prefix: 'tsk',
    agent: 'To-dos',
    request: /\btasks? I (?:gave|assigned|handed)\b|\bwaiting on (?:others|other people|my team)\b|\bwhat (?:have|did) I (?:delegate|delegated|hand(?:ed)? off)\b|\bmy tasks\b|\btasks? (for )?(today|this week)\b|\bcreate a task\b|\bmark (the |my )?.+ task (as )?done\b|\bmy to-?dos?\b|\bto-?dos? (for )?(today|this week)\b|\b(create|add) a to-?do\b|\bmark (the |my )?.+ to-?do (as )?done\b|\blog \d+(\.\d+)? hours?\b|\bmy hours\b|\bhours (this|last) month\b|\bmy time\b/i,
    exact: ASK_HOLDER,
    noAccess,
    sources: [{ kind: 'table', label: 'To-dos', ref: 'table:tsk_task' }],
    prompt: ({ tenant, user, title }) => `You are the To-dos agent inside Kinective Data Intelligence (DI) for ${tenant}. ${user} (${title}) is managing their work.

- "What are my tasks today?": tsk_list. It includes referrals, touch points and the person's own tasks.
- "Create a task for Maria to call the three Northgate members": tsk_create with owner Maria.
- "Mark the board pack task done: sent to Dana": tsk_complete.
- "Ask Ana about referral #123: they called": tsk_ask, with the words after the colon exactly as written.
- "Show the tasks I gave others", "what's waiting on others?": tsk_delegated, open first, with what was done.
- "Log 2 hours to the Q4 board pack project for today": time_log. "Show my hours this month": time_summary.`,
    // Follow-through (F4): what this person handed to others stays on their day until it's done.
    today: async (ctx) => {
      if (!ctx.modules.includes('tasks')) return null;
      const d = await tasks.delegated(who(ctx));
      const first = d.open[0];
      if (!first) return null;
      const late = d.open.filter((i) => i.late).length;
      return { id: 'delegated', title: `${d.open.length} ${d.open.length === 1 ? 'task' : 'tasks'} waiting on others`, why: `${first.owner}: ${first.title}${first.due ? `, due ${dayLabel(first.due)}` : ''}.${late ? ` ${late} past due.` : ''}`, badge: late ? 'Past due' : 'Waiting', ask: 'Show the tasks I gave others', weight: late ? 70 : 40 };
    },
    plan: (text) => {
      const asked = ASK_HOLDER.exec(text);
      if (asked) return { tool: 'tsk_ask', args: { referral_id: Number(asked[1]), ...(asked[2]?.trim() ? { message: asked[2].trim().slice(0, 400) } : {}) } };
      const t = clean(text);
      if (/\btasks? I (?:gave|assigned|handed)\b|\bwaiting on (?:others|other people|my team)\b|\bwhat (?:have|did) I (?:delegate|delegated|hand(?:ed)? off)\b/i.test(t)) return { tool: 'tsk_delegated', args: {} };
      const log = /\blog (\d+(?:\.\d+)?) hours? (?:to|on|for) (?:the )?(.+?)(?: project)?(?: for today| today| yesterday)?$/i.exec(t);
      if (log) return { tool: 'time_log', args: { hours: Number(log[1]), project: log[2]!.trim(), ...(/\byesterday\b/i.test(t) ? { date: plusDays(today(), -1) } : {}) } };
      if (/\b(my hours|hours (this|last) month|my time)\b/i.test(t)) return { tool: 'time_summary', args: {} };
      const create = /\b(?:create|add) a (?:task|to-?do) (?:for ([A-Z][a-z]+(?: [A-Z][a-z]+)?) )?to (.+)$/i.exec(t);
      if (create) return { tool: 'tsk_create', args: { title: create[2]!.replace(/\b(today|tomorrow)$/i, '').trim().replace(/^[a-z]/, (c) => c.toUpperCase()), ...(create[1] && !/^me$/i.test(create[1]) ? { owner: create[1] } : {}), ...(due(t) ? { due: due(t) } : {}) } };
      const done = /\bmark (?:the |my )?(.+?) (?:task|to-?do) (?:as )?done(?:[:;—]\s*(.+))?$/i.exec(t);
      if (done) return { tool: 'tsk_complete', args: { task: done[1]!, ...(done[2] ? { note: done[2] } : {}) } };
      return { tool: 'tsk_list', args: {} };
    },
    tools: [
      {
        name: 'tsk_list',
        description: 'Everything open for the user: their own tasks, referrals assigned to them and onboarding touch points, with the source of each.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          need(ctx);
          const m = await tasks.mine(who(ctx), ctx);
          if (!m.items.length) return { text: 'You have nothing open.' };
          return { text: `**${m.items.length} open**${m.late ? `, ${m.late} past due` : ''}: ${m.bySource.map((s) => `${s.count} ${s.source.toLowerCase()}${s.count === 1 ? '' : 's'}`).join(', ')}. Past due counts from today; onboarding work is as of the last build, ${dayLabel(m.asOf)}.`, blocks: [moduleTable(spec, 'My tasks', ctx.runId, 'task.list', [{ field: 'title', headerName: 'Task', type: 'text' }, { field: 'source', headerName: 'Source', type: 'text' }, { field: 'due', headerName: 'Due', type: 'text' }, { field: 'status', headerName: 'Status', type: 'text' }], m.items.slice(0, 30).map((i) => ({ title: i.title, source: i.source, due: i.due ? dayLabel(i.due) : '—', status: i.due && i.due < m.today ? 'Past due' : i.status })))] };
        },
      },
      {
        name: 'tsk_delegated',
        description: 'Tasks the user gave to other people: the open ones (who has each, when it is due, which are past due) and those done in the last 30 days with the owner’s note.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          need(ctx);
          const d = await tasks.delegated(who(ctx));
          if (!d.open.length && !d.done.length) return { text: 'You haven’t given anyone a task in the last 30 days.' };
          const late = d.open.filter((i) => i.late);
          const rows = [...d.open, ...d.done].map((i) => ({ title: i.title, owner: i.owner, due: i.due ? dayLabel(i.due) : '—', status: i.open ? (i.late ? 'Past due' : 'Open') : 'Done', note: i.note ?? '' }));
          return {
            text: `**${d.open.length} open** with others${late.length ? `, ${late.length} past due (${late.map((i) => i.owner).join(', ')})` : ''}${d.done.length ? `; ${d.done.length} done in the last 30 days` : ''}.${d.done[0]?.note ? ` Latest done: ${d.done[0].owner}, “${d.done[0].note}”.` : ''}`,
            blocks: [moduleTable(spec, 'Tasks you gave others', ctx.runId, 'task.delegated', [{ field: 'title', headerName: 'Task', type: 'text' }, { field: 'owner', headerName: 'With', type: 'text' }, { field: 'due', headerName: 'Due', type: 'text' }, { field: 'status', headerName: 'Status', type: 'text' }, { field: 'note', headerName: 'Their note', type: 'text' }], rows)],
          };
        },
      },
      {
        name: 'tsk_create',
        description: 'Prepare a task for the user, or for a colleague by name. Your own is low risk; someone else’s is medium. Returns approval_required.',
        input: z.object({ title: z.string().min(3).max(160), owner: z.string().max(80).optional(), due: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), notes: z.string().max(500).optional() }).strict(),
        run: async (a: { title: string; owner?: string; due?: string; notes?: string }, ctx) => {
          need(ctx);
          const owner = a.owner ? await people.user(a.owner) : null;
          const mine = !owner || owner.userId === ctx.user.id;
          const ownerName = mine ? ctx.user.name : owner!.name;
          return { change: { summary: mine ? `Add a task: ${a.title}` : `Give ${ownerName} a task: ${a.title}`, changes: [{ label: 'Task', before: '—', after: a.title }, { label: 'For', before: '—', after: ownerName }, { label: 'Due', before: '—', after: a.due ?? 'No date' }], text: `I’ve prepared the task${mine ? '' : ` for **${ownerName}**`}.`, done: `Added the task${mine ? '' : ` for **${ownerName}**`}: ${a.title}.`, risk: mine ? 'low' : 'medium', apply: { title: a.title, notes: a.notes ?? null, owner: { userId: mine ? ctx.user.id : owner!.userId, name: ownerName }, due: a.due ?? null } } };
        },
        apply: async (p: Parameters<TaskService['create']>[0], meta, ctx) => tasks.create(p, { approvalId: meta.approvalId, actor: ctx.user.name, on: today() }),
      },
      {
        name: 'tsk_ask',
        description: 'Prepare a question to whoever holds a referral or follow-up, as a task for them due today, with the user’s own words. Returns approval_required.',
        input: z.object({ referral_id: z.number().int().positive(), message: z.string().max(400).optional() }).strict(),
        run: async (a: { referral_id: number; message?: string }, ctx) => {
          need(ctx);
          if (!referrals) throw new CoreError('NOT_FOUND', 'Referrals aren’t set up here.');
          const r = await referrals.item(a.referral_id, { userId: ctx.user.id, employeeId: ctx.employeeId }, { purviewBranches: ctx.purviewBranches });
          if (!r.assignee) return { text: `Nobody holds #${r.comId} yet, so there’s no one to ask.` };
          const owner = await people.user(r.assignee.name);
          if (owner.userId === ctx.user.id) return { text: `You hold #${r.comId} yourself.` };
          // A question with nothing in it tells the holder nothing: DI asks for the words first.
          const message = a.message?.trim();
          if (!message) throw new CoreError('INVALID', `What should ${owner.name} know about #${r.comId}? Type it and I’ll prepare the question.`);
          const about = `Update ${ctx.user.name.split(' ')[0]} on ${r.name} (#${r.comId})`;
          const due = workDay();
          // The holder's list shows titles, so the title carries the words; the card shows them once.
          return { change: { summary: `Ask ${owner.name} about ${r.name} (#${r.comId})`, changes: [{ label: 'Task', before: '—', after: about }, { label: 'For', before: '—', after: owner.name }, { label: 'Your message', before: '—', after: message }, { label: 'Due', before: '—', after: shortDay(due) }], text: `I’ve prepared the question for **${owner.name}**. Your message goes with the task.`, done: `Asked **${owner.name}**. It’s in the tasks you’ve given others.`, risk: 'medium', apply: { title: cut(`${about}: ${message}`, 160), notes: cut(`${ctx.user.name} wrote about #${r.comId}: “${message}”`, 500), owner: { userId: owner.userId, name: owner.name }, due } } };
        },
        apply: async (p: Parameters<TaskService['create']>[0], meta, ctx) => tasks.create(p, { approvalId: meta.approvalId, actor: ctx.user.name, on: workDay() }),
      },
      {
        name: 'tsk_complete',
        description: 'Prepare marking one of the user’s own open tasks done, with a note. Returns approval_required.',
        input: z.object({ task: z.string().min(3).max(160), note: z.string().max(300).optional() }).strict(),
        run: async (a: { task: string; note?: string }, ctx) => {
          need(ctx);
          const t = await tasks.own(who(ctx), a.task);
          return { change: { summary: `Mark “${t.title}” done`, changes: [{ label: t.title, before: 'Open', after: 'Done' }, ...(a.note ? [{ label: 'Note', before: '—', after: a.note }] : [])], text: `I’ve prepared marking **${t.title}** done.`, done: `Marked **${t.title}** done.`, risk: 'low', apply: { taskId: t.taskId, note: a.note ?? null } } };
        },
        apply: async (p: { taskId: number; note: string | null }) => tasks.complete(p.taskId, p.note),
      },
      {
        name: 'time_log',
        description: 'Prepare logging hours to a project for a day (today unless given). Returns approval_required.',
        input: z.object({ hours: z.number().min(0.25).max(16), project: z.string().min(2).max(80), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), note: z.string().max(200).optional() }).strict(),
        run: async (a: { hours: number; project: string; date?: string; note?: string }, ctx) => {
          need(ctx);
          time(ctx);
          const known = await tasks.projects(ctx.user.id);
          const project = known.find((p) => p.toLowerCase() === a.project.toLowerCase()) ?? known.find((p) => p.toLowerCase().includes(a.project.toLowerCase()) || a.project.toLowerCase().includes(p.toLowerCase())) ?? a.project;
          const on = a.date ?? today();
          return { change: { summary: `Log ${a.hours} ${a.hours === 1 ? 'hour' : 'hours'} to ${project} on ${on}`, changes: [{ label: project, before: '—', after: `${a.hours} h on ${on}` }], text: `I’ve prepared ${a.hours} ${a.hours === 1 ? 'hour' : 'hours'} on **${project}**${known.includes(project) ? '' : ', a new project for you'}.`, done: `Logged ${a.hours} ${a.hours === 1 ? 'hour' : 'hours'} to **${project}**.`, risk: 'low', apply: { userId: ctx.user.id, on, hours: a.hours, project, note: a.note ?? null } } };
        },
        apply: async (p: Parameters<TaskService['logTime']>[0], meta) => tasks.logTime(p, meta),
      },
      {
        name: 'time_summary',
        description: 'The user’s hours for the month by project.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          need(ctx);
          time(ctx);
          const h = await tasks.hours(ctx.user.id);
          if (!h.month) return { text: 'You haven’t logged any time yet.' };
          const label = new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${h.month}-15T00:00:00Z`));
          return { text: `**${h.total} hours** in ${label}${h.byProject[0] ? `, most on ${h.byProject[0].project} (${h.byProject[0].hours})` : ''}.`, blocks: [moduleTable(spec, `My hours, ${label}`, ctx.runId, 'time.summary', [{ field: 'project', headerName: 'Project', type: 'text' }, { field: 'hours', headerName: 'Hours', type: 'number' }], h.byProject)] };
        },
      },
    ],
  };
  return spec;
}
