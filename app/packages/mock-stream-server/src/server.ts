// Mock Experience Layer for front-end work (spec 11.2 "testing/mock stream server").
// Implements the client contract in spec 12 with scripted scenarios; no real agents or data.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream, existsSync, readdirSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { brotliCompress, brotliCompressSync, constants as zlib, gzip, gzipSync } from 'node:zlib';
import { extname, join, resolve, sep } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import type { ListBlock, ReferralAction } from '@dinext/block-schemas';
import type {
  AppNotification,
  ApprovalCardBlock,
  ApprovalDecisionRequest,
  ClientMessage,
  SendMessageRequest,
  StreamEvent,
  ThreadSummary,
} from '@dinext/block-schemas';
import { pickScenario, scriptForAgent, type Script, type ScriptContext } from './scenarios.ts';
import { rank } from './search.ts';
import { PERSONAS, homeApprovals, homeFor, isPersona, searchFor, sessionFor, tableFor, usersToTell, type PersonaId } from './data.ts';
import type { LiveRuntime, Notice } from './live.ts';
import { createSpeechTap } from './speech.ts';
import type { ConversationStore } from './conversations.ts';
import type { VoiceGateway } from '@dinext/voice';
import { CoreError } from '@dinext/di-core';

/** Words the recogniser should expect without live data: banking terms and branch names (spec 7.8). */
const BASE_VOCABULARY = ['HELOC', 'HELOAN', 'SEG', 'NCUA 5300', 'call report', 'share draft', 'share certificate', 'IRA', 'money market', 'indirect', 'delinquency', 'charge-off', 'loan-to-share', 'loan-to-deposit', 'NEV', 'NII', 'net interest margin', 'net worth ratio', 'CCULR', 'PCA', 'FHLB', 'CLF', 'discount window', 'roll rate', 'vintage', 'allowance', 'ACL', 'basis points', 'ALCO', 'ALM', 'cross-sell', 'attrition', 'purview', 'nightly build', 'referral', 'member 360', 'household', 'eStatements', 'direct deposit', 'Westport', 'Northgate', 'Riverside', 'Lakeshore', 'Downtown', 'Eastgate',
  // Words the demos and finance teams use that a general recogniser mishears.
  'ALCO', 'ALCO meeting', 'FFIEC', 'NCUA', 'CUSO', 'GL account', 'uncategorized', 'underwriting', 'stalled', 'payouts', 'incentives', 'Goals and Incentives', 'scorecard', 'early-warning list', 'certificates', 'share balance', 'deposit mix', 'loan pipeline', 'month-end', 'basis points', 'regulatory issues', 'Report Builder', 'brief me', 'talking points', 'prepare me'];

type Emit = Omit<StreamEvent, 'threadId' | 'seq' | 'ts'>;

interface Thread {
  /** Tasks are personal: the user who started it, and nobody else, sees it. */
  owner: string;
  /** The tenant it belongs to, kept with it in the conversation store. */
  tenant: string;
  summary: ThreadSummary;
  events: StreamEvent[];
  seq: number;
  deleted: boolean;
}

interface Run {
  threadId: string;
  timers: NodeJS.Timeout[];
  completedSteps: string[];
  done: boolean;
  /** Live runs stop through this; scripted runs clear their timers. */
  abort?: AbortController;
}

/** A named Home tab's place in the address, the same rule as the Report Builder's homeTabId: "Branch ops" is tab-branch-ops. */
const homeTabId = (tab: string) => `tab-${tab.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`;
const SETTLED = { approved: 'Approved', denied: 'Approval denied', returned: 'Sent back', expired: 'Approval expired' };

interface PendingApproval {
  threadId: string | null;
  runId: string | null;
  blockId: string;
  card: ApprovalCardBlock;
  decided?: { status: number; body: unknown };
  onResolved?: (decision: 'approved' | 'denied' | 'returned') => void;
  /** The bell's "Approval needed" for this card, updated once it is decided. */
  noticeId?: string;
  /** Cards from live agents are decided by the approval service, not here. */
  live?: boolean;
  expiryTimer?: NodeJS.Timeout;
}

export interface MockServerOptions {
  port: number;
  /** Multiplies every scripted delay; tests use a small value to run quickly. */
  speed?: number;
  /** Real agents over the tenant warehouse. Without it every turn plays a scripted scenario. */
  live?: LiveRuntime | null;
  /** The voice gateway; without it the session reports voice as unavailable. */
  voice?: VoiceGateway | null;
  /** The built shell (apps/shell/dist), served from the same origin in a deployed container. */
  staticDir?: string;
  /** When set, every request needs this demo access code first (a demo gate, not sign-in). */
  accessCode?: string;
  /** Each browser keeps its own demo person in a cookie. Off, the server has one shared person. */
  perBrowser?: boolean;
  /** Keeps tasks across restarts. Without it they live in memory until the server stops. */
  store?: ConversationStore | null;
}

const id = (prefix: string, n = 16) => `${prefix}${randomBytes(n).toString('base64').replace(/[^A-Za-z0-9]/g, '').slice(0, n).padEnd(n, '0')}`;

/** "Your work" with the real referral counts in place of the placeholder line. */
const yourReferrals = (block: ListBlock, r: { open: number; overdue: number; business?: { open: number; overdue: number } }): ListBlock => ({
  ...block,
  // Only the real referrals line: the sample tasks and meetings beside it are left out.
  data: {
    ...block.data,
    items: [
      ...block.data.items.filter((item) => item.id === 'w1').map(({ badge: _badge, ...item }) => ({ ...item, meta: `${r.open} open`, subtitle: r.overdue ? `${r.overdue} overdue` : 'Nothing overdue', ...(r.overdue ? { badge: { label: 'Overdue', tone: 'danger' as const } } : {}) })),
      // DI's Business Banking Referrals tile, where the queue has any: opens the business referrals in DI.
      ...(r.business?.open
        ? [{ id: 'w1b', icon: 'referral' as const, title: 'Business banking referrals', meta: `${r.business.open} open`, subtitle: r.business.overdue ? `${r.business.overdue} overdue` : 'Nothing overdue', link: `/c/new?q=${encodeURIComponent('List the open business banking referrals')}`, ...(r.business.overdue ? { badge: { label: 'Overdue', tone: 'danger' as const } } : {}) }]
        : []),
    ],
  },
});

export function startMockServer({ port, speed = 1, live = null, voice = null, staticDir, accessCode, perBrowser = false, store = null }: MockServerOptions) {
  const startedAt = new Date().toISOString();
  const gate = accessCode ? demoGate(accessCode) : null;
  const files = staticDir ? staticFiles(staticDir) : null;
  const threads = new Map<string, Thread>();
  const runs = new Map<string, Run>();
  const approvals = new Map<string, PendingApproval>();
  const idempotency = new Map<string, { status: number; body: unknown }>();
  /** One-time socket tickets, each for the person who asked for it. */
  const tickets = new Map<string, PersonaId>();
  /** Each socket receives only the threads it subscribed to (spec 12.4 subscribe/unsubscribe). */
  const sockets = new Map<WebSocket, Set<string>>();
  /** Whose socket it is, so a notice reaches only them. */
  const socketOwners = new Map<WebSocket, PersonaId>();

  // Each browser keeps its own person in a cookie, carried through a request and everything it starts.
  // Without perBrowser the server has one shared person, switched through GET /v1/session.
  let shared: PersonaId = 'executive';
  const visitor = new AsyncLocalStorage<{ persona: PersonaId }>();
  const persona = () => visitor.getStore()?.persona ?? shared;
  const fromCookie = (req: IncomingMessage): PersonaId => {
    const saved = /(?:^|;\s*)dinext_persona=([a-z_]+)/.exec(req.headers.cookie ?? '')?.[1] ?? null;
    return isPersona(saved) ? saved : 'executive';
  };
  const me = () => sessionFor(persona()).user.id;
  /** Each for one person: these outlive the persona switch that shows them to that person. */
  let notifications: AppNotification[] = [];
  /** Read marks for the notices worked out from current work, as user and notice id. */
  const readNotices = new Set<string>();
  /** Each person's waiting Home cards, created the first time they're needed. */
  const homeCards = new Map<PersonaId, ApprovalCardBlock[]>();
  const homeCardsFor = (p: PersonaId) => {
    if (!homeCards.has(p)) {
      homeCards.set(p, homeApprovals(p, id));
      for (const card of homeCards.get(p)!) approvals.set(card.data.approvalId, { threadId: null, runId: null, blockId: card.id, card });
    }
    return homeCards.get(p)!;
  };

  const setPersona = (p: PersonaId) => {
    const own = visitor.getStore();
    if (own) own.persona = p;
    else shared = p;
  };

  const thread = (threadId: string, title = 'New conversation') => {
    let t = threads.get(threadId);
    if (!t) {
      const now = new Date().toISOString();
      t = { owner: me(), tenant: sessionFor(persona()).tenant.id, summary: { threadId, title, createdAt: now, updatedAt: now, archived: false, turns: 0 }, events: [], seq: 0, deleted: false };
      threads.set(threadId, t);
      save(t);
    }
    return t;
  };

  /** Queues the task's summary for the conversation store. */
  const save = (t: Thread) => store?.thread({ threadId: t.summary.threadId, tenant: t.tenant, owner: t.owner, summary: t.summary, deleted: t.deleted, seq: t.seq });
  /** Queues an approval card that sits in a task, with how it was decided. Home's own cards are rebuilt on demand. */
  const saveApproval = (approvalId: string, a: PendingApproval) => {
    if (a.threadId) store?.approval({ approvalId, threadId: a.threadId, runId: a.runId, blockId: a.blockId, card: a.card, live: Boolean(a.live), noticeId: a.noticeId, decided: a.decided });
  };

  /** Someone else's task answers as if it did not exist. */
  const foreign = (t: Thread | undefined) => t !== undefined && t.owner !== me();

  const broadcast = (threadId: string, json: string) => {
    for (const [ws, subs] of sockets) if (subs.has(threadId) && ws.readyState === ws.OPEN) ws.send(json);
  };

  // The session's own flags decide whether a spoken "confirm" may approve a medium card.
  const speech = voice ? createSpeechTap(voice, { mediumConfirm: () => sessionFor(persona()).flags.voiceMediumConfirm, speed }) : null;

  const emit = (threadId: string, e: Emit) => {
    const t = thread(threadId);
    const event = { ...e, threadId, seq: ++t.seq, ts: new Date().toISOString() } as StreamEvent;
    t.events.push(event);
    t.summary.updatedAt = event.ts;
    store?.event(event);
    save(t);
    broadcast(threadId, JSON.stringify(event));
    speech?.event(event);
    return event;
  };

  const notify = (userId: string, n: Omit<AppNotification, 'id' | 'at' | 'read' | 'userId'>) => {
    const full: AppNotification = { ...n, id: id('ntf_', 10), at: new Date().toISOString(), read: false, userId };
    notifications.unshift(full);
    pushNotice(full);
    return full;
  };

  const pushNotice = (n: AppNotification) => {
    if (!perBrowser && n.userId !== me()) return;
    const json = JSON.stringify({ type: 'notification', notification: n });
    for (const ws of sockets.keys()) if (ws.readyState === ws.OPEN && (!perBrowser || sessionFor(socketOwners.get(ws) ?? shared).user.id === n.userId)) ws.send(json);
  };

  /** A decided card asks nothing more of anyone, so its notice says how it ended and stops counting. */
  const settleNotice = (a: PendingApproval, outcome: keyof typeof SETTLED) => {
    const n = notifications.find((x) => x.id === a.noticeId);
    if (!n) return;
    const settled: AppNotification = { ...n, title: SETTLED[outcome], at: new Date().toISOString(), read: true };
    notifications = notifications.map((x) => (x === n ? settled : x));
    pushNotice(settled);
  };

  /** Tells the people concerned, never the person who just did it. */
  const tell = (notices: Notice[]) => {
    for (const n of notices) {
      for (const userId of new Set([...(n.userId ? [n.userId] : []), ...usersToTell(n.employeeId, n.branch)])) {
        if (userId !== me()) {
          const link = n.link ?? `/workflows/referrals/inbox?id=${n.comId}`;
          notify(userId, { group: 'workflow', title: n.title, detail: n.detail, link });
          // The same notice by email, if they want it (simulated outbox).
          void live?.email?.(userId, { kind: /^New |assigned/.test(n.title) ? 'new_work' : 'updates', title: n.title, detail: n.detail, link, sourceRef: `${n.comId ?? link}:${n.title}` });
        }
      }
    }
  };

  const runScript = (threadId: string, runId: string, script: Script) => {
    const run: Run = { threadId, timers: [], completedSteps: [], done: false };
    runs.set(runId, run);
    let at = 0;
    const ctx: ScriptContext = {
      threadId,
      runId,
      id,
      emit: (e) => emit(threadId, e),
      sendRaw: (e) => broadcast(threadId, JSON.stringify(e)),
      reserveSeq: () => ++thread(threadId).seq,
      stepDone: (stepId) => run.completedSteps.push(stepId),
      finish: () => {
        if (run.done) return;
        run.done = true;
        notify(thread(threadId).owner, { group: 'agent_runs', title: 'Answer ready', detail: thread(threadId).summary.title, link: `/c/${threadId}` });
      },
      awaitApproval: (card, blockId, onResolved) => {
        const notice = notify(thread(threadId).owner, { group: 'approvals', title: 'Approval needed', detail: card.data.summary, link: `/c/${threadId}` });
        const entry: PendingApproval = { threadId, runId, blockId, card, noticeId: notice.id, onResolved: (d) => onResolved(d, ctx) };
        approvals.set(card.data.approvalId, entry);
        saveApproval(card.data.approvalId, entry);
      },
    };
    for (const step of script(ctx)) {
      at += step.delay * speed;
      run.timers.push(setTimeout(() => !run.done && step.run(), at));
    }
  };

  /** Someone has this task open right now, so an "Answer ready" in the bell would only repeat what they see. */
  const watched = (threadId: string) => [...sockets.values()].some((subs) => subs.has(threadId));
  /** Someone who left the conversation hears that its answer is ready; someone watching it already sees it. */
  const answerReady = (threadId: string) => {
    if (!watched(threadId)) notify(thread(threadId).owner, { group: 'agent_runs', title: 'Answer ready', detail: thread(threadId).summary.title, link: `/c/${threadId}` });
  };

  const completeRun = (runId: string, threadId: string) => {
    const run = runs.get(runId);
    if (run?.done) return;
    if (run) run.done = true;
    emit(threadId, { type: 'run.completed', runId } as Emit);
  };

  /** A live card that can no longer be approved: replaced by a newer draft, or past its expiry. */
  const expireLive = (approvalId: string) => {
    const a = approvals.get(approvalId);
    if (!a?.live || a.decided) return;
    clearTimeout(a.expiryTimer);
    a.decided = { status: 410, body: { code: 'EXPIRED' } };
    saveApproval(approvalId, a);
    settleNotice(a, 'expired');
    emit(a.threadId!, { type: 'approval.resolved', runId: a.runId, approvalId, blockId: a.blockId, decision: 'expired', by: 'DI' } as Emit);
    completeRun(a.runId!, a.threadId!);
  };

  /** A turn for the Concierge. Agents still on placeholders hand back to their scripted scenario. */
  const runLive = async (rt: LiveRuntime, threadId: string, runId: string, body: SendMessageRequest) => {
    const run: Run = { threadId, timers: [], completedSteps: [], done: false, abort: new AbortController() };
    runs.set(runId, run);
    const signal = run.abort!.signal;
    try {
      const result = await rt.run(persona(), { threadId, runId, text: body.input.text, context: body.context ?? [] }, (ev) => !signal.aborted && emit(threadId, ev), signal, speed);
      if (signal.aborted) return;
      if (result.scripted) {
        runs.delete(runId);
        runScript(threadId, runId, scriptForAgent(result.scripted) ?? pickScenario(body.input.text, body.context));
        return;
      }
      result.superseded.forEach(expireLive);
      if (result.approval) {
        // The run stays open on its card until the user decides or the approval expires (spec 12.5).
        const { approvalId, card } = result.approval;
        const entry: PendingApproval = { threadId, runId, blockId: card.id, card, live: true };
        entry.expiryTimer = setTimeout(() => expireLive(approvalId), Math.max(0, new Date(card.data.expiresAt).getTime() - Date.now()));
        approvals.set(approvalId, entry);
        emit(threadId, { type: 'approval.requested', runId, approvalId, blockId: card.id, riskTier: card.data.riskTier, expiresAt: card.data.expiresAt } as Emit);
        entry.noticeId = notify(thread(threadId).owner, { group: 'approvals', title: 'Approval needed', detail: card.data.summary, link: `/c/${threadId}` }).id;
        saveApproval(approvalId, entry);
        void live?.email?.(thread(threadId).owner, { kind: 'approvals', title: 'An approval is waiting for you', detail: card.data.summary, link: `/c/${threadId}`, sourceRef: `approval:${approvalId}` });
        return;
      }
      completeRun(runId, threadId);
      answerReady(threadId);
    } catch (err) {
      if (signal.aborted) return;
      run.done = true;
      console.error(`[run ${runId}]`, err);
      emit(threadId, { type: 'run.failed', runId, error: { code: 'AGENT_FAILED', userMessage: 'Something went wrong answering that. Nothing was changed. Try again, or rephrase the question.', referenceId: runId } } as Emit);
    }
  };

  const cancelRun = (runId: string) => {
    const run = runs.get(runId);
    if (!run || run.done) return;
    run.abort?.abort();
    run.timers.forEach(clearTimeout);
    run.done = true;
    emit(run.threadId, { type: 'run.cancelled', runId, completedSteps: run.completedSteps } as Emit);
  };

  const json = (res: ServerResponse, status: number, body?: unknown) => {
    if (body === undefined) {
      res.writeHead(status);
      res.end();
      return;
    }
    const text = JSON.stringify(body);
    // A table or a report can be hundreds of kilobytes of JSON: compressed, it reaches a phone far sooner.
    const enc = text.length > COMPRESS_FROM ? encodingFor(res.req) : null;
    if (enc) {
      const packed = enc === 'br' ? brotliCompressSync(text, { params: { [zlib.BROTLI_PARAM_QUALITY]: 5 } }) : gzipSync(text, { level: 6 });
      res.writeHead(status, { 'content-type': 'application/json', 'content-encoding': enc, 'content-length': packed.length, vary: 'Accept-Encoding' });
      res.end(packed);
      return;
    }
    res.writeHead(status, { 'content-type': 'application/json', vary: 'Accept-Encoding' });
    res.end(text);
  };

  const readBody = async <T>(req: IncomingMessage): Promise<T> => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    return (raw ? JSON.parse(raw) : {}) as T;
  };

  /** The body as text, or null once it passes the cap. The rest is read and dropped. */
  const readCapped = async (req: IncomingMessage, cap: number) => {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      size += (c as Buffer).length;
      if (size <= cap) chunks.push(c as Buffer);
    }
    return size > cap ? null : Buffer.concat(chunks).toString('utf8');
  };

  /** Live cards: the same confirmation rules, then the approval service decides and the write runs. */
  const decideLive = async (approvalId: string, a: PendingApproval, key: string, body: ApprovalDecisionRequest) => {
    const r = await live!.decide(
      persona(),
      { approvalId, threadId: a.threadId!, runId: a.runId!, body },
      (ev) => emit(a.threadId!, ev),
      (result) => {
        completeRun(a.runId!, a.threadId!);
        const done = result as { comId?: number; queueName?: string; assignee?: string | null; notify?: Notice[] } | null;
        tell(done?.notify ?? []);
        const created = done?.comId ? (done as { comId: number; queueName: string; assignee: string | null }) : null;
        if (created) notify(me(), { group: 'workflow', title: `Referral #${created.comId} ${created.assignee ? `assigned to ${created.assignee}` : 'sent'}`, detail: created.queueName, link: '/workflows/referrals/inbox' });
      },
      speed,
    );
    // An edit keeps the card open; a refusal from the approval service leaves it undecided.
    if (r.status !== 200 || body.decision === 'edit') return { status: r.status, body: r.body };
    clearTimeout(a.expiryTimer);
    const result = { status: r.status, body: r.body };
    a.decided = result;
    saveApproval(approvalId, a);
    idempotency.set(key, result);
    if (r.resolved) settleNotice(a, r.resolved);
    const by = sessionFor(persona()).user.name;
    emit(a.threadId!, { type: 'approval.resolved', runId: a.runId, approvalId, blockId: a.blockId, decision: r.resolved, by, channel: body.channel } as Emit);
    return result;
  };

  /** An access change needs a second person: an executive or an administrator other than the requester (AI-GRD-074). */
  const SECOND_APPROVERS = new Set(['Executive', 'Administrator']);
  const secondApprover = (a: PendingApproval, p: PersonaId) => Boolean(a.live && a.card.data.confirmation.secondApprover) && a.card.data.requestedBy.onBehalfOf !== sessionFor(p).user.id && SECOND_APPROVERS.has(PERSONAS[p].userClass ?? '');
  /** Someone else's access changes waiting for this person, shown on their Home and in the bell. */
  const awaitingMe = () => [...approvals.values()].filter((a) => !a.decided && new Date(a.card.data.expiresAt).getTime() > Date.now() && a.threadId && foreign(threads.get(a.threadId)) && secondApprover(a, persona()));

  const decide = async (approvalId: string, key: string, body: ApprovalDecisionRequest): Promise<{ status: number; body: unknown }> => {
    if (idempotency.has(key)) return idempotency.get(key)!;
    const a = approvals.get(approvalId);
    const asSecond = Boolean(a && secondApprover(a, persona()));
    if (!a || (a.threadId && foreign(threads.get(a.threadId)) && !asSecond)) return { status: 404, body: { code: 'NOT_FOUND' } };
    // The requester's own Approve on an access change sends it for the second approval; nothing changes yet.
    if (a.live && a.card.data.confirmation.secondApprover && !asSecond && body.decision === 'approve') {
      return { status: 409, body: { code: 'AWAITING_SECOND_APPROVER', message: 'Sent for a second approval. An executive or another administrator approves it from their Home; nothing changes until they do.' } };
    }
    const c = a.card.data.confirmation;
    if (a.decided) return a.decided.status === 410 ? { status: 410, body: { code: 'EXPIRED' } } : { status: 409, body: { code: 'ALREADY_DECIDED' } };
    if (new Date(a.card.data.expiresAt).getTime() < Date.now()) return { status: 410, body: { code: 'EXPIRED' } };
    if (body.clientContext.previewHash !== a.card.data.previewHash) return { status: 409, body: { code: 'PREVIEW_CHANGED' } };
    if (body.decision === 'approve') {
      if (body.channel === 'voice' && (a.card.data.riskTier === 'high' || !c.methods.includes('voice'))) {
        return { status: 422, body: { code: 'CONFIRMATION_MISMATCH', message: 'Voice cannot confirm this approval.' } };
      }
      // A spoken medium approval counts only after its read-back played and if the tenant allows it
      // (FE-VOICE-041). Scripted cards have no read-back, so they keep the earlier rule.
      if (body.channel === 'voice' && a.card.data.riskTier === 'medium' && a.live && voice) {
        if (!sessionFor(persona()).flags.voiceMediumConfirm) return { status: 422, body: { code: 'CONFIRMATION_MISMATCH', message: 'Press Approve to confirm this one.' } };
        if (!voice.readBackDone(approvalId)) return { status: 422, body: { code: 'CONFIRMATION_MISMATCH', message: 'Wait for the summary to finish, then say confirm.' } };
      }
      if (c.typedValue && (body.typedConfirmation ?? '').trim().toLowerCase() !== c.typedValue.expected.toLowerCase()) {
        return { status: 422, body: { code: 'CONFIRMATION_MISMATCH', message: `Type ${c.typedValue.expected} exactly to approve.` } };
      }
      if (c.stepUp && !body.stepUpToken?.startsWith('stp_')) return { status: 403, body: { code: 'STEP_UP_REQUIRED' } };
    }
    if (body.decision === 'return' && !body.note) return { status: 422, body: { code: 'CONFIRMATION_MISMATCH', message: 'A note is required.' } };
    if (a.live && live) return decideLive(approvalId, a, key, body);
    if (body.decision === 'edit') return { status: 200, body: { decision: 'returned', by: 'Dana Lee', at: new Date().toISOString() } };

    const decision = body.decision === 'approve' ? 'approved' : body.decision === 'deny' ? 'denied' : 'returned';
    const by = sessionFor(persona()).user.name;
    const result = { status: 200, body: { decision, by, at: new Date().toISOString() } };
    a.decided = result;
    saveApproval(approvalId, a);
    idempotency.set(key, result);
    settleNotice(a, decision);
    if (a.threadId) {
      emit(a.threadId, { type: 'approval.resolved', runId: a.runId, approvalId, blockId: a.blockId, decision, by, channel: body.channel } as Emit);
      setTimeout(() => a.onResolved?.(decision), 300 * speed);
    } else {
      homeCards.set(persona(), homeCardsFor(persona()).filter((card) => card.data.approvalId !== approvalId));
    }
    if (decision === 'approved' && a.card.data.operation === 'workflow.item.create') {
      notify(me(), { group: 'workflow', title: 'Referral #88214 assigned to Ana Ruiz', detail: 'Westport lending queue', link: '/workflows/referrals/inbox' });
    }
    return result;
  };

  const visibleThreads = () => [...threads.values()].filter((t) => !t.deleted && !foreign(t));
  const pendingHomeCards = () => homeCardsFor(persona()).filter((c) => !approvals.get(c.data.approvalId)?.decided);
  /** Cards waiting in this person's tasks, so they can be decided from Home too. */
  const waitingInTasks = () =>
    [...approvals.values()].filter((a) => {
      const t = a.threadId ? threads.get(a.threadId) : undefined;
      return t && !t.deleted && !foreign(t) && !a.decided && new Date(a.card.data.expiresAt).getTime() > Date.now();
    });

  /** The bell's view of work open right now, worked out on each read so it agrees with the screen. */
  const currentNotices = async (): Promise<AppNotification[]> => {
    const cards = pendingHomeCards();
    const failed = (err: unknown) => (console.error('[notifications]', err), null);
    const overdue = [...((await live?.overdueReferrals(persona()).catch(failed)) ?? []), ...((await live?.stalledApplications(persona()).catch(failed)) ?? []), ...((await live?.waitingPayouts(persona()).catch(failed)) ?? [])];
    const health = await live?.platform(persona()).catch(failed);
    const system: Omit<AppNotification, 'read'>[] = (health?.data.items ?? [])
      .filter((i) => i.badge && (i.badge.tone === 'danger' || i.badge.tone === 'warning'))
      .map((i) => ({ id: `ntc_system_${i.id}`, group: 'system', title: i.title, detail: i.subtitle, at: startedAt, link: i.link ?? '/admin' }));
    const second: Omit<AppNotification, 'read'>[] = awaitingMe().map((a) => ({ id: `ntc_second_${a.card.data.approvalId}`, group: 'approvals', title: `Second approval needed: ${a.card.data.summary}`, detail: `Requested by ${a.card.data.requestedBy.onBehalfOfName ?? 'a colleague'}`, at: startedAt, link: '/home' }));
    const open: Omit<AppNotification, 'read'>[] = [...system, ...second, ...(cards.length ? [{ id: 'ntc_home_approvals', group: 'approvals' as const, title: `${cards.length} ${cards.length === 1 ? 'approval' : 'approvals'} waiting`, detail: cards.map((c) => c.title).join(' · '), at: startedAt, link: '/home' }] : []), ...overdue];
    return open.map((n) => ({ ...n, read: readNotices.has(`${me()}:${n.id}`) }));
  };

  /**
   * Tasks saved before a restart, back in memory. A run the restart cut off says so, unless it is
   * waiting on a card; a waiting card can still be decided, and expires on time.
   */
  const restore = async () => {
    if (!store) return;
    const saved = await store.load();
    for (const s of saved.threads) threads.set(s.threadId, { owner: s.owner, tenant: s.tenant, summary: s.summary, events: s.events, seq: s.seq, deleted: s.deleted });
    for (const s of saved.approvals) {
      if (!threads.has(s.threadId) || approvals.has(s.approvalId)) continue;
      const a: PendingApproval = { threadId: s.threadId, runId: s.runId, blockId: s.blockId, card: s.card, live: s.live, noticeId: s.noticeId, decided: s.decided };
      // A scripted card's follow-on steps were lost with the old process; deciding it closes its run.
      if (!s.live) a.onResolved = () => completeRun(s.runId!, s.threadId);
      if (s.live && !s.decided) a.expiryTimer = setTimeout(() => expireLive(s.approvalId), Math.max(0, new Date(s.card.data.expiresAt).getTime() - Date.now()));
      approvals.set(s.approvalId, a);
    }
    const waitingOn = new Set([...approvals.values()].filter((a) => !a.decided && a.runId).map((a) => a.runId!));
    for (const [threadId, t] of threads) {
      const open = new Set<string>();
      for (const e of t.events) {
        if (e.type === 'run.started') open.add(e.runId);
        else if (e.type === 'run.completed' || e.type === 'run.failed' || e.type === 'run.cancelled') open.delete(e.runId);
      }
      for (const runId of open) {
        if (waitingOn.has(runId)) continue;
        runs.set(runId, { threadId, timers: [], completedSteps: [], done: true });
        emit(threadId, { type: 'run.failed', runId, error: { code: 'INTERRUPTED', userMessage: 'This answer was cut off when DI restarted. Ask again to get it.', referenceId: runId } } as Emit);
      }
    }
  };
  const ready = restore().catch((err: unknown) => console.error('[conversations] could not load saved tasks:', (err as Error).message));

  const server = createServer((req, res) => void ready.then(() => (perBrowser ? visitor.run({ persona: fromCookie(req) }, () => handle(req, res)) : handle(req, res))));

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '/', `http://localhost:${port}`);
    const path = url.pathname;
    const method = req.method ?? 'GET';
    if (path === '/healthz') return json(res, 200, { status: 'ok' });
    // Signing out drops the demo access and the persona, then goes back to the start (Entra ID sign-out replaces this, spec 25.5).
    if (path === '/v1/sign-out') {
      const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
      res.writeHead(303, { location: gate ? '/demo-access' : '/', 'set-cookie': [`di_demo=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`, `dinext_persona=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`] });
      res.end();
      return;
    }
    if (gate && (await gate.handle(req, res, path))) return;
    if (files && !path.startsWith('/v1/') && (method === 'GET' || method === 'HEAD')) return files(path, res);
    try {
      if (method === 'GET' && path === '/v1/session') {
        const p = url.searchParams.get('persona');
        if (isPersona(p)) setPersona(p);
        if (perBrowser) res.setHeader('set-cookie', `dinext_persona=${persona()}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000${req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''}`);
        return json(res, 200, sessionFor(persona(), voice?.status()));
      }
      if (method === 'GET' && path === '/v1/home') {
        const waiting = waitingInTasks();
        const home = homeFor(persona(), [...waiting.map((a) => a.card), ...awaitingMe().map((a) => a.card), ...pendingHomeCards()]);
        const asked = home.sections.find((s) => s.id === 'approvals');
        if (asked && waiting.length) asked.tasks = Object.fromEntries(waiting.map((a) => [a.card.data.approvalId, a.threadId!]));
        // With the warehouse up, every figure on Home is real: a section with nothing real to show is
        // left out rather than filled with sample content, so no two numbers on the page disagree.
        const real = await live?.home(persona()).catch((err) => (console.error('[home]', err), null));
        if (real) {
          home.narrative = real.narrative;
          // "vs September month-end" on the figures says what the section compares against.
          const since = /^vs (.+)$/.exec(real.kpis.data.items.find((k) => k.comparison?.label.startsWith('vs '))?.comparison?.label ?? '')?.[1];
          home.sections = home.sections.flatMap((s) => {
            // A figure group needs two or more figures to be a valid block; fewer, and the section is left out.
            if (s.id === 'what_changed') return real.kpis.data.items.length < 2 ? [] : [{ ...s, title: since ? `Since the ${since}` : 'Your month', blocks: [real.kpis] }];
            if (s.id === 'your_work') return real.referrals ? [{ ...s, blocks: [yourReferrals(s.blocks[0] as ListBlock, real.referrals)] }] : [];
            if (s.id === 'look_at') return real.lookAt.data.items.length ? [{ ...s, blocks: [real.lookAt] }] : [];
            if (s.id === 'scheduled_reports') return real.scheduled ? [{ ...s, blocks: [real.scheduled] }] : [];
            return [s];
          });
          // A branch manager's branch against the CEO's targets follows "Needs you".
          if (real.branch) {
            const at = home.sections.findIndex((s) => s.id === 'approvals');
            home.sections.splice(at + 1, 0, { id: 'branch_targets', title: real.branch.title, blocks: real.branch.ops.data.items.length ? [real.branch.kpis, real.branch.ops] : [real.branch.kpis] });
          }
          home.jump = real.jump;
          // Pinned holds only reports someone actually put on Home: the named tabs (DI's "+" tab), in the
          // order they were made, each with its reports; then each report pinned on its own, one tab each.
          const named = new Map<string, { id: string; label: string; blocks: typeof real.pinned[number]['canvas'][] }>();
          for (const p of [...real.pinned].reverse()) {
            if (!p.tab) continue;
            const key = p.tab.toLowerCase();
            const t = named.get(key) ?? named.set(key, { id: homeTabId(p.tab), label: p.tab, blocks: [] }).get(key)!;
            t.blocks.push(p.canvas);
          }
          home.tabs = [...named.values(), ...real.pinned.filter((p) => !p.tab).map((p) => ({ id: `pin-${p.templateId}`, label: p.name, blocks: [p.canvas] }))];
        }
        // An administrator runs the platform: Platform health follows "Needs you", and the balance-sheet
        // figures and "Worth a look" are for the people who run the institution.
        const platform = await live?.platform(persona()).catch((err) => (console.error('[home]', err), null));
        if (platform) {
          home.sections = home.sections.filter((s) => s.id !== 'what_changed' && s.id !== 'look_at');
          const at = home.sections.findIndex((s) => s.id === 'approvals');
          home.sections.splice(at + 1, 0, { id: 'platform', title: 'Platform health', blocks: [platform] });
          home.narrative = undefined;
          if (platform.data.items.some((i) => i.badge?.label === 'Stale')) home.suggestions = home.suggestions.map((s) => (/last night['’]s build/i.test(s) ? 'Why hasn’t a new build run?' : s));
        }
        // "Needs you" leads with the work DI ranked, ahead of the approvals waiting.
        const today = await live?.today(persona()).catch((err) => (console.error('[home]', err), null));
        if (today) {
          const needs = home.sections.find((s) => s.id === 'approvals');
          if (needs) needs.blocks.unshift(today);
          else home.sections.unshift({ id: 'approvals', title: 'Needs you', blocks: [today] });
        }
        // A branch manager's morning: what happened, said in a few sentences from the figures, then the
        // cards that act on it ahead of everything else, and today's member appointments at the bottom.
        const morning = await live?.morning(persona()).catch((err) => (console.error('[home]', err), null));
        if (morning) {
          if (morning.narrative) home.narrative = morning.narrative;
          if (morning.brief) {
            home.sections.unshift({ id: 'morning', title: 'Your morning', blocks: [morning.brief] });
            // What the morning already shows isn't said again in "Your day": the money leaving, the issues past due.
            const said = new Set(morning.brief.data.items.flatMap((i) => (i.id === 'mb_issue' ? ['issues'] : i.id === 'mb_leaving' ? ['mb_leaving'] : [])));
            if (today && said.size) today.data.items = today.data.items.filter((i) => !said.has(i.id));
          }
          if (morning.appointments) home.sections.push({ id: 'appointments', title: 'Today’s appointments', blocks: [morning.appointments] });
        }
        return json(res, 200, home);
      }
      if (method === 'GET' && path === '/v1/search') {
        const q = url.searchParams.get('q') ?? '';
        // Real reports win over the static catalog's copy of the same report. With the warehouse up,
        // members come from the Relationship service, which also matches a number, phone or email.
        const [reports, records, members] = await Promise.all([
          live?.searchReports(persona(), q).catch(() => []) ?? Promise.resolve([]),
          live?.searchRecords(persona(), q).catch((err) => (console.error('[search]', err), [])) ?? Promise.resolve([]),
          live?.searchMembers(persona(), q).catch((err) => (console.error('[search]', err), null)) ?? Promise.resolve(null),
        ]);
        const catalog = searchFor(persona(), q, visibleThreads().map((t) => t.summary));
        if (members && url.searchParams.get('kind') === 'member') return json(res, 200, { results: members });
        const fromService = new Set((members ?? []).map((m) => m.link));
        // Applications come before members, so a name with an open application shows it first.
        const results = rank(q, [reports, records, members ?? [], members ? catalog.filter((r) => r.kind !== 'member') : catalog], { trusted: (r) => fromService.has(r.link) });
        return json(res, 200, { results });
      }
      // ---- loan pipeline (spec 17.5) ----
      if (path.startsWith('/v1/lap/') && live) {
        const views = ['mine', 'location', 'team', 'institution'] as const;
        const view = views.find((v) => v === url.searchParams.get('view'));
        const one = /^\/v1\/lap\/applications\/(\d+)$/.exec(path);
        try {
          if (method === 'GET' && path === '/v1/lap/summary') {
            const r = await live.pipeline(persona(), view);
            return r ? json(res, 200, r) : json(res, 404, { code: 'NOT_FOUND' });
          }
          if (method === 'GET' && path === '/v1/lap/applications' && view) {
            const r = await live.pipelineApplications(persona(), { view, group: url.searchParams.get('group') ?? undefined, stalled: url.searchParams.get('stalled') === '1' });
            return r ? json(res, 200, r) : json(res, 404, { code: 'NOT_FOUND' });
          }
          if (method === 'GET' && one) {
            const r = await live.pipelineApplication(persona(), Number(one[1]));
            return r ? json(res, 200, r) : json(res, 404, { code: 'NOT_FOUND' });
          }
        } catch (err) {
          if (err instanceof CoreError) return json(res, err.code === 'NO_ACCESS' ? 403 : err.code === 'INVALID' ? 422 : 404, { code: err.code, message: err.message });
          throw err;
        }
      }
      // ---- referrals (spec 17.3) ----
      // ---- Agent Audit Log (spec 26.10): the runs, and one run's trace. Read only. ----
      if (method === 'GET' && path === '/v1/audit/runs') {
        const num = (k: string) => (url.searchParams.get(k) ? Number(url.searchParams.get(k)) : undefined);
        const text = (k: string, max: number) => url.searchParams.get(k)?.slice(0, max) || undefined;
        const days = num('days');
        const r = await live?.auditRuns(persona(), { userId: text('person', 40), agent: text('agent', 60), outcome: text('outcome', 24), days: days && [1, 7, 30, 90].includes(days) ? days : undefined, q: text('q', 120), offset: num('offset'), limit: num('limit') });
        return r ? json(res, 200, r) : json(res, 404, { code: 'NOT_FOUND', message: 'The audit log is not set up in this environment.' });
      }
      const auditRun = /^\/v1\/audit\/runs\/(R-[\w-]{4,40})$/.exec(path);
      if (method === 'GET' && auditRun) {
        const r = await live?.auditTrace(persona(), auditRun[1]!);
        return r ? json(res, 200, r) : json(res, 404, { code: 'NOT_FOUND', message: 'That run was not found, or it is not yours to see.' });
      }
      if (method === 'GET' && path === '/v1/gi/summary') {
        const r = await live?.goals(persona());
        return r ? json(res, 200, r) : json(res, 404, { code: 'NOT_FOUND' });
      }
      if (method === 'GET' && path === '/v1/referrals') {
        const box = url.searchParams.get('box');
        const r = await live?.referrals(persona(), box === 'team' || box === 'sent' ? box : 'mine');
        return r ? json(res, 200, r) : json(res, 404, { code: 'NOT_FOUND' });
      }
      const referral = /^\/v1\/referrals\/(\d+)(\/actions)?$/.exec(path);
      if (referral && live) {
        const comId = Number(referral[1]);
        try {
          if (method === 'GET' && !referral[2]) {
            const r = await live.referral(persona(), comId);
            return r ? json(res, 200, r) : json(res, 404, { code: 'NOT_FOUND' });
          }
          if (method === 'POST' && referral[2]) {
            const r = await live.referralAction(persona(), comId, await readBody<ReferralAction>(req));
            if (!r) return json(res, 404, { code: 'NOT_FOUND' });
            tell(r.notify);
            return json(res, 200, r.detail);
          }
        } catch (err) {
          if (err instanceof CoreError) return json(res, err.code === 'INVALID' ? 422 : 404, { code: err.code, message: err.message });
          throw err;
        }
      }
      // ---- reports (spec 8.5–8.9, 18) ----
      if (method === 'GET' && path === '/v1/reports') {
        const r = await live?.reports(persona());
        return r ? json(res, 200, r) : json(res, 404, { code: 'NOT_FOUND' });
      }
      if (method === 'POST' && path === '/v1/reports/run') {
        const body = await readBody<{ templateId: string; controls?: Record<string, string>; test?: boolean }>(req);
        try {
          const block = await live?.runReport(persona(), body.templateId, body.controls ?? {}, body.test);
          return block ? json(res, 200, { block }) : json(res, 404, { code: 'NOT_FOUND' });
        } catch (err) {
          if (err instanceof CoreError) return json(res, 404, { code: 'NOT_FOUND', message: err.message });
          throw err;
        }
      }
      const reportEdit = /^\/v1\/reports\/([^/]+)\/edit$/.exec(path);
      if (method === 'POST' && reportEdit) {
        const body = await readBody<{ op: Parameters<LiveRuntime['editReport']>[2]; controls?: Record<string, string> }>(req);
        try {
          const block = await live?.editReport(persona(), decodeURIComponent(reportEdit[1]!), body.op, body.controls ?? {});
          return block ? json(res, 200, { block }) : json(res, 404, { code: 'NOT_FOUND' });
        } catch (err) {
          if (err instanceof CoreError) return json(res, err.code === 'NO_ACCESS' ? 403 : 404, { code: err.code, message: err.message });
          throw err;
        }
      }
      // ---- report settings and email notifications ----
      const reportSettings = /^\/v1\/reports\/([^/]+)\/settings$/.exec(path);
      if (method === 'GET' && reportSettings) {
        try {
          const r = await live?.reportSettings?.(persona(), decodeURIComponent(reportSettings[1]!));
          return r ? json(res, 200, r) : json(res, 404, { code: 'NOT_FOUND' });
        } catch (err) {
          // Outside the person's access and not found give the same answer.
          if (err instanceof CoreError) return json(res, 404, { code: 'NOT_FOUND', message: 'This report was not found, or it is outside your access.' });
          throw err;
        }
      }
      // Settings › AI connection (administrators only): the Anthropic key, set and tested on screen.
      // The key goes in, never out; a person without the Admin app gets not found.
      if (path === '/v1/settings/ai' && method === 'GET') {
        const r = await live?.aiConnection?.(persona());
        return r ? json(res, 200, r) : json(res, 404, { code: 'NOT_FOUND' });
      }
      if (path === '/v1/settings/ai/test' && method === 'POST') {
        const body = await readBody<{ key?: string }>(req).catch(() => ({}) as { key?: string });
        const r = await live?.testAiKey?.(persona(), typeof body.key === 'string' && body.key.trim() ? body.key : undefined);
        return r ? json(res, 200, r) : json(res, 404, { code: 'NOT_FOUND' });
      }
      if (path === '/v1/settings/ai' && method === 'PUT') {
        const body = await readBody<{ key?: string }>(req).catch(() => ({}) as { key?: string });
        if (typeof body.key !== 'string' || !body.key.trim()) return json(res, 400, { code: 'INVALID', message: 'Enter the new API key.' });
        const r = await live?.saveAiKey?.(persona(), body.key);
        if (!r) return json(res, 404, { code: 'NOT_FOUND' });
        return json(res, r.ok ? 200 : 400, r);
      }
      if (method === 'POST' && path === '/v1/emails/morning/run') {
        const r = await live?.morningEmails?.(persona());
        return r ? json(res, 200, r) : json(res, 404, { code: 'NOT_FOUND' });
      }
      if (method === 'POST' && path === '/v1/reports/schedules/run') {
        const r = await live?.runSchedules(persona());
        return r ? json(res, 200, { schedules: r }) : json(res, 404, { code: 'NOT_FOUND' });
      }
      const crFile = /^\/v1\/callreport\/files\/(data|xml|review)$/.exec(path);
      if (method === 'GET' && crFile) {
        try {
          const f = await live?.callReportFile(persona(), crFile[1] as 'data' | 'xml' | 'review');
          if (!f) return json(res, 404, { code: 'NOT_FOUND' });
          res.writeHead(200, { 'content-type': f.contentType, 'content-disposition': `attachment; filename="${f.fileName}"`, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
          res.end(f.body);
          return;
        } catch (err) {
          if (err instanceof CoreError) return json(res, 404, { code: 'NOT_FOUND', message: 'No Call Report is loaded for this institution.' });
          throw err;
        }
      }
      // A table DI showed, exported as the person saw it. The figures come from the page; the server
      // writes the file and the audit record.
      if (method === 'POST' && path === '/v1/tables/export') {
        const body = await readBody<{ format?: unknown; title?: unknown; columns?: unknown; rows?: unknown; source?: unknown; asOf?: unknown }>(req);
        const columns = Array.isArray(body.columns) ? body.columns.filter((c): c is { field: string; headerName: string; type?: string; hidden?: boolean } => !!c && typeof c === 'object' && typeof (c as { field?: unknown }).field === 'string' && typeof (c as { headerName?: unknown }).headerName === 'string').slice(0, 40) : [];
        const rows = Array.isArray(body.rows) ? (body.rows.filter((r) => !!r && typeof r === 'object').slice(0, 5000) as Record<string, string | number | boolean | null>[]) : [];
        if ((body.format !== 'xlsx' && body.format !== 'csv') || typeof body.title !== 'string' || !columns.length) return json(res, 400, { code: 'INVALID' });
        const f = await live?.tableExport(persona(), { title: body.title.slice(0, 100), columns, rows, source: typeof body.source === 'string' ? body.source.slice(0, 200) : undefined, asOf: typeof body.asOf === 'string' ? body.asOf.slice(0, 30) : undefined }, body.format);
        if (!f) return json(res, 503, { code: 'UNAVAILABLE' });
        res.writeHead(200, { 'content-type': f.contentType, 'content-disposition': `attachment; filename="${f.fileName}"`, 'cache-control': 'no-store' });
        res.end(f.body);
        return;
      }
      // DI's ontology as OWL (phase 10): not personal data, but only for people with data lineage.
      if (method === 'GET' && path === '/v1/exports/di-ontology.ttl') {
        const f = await live?.ontologyOwl(persona());
        if (!f) return json(res, 404, { code: 'NOT_FOUND' });
        res.writeHead(200, { 'content-type': f.contentType, 'content-disposition': `attachment; filename="${f.fileName}"`, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
        res.end(f.body);
        return;
      }
      const exportFile = /^\/v1\/exports\/([^/]+)$/.exec(path);
      if (method === 'GET' && exportFile) {
        try {
          const f = await live?.exportFile(persona(), decodeURIComponent(exportFile[1]!));
          if (!f) return json(res, 404, { code: 'NOT_FOUND' });
          res.writeHead(200, { 'content-type': f.contentType, 'content-disposition': `attachment; filename="${f.fileName}"`, 'cache-control': 'no-store' });
          res.end(f.body);
          return;
        } catch (err) {
          if (err instanceof CoreError) return json(res, 404, { code: 'NOT_FOUND', message: 'That export was not found.' });
          throw err;
        }
      }
      const member = /^\/v1\/members\/([^/]+)$/.exec(path);
      if (method === 'GET' && member) {
        try {
          const block = await live?.member(persona(), decodeURIComponent(member[1]!));
          return block ? json(res, 200, { block }) : json(res, 404, { code: 'NOT_FOUND' });
        } catch (err) {
          // Outside the purview and not found give the same answer (spec 20.7).
          if (err instanceof CoreError) return json(res, 404, { code: 'NOT_FOUND', message: 'That record was not found, or it is outside your access.' });
          throw err;
        }
      }
      const appView = /^\/v1\/apps\/([a-z]+)$/.exec(path);
      if (method === 'GET' && appView) {
        const view = await live?.appView(persona(), appView[1] as never).catch((e: unknown) => {
          console.error(`[apps] ${appView[1]}: ${(e as Error).message}`);
          return null;
        });
        return view ? json(res, 200, view) : json(res, 404, { code: 'NOT_FOUND' });
      }
      if (method === 'POST' && path === '/v1/queries/run') {
        const { sql } = await readBody<{ sql?: unknown }>(req);
        try {
          const run = typeof sql === 'string' ? await live?.runQuery(persona(), sql) : null;
          return run ? json(res, 200, run) : json(res, 403, { code: 'NO_ACCESS', message: 'Queries need the Query Browser permission and access to every branch.' });
        } catch (e) {
          return json(res, 400, { code: 'INVALID', message: (e as Error).message });
        }
      }
      // ---- files (spec 8.15) ----
      if (method === 'POST' && path === '/v1/files/stage') {
        // Base64 in JSON: 5 MB of file is about 6.7 MB of text. Anything bigger is refused unparsed.
        const raw = await readCapped(req, 7_200_000);
        if (raw === null) return json(res, 413, { code: 'TOO_LARGE', message: 'Files can be up to 5 MB.' });
        let body: { name?: unknown; data?: unknown };
        try {
          body = JSON.parse(raw) as typeof body;
        } catch {
          return json(res, 400, { code: 'INVALID', message: 'Send a file name and its content.' });
        }
        if (typeof body.name !== 'string' || typeof body.data !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(body.data)) return json(res, 400, { code: 'INVALID', message: 'Send a file name and its content.' });
        try {
          const staged = await live?.stageFile(persona(), { name: body.name, body: Buffer.from(body.data, 'base64') });
          return staged ? json(res, 201, staged) : json(res, 403, { code: 'NO_ACCESS', message: 'Uploading isn’t part of your access, or isn’t set up here.' });
        } catch (err) {
          if (err instanceof CoreError) return json(res, 422, { code: err.code, message: err.message });
          throw err;
        }
      }
      // ---- direct core connections (spec 14.5) ----
      if (method === 'POST' && path === '/v1/sources/login') {
        // The password stops here: DI Core encrypts it, and nothing returns it.
        const body = await readBody<{ system?: unknown; host?: unknown; port?: unknown; database?: unknown; login?: unknown; password?: unknown }>(req);
        const str = (v: unknown) => (typeof v === 'string' ? v : '');
        try {
          const saved = await live?.saveSourceLogin(persona(), { system: str(body.system), host: str(body.host), port: Number(body.port), database: str(body.database), login: str(body.login), password: str(body.password) });
          return saved ? json(res, 201, saved) : json(res, 403, { code: 'NO_ACCESS', message: 'Connecting a core is part of the Integrations administrator’s access.' });
        } catch (err) {
          if (err instanceof CoreError) return json(res, 422, { code: err.code, message: err.message });
          throw err;
        }
      }
      // ---- API connections: the key stops here, sealed by DI Core ----
      if (method === 'POST' && path === '/v1/apis/login') {
        const body = await readBody<{ kind?: unknown; label?: unknown; placement?: unknown; username?: unknown; secret?: unknown; tokenUrl?: unknown }>(req);
        const str = (v: unknown) => (typeof v === 'string' ? v : '');
        try {
          const saved = await live?.saveApiLogin(persona(), { kind: str(body.kind), label: str(body.label), placement: str(body.placement) || undefined, username: str(body.username) || undefined, secret: str(body.secret), tokenUrl: str(body.tokenUrl) || undefined });
          return saved ? json(res, 201, saved) : json(res, 403, { code: 'NO_ACCESS', message: 'Connecting an API is part of the Integrations administrator’s access.' });
        } catch (err) {
          if (err instanceof CoreError) return json(res, 422, { code: err.code, message: err.message });
          throw err;
        }
      }
      if (method === 'GET' && path === '/v1/apis/demo') {
        const demo = live?.demoApi(persona());
        return demo ? json(res, 200, demo) : json(res, 404, { code: 'NOT_FOUND' });
      }
      if (method === 'POST' && path === '/v1/files/demo-offcore') {
        // The demo servicer spreadsheet, staged as though the person had uploaded it.
        const staged = await live?.stageDemoOffcore(persona());
        return staged ? json(res, 201, staged) : json(res, 403, { code: 'NO_ACCESS', message: 'Loading off-core loans is part of the Integrations administrator’s access.' });
      }
      if (method === 'GET' && path === '/v1/sources/demo') {
        const demo = live?.demoSource(persona());
        return demo ? json(res, 200, demo) : json(res, 404, { code: 'NOT_FOUND' });
      }
      const fileContent = /^\/v1\/files\/(\d+)\/content$/.exec(path);
      if (method === 'GET' && fileContent) {
        // Outside the person's folders and not found give the same answer.
        const f = await live?.fileContent(persona(), Number(fileContent[1]));
        if (!f) return json(res, 404, { code: 'NOT_FOUND', message: 'That file was not found, or it is outside your access.' });
        res.writeHead(200, { 'content-type': f.mime, 'content-disposition': `attachment; filename="${f.name.replace(/[^\w .()-]/g, '_')}"`, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
        res.end(f.body);
        return;
      }
      if (method === 'POST' && path === '/v1/feedback/general') {
        const body = await readBody<{ comment?: unknown; page?: unknown }>(req);
        if (typeof body.comment !== 'string' || !body.comment.trim() || body.comment.length > 500) return json(res, 400, { code: 'INVALID' });
        const page = typeof body.page === 'string' ? body.page.replace(/[^\w/.-]/g, '').slice(0, 34) : '';
        const kept = await live?.feedback(persona(), { runId: `page:${page || '/'}`, rating: 'note', comment: body.comment });
        return json(res, kept ? 204 : 503);
      }
      if (method === 'POST' && path === '/v1/feedback') {
        const body = await readBody<{ runId?: unknown; rating?: unknown; comment?: unknown }>(req);
        if (typeof body.runId !== 'string' || !/^[\w-]{1,40}$/.test(body.runId) || (body.rating !== 'up' && body.rating !== 'down')) return json(res, 400, { code: 'INVALID' });
        const kept = await live?.feedback(persona(), { runId: body.runId, rating: body.rating, comment: typeof body.comment === 'string' ? body.comment : undefined });
        return json(res, kept ? 204 : 503);
      }
      if (method === 'GET' && path === '/v1/notifications') {
        const all = [...notifications.filter((n) => n.userId === me()), ...(await currentNotices())];
        return json(res, 200, { notifications: all.sort((a, b) => b.at.localeCompare(a.at)) });
      }
      if (method === 'POST' && path === '/v1/notifications/read') {
        const { ids } = await readBody<{ ids: string[] }>(req);
        notifications = notifications.map((n) => (ids.includes(n.id) ? { ...n, read: true } : n));
        for (const n of ids) readNotices.add(`${me()}:${n}`);
        return json(res, 204);
      }
      // The Tables page around a grid: column stats, linked tables and saved views (spec 8.11).
      const workbench = /^\/v1\/tables\/([^/]+)\/workbench$/.exec(path);
      if (method === 'GET' && workbench) {
        const data = await live?.tableWorkbench(persona(), decodeURIComponent(workbench[1]!));
        return data ? json(res, 200, data) : json(res, 404, { code: 'NOT_FOUND' });
      }
      const table = /^\/v1\/tables\/([^/]+)$/.exec(path);
      if (method === 'GET' && table) {
        const tableId = decodeURIComponent(table[1]!);
        const data = (await live?.table(persona(), tableId)) ?? tableFor(persona(), tableId);
        return data ? json(res, 200, data) : json(res, 404, { code: 'NOT_FOUND' });
      }
      if (method === 'POST' && path === '/v1/stream/ticket') {
        const ticket = id('tkt_', 24);
        tickets.set(ticket, persona());
        setTimeout(() => tickets.delete(ticket), 30_000);
        return json(res, 200, { ticket });
      }

      // ---- threads (spec 12.1) ----
      if (path === '/v1/threads') {
        if (method === 'GET') {
          const q = (url.searchParams.get('q') ?? '').toLowerCase();
          const archived = url.searchParams.get('archived') === 'true';
          const list = visibleThreads()
            .map((t) => t.summary)
            .filter((s) => s.archived === archived && s.title.toLowerCase().includes(q))
            .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
          return json(res, 200, { threads: list });
        }
        if (method === 'POST') {
          const body = await readBody<{ title?: string }>(req);
          return json(res, 201, thread(id('thr_', 12), body.title ?? 'New conversation').summary);
        }
      }
      const one = /^\/v1\/threads\/([^/]+)$/.exec(path);
      if (one) {
        const t = threads.get(decodeURIComponent(one[1]!));
        if (!t || t.deleted || foreign(t)) return json(res, 404, { code: 'NOT_FOUND' });
        if (method === 'GET') return json(res, 200, t.summary);
        if (method === 'PATCH') {
          const patch = await readBody<{ title?: string; archived?: boolean }>(req);
          if (patch.title !== undefined) t.summary.title = patch.title.slice(0, 120) || t.summary.title;
          if (patch.archived !== undefined) t.summary.archived = patch.archived;
          save(t);
          return json(res, 200, t.summary);
        }
        if (method === 'DELETE') {
          // Removed from the list only; the audit record of prompts and approvals is kept (spec 6.6).
          t.deleted = true;
          save(t);
          notifications = notifications.filter((n) => n.link !== `/c/${t.summary.threadId}`);
          return json(res, 204);
        }
      }
      const send = /^\/v1\/threads\/([^/]+)\/messages$/.exec(path);
      if (method === 'POST' && send) {
        const threadId = decodeURIComponent(send[1]!);
        if (foreign(threads.get(threadId))) return json(res, 404, { code: 'NOT_FOUND' });
        const body = await readBody<SendMessageRequest>(req);
        // An API or access key pasted into the chat is dropped here, before the message is saved, shown
        // back, titled or answered; the Concierge then says where keys go (Settings › AI connection).
        body.input.text = body.input.text.replace(/\b(?:sk-ant-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9_-]{32,}|AKIA[0-9A-Z]{16})\b/g, '⟨SECRET⟩');
        const t = thread(threadId);
        if (t.summary.turns === 0 && t.summary.title === 'New conversation') t.summary.title = titleFrom(body.input.text);
        t.summary.turns += 1;
        save(t);
        const messageId = id('msg_', 8);
        const runId = `R-${new Date().toISOString().slice(0, 10).replaceAll('-', '')}-${randomBytes(2).toString('hex')}`;
        const accepted = emit(threadId, { type: 'message.accepted', messageId, clientMessageId: body.clientMessageId, text: body.input.text } as Emit);
        if (body.inputChannel === 'voice') speech?.begin(runId, threadId);
        // The resilience scenario stays scripted: it tests the protocol, not an agent.
        if (live && !/chaos|resilien|protocol/i.test(body.input.text)) void runLive(live, threadId, runId, body);
        else runScript(threadId, runId, pickScenario(body.input.text, body.context));
        return json(res, 202, { messageId, runId, threadId, seq: accepted.seq });
      }
      const cancel = /^\/v1\/runs\/([^/]+)\/cancel$/.exec(path);
      if (method === 'POST' && cancel) {
        cancelRun(decodeURIComponent(cancel[1]!));
        return json(res, 202, {});
      }
      const decision = /^\/v1\/approvals\/([^/]+)\/decision$/.exec(path);
      if (method === 'POST' && decision) {
        const body = await readBody<ApprovalDecisionRequest>(req);
        const key = req.headers['idempotency-key'];
        if (!key) return json(res, 400, { code: 'IDEMPOTENCY_KEY_REQUIRED' });
        const r = await decide(decodeURIComponent(decision[1]!), String(key), body);
        return json(res, r.status, r.body);
      }
      if (method === 'POST' && path === '/v1/auth/step-up') return json(res, 200, { stepUpToken: id('stp_', 20) });
      json(res, 404, { code: 'NOT_FOUND' });
    } catch (err) {
      json(res, 500, { code: 'INTERNAL', message: (err as Error).message });
    }
  }

  // Answers stream their tables and charts over the socket; compressed, they arrive sooner on a phone.
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: { threshold: COMPRESS_FROM, serverNoContextTakeover: true, clientNoContextTakeover: true, zlibDeflateOptions: { level: 6 } } });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', `http://localhost:${port}`);
    const ticket = url.searchParams.get('ticket') ?? '';
    const owner = tickets.get(ticket) ?? shared;
    if (gate && !gate.allowed(req)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    // The voice socket uses the same one-time tickets as the stream (spec 12.7).
    if (url.pathname === '/v1/voice' && voice && tickets.delete(ticket)) {
      voice.handleUpgrade(req, socket, head, { vocabulary: [...BASE_VOCABULARY, ...(live?.vocabulary(owner) ?? [])] });
      return;
    }
    if (url.pathname !== '/v1/stream' || !tickets.delete(ticket)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      socketOwners.set(ws, owner);
      wss.emit('connection', ws);
    });
  });

  const replay = (ws: WebSocket, threadId: string, lastSeq: number) => {
    const t = threads.get(threadId);
    if (foreign(t)) return;
    for (const e of t?.events ?? []) if (e.seq > lastSeq) ws.send(JSON.stringify(e));
  };

  wss.on('connection', (ws) => {
    const asOwner = (fn: () => void) => (perBrowser ? visitor.run({ persona: socketOwners.get(ws) ?? shared }, fn) : fn());
    // Messages wait for saved tasks to load, so a tab that reconnects after a restart gets its replay.
    ws.on('message', (raw) => {
      void ready.then(() => asOwner(() => onMessage(ws, raw)));
    });
    ws.on('close', () => {
      sockets.delete(ws);
      socketOwners.delete(ws);
    });
  });

  function onMessage(ws: WebSocket, raw: unknown) {
      let msg: ClientMessage;
      try {
        msg = JSON.parse(String(raw)) as ClientMessage;
      } catch {
        return;
      }
      if (msg.type === 'hello') {
        ws.send(JSON.stringify({ type: 'welcome', sessionId: id('ses_', 12), serverTime: new Date().toISOString(), heartbeatSeconds: 20 }));
        const subs = new Set<string>();
        // Replay what the client missed (spec 11.6 resume), then join the live stream.
        for (const { threadId, lastSeq } of msg.resume) {
          subs.add(threadId);
          replay(ws, threadId, lastSeq);
        }
        sockets.set(ws, subs);
      } else if (msg.type === 'subscribe') {
        sockets.get(ws)?.add(msg.threadId);
        replay(ws, msg.threadId, msg.lastSeq);
      } else if (msg.type === 'unsubscribe') {
        sockets.get(ws)?.delete(msg.threadId);
      } else if (msg.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong' }));
      } else if (msg.type === 'run.cancel') {
        cancelRun(msg.runId);
      }
  }

  server.listen(port);
  return {
    server,
    /** Settles once saved tasks are back in memory. */
    ready,
    close: () =>
      new Promise<void>((resolve) => {
        for (const r of runs.values()) {
          r.timers.forEach(clearTimeout);
          r.abort?.abort();
        }
        for (const a of approvals.values()) clearTimeout(a.expiryTimer);
        for (const ws of sockets.keys()) ws.terminate();
        wss.close();
        speech?.close();
        server.close(() => void (store?.flush() ?? Promise.resolve()).then(() => resolve()));
      }),
  };
}

// ---- deployment: the built shell and a demo access gate --------------------------------------

const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.woff2': 'font/woff2', '.woff': 'font/woff', '.map': 'application/json', '.webmanifest': 'application/manifest+json' };

/** Smaller than this, compressing saves less than it costs. */
const COMPRESS_FROM = 1024;
const COMPRESSIBLE = new Set(['.html', '.js', '.css', '.svg', '.json', '.map', '.webmanifest']);
const brotli = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

/** The compression the browser accepts, Brotli first. */
function encodingFor(req: IncomingMessage | undefined): 'br' | 'gzip' | null {
  const accepts = String(req?.headers['accept-encoding'] ?? '');
  return /\bbr\b/.test(accepts) ? 'br' : /\bgzip\b/.test(accepts) ? 'gzip' : null;
}

/**
 * Serves the built shell. Unknown paths get index.html, so deep links such as /c/thr_x work (spec 11.4).
 * Code and styles go compressed (Brotli, or gzip), each file compressed once and kept: uncompressed, a
 * phone downloads several megabytes before a chart or table can draw.
 */
function staticFiles(dir: string) {
  const root = resolve(dir);
  const packed = new Map<string, Promise<Buffer>>();
  const pack = (file: string, enc: 'br' | 'gzip') => {
    const key = `${enc}:${file}`;
    let p = packed.get(key);
    if (!p) {
      p = readFile(file).then((b) => (enc === 'br' ? brotli(b, { params: { [zlib.BROTLI_PARAM_QUALITY]: 11, [zlib.BROTLI_PARAM_SIZE_HINT]: b.length } }) : gzipAsync(b, { level: 9 })));
      p.catch(() => packed.delete(key));
      packed.set(key, p);
    }
    return p;
  };
  // Compressed ahead, in the background, so the first visitor after a deploy doesn't wait for it.
  const warm = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const f = join(d, e.name);
      if (e.isDirectory()) warm(f);
      else if (COMPRESSIBLE.has(extname(f)) && statSync(f).size > COMPRESS_FROM) for (const enc of ['br', 'gzip'] as const) void pack(f, enc).catch(() => {});
    }
  };
  try {
    warm(root);
  } catch {
    // An unreadable folder is served file by file as asked.
  }
  return (path: string, res: ServerResponse) => {
    let decoded = '/';
    try {
      decoded = decodeURIComponent(path);
    } catch {
      // A malformed path is served the app, like any other unknown path.
    }
    const target = resolve(join(root, decoded));
    const inside = target.startsWith(root + sep) || target === root;
    const file = inside && existsSync(target) && statSync(target).isFile() ? target : join(root, 'index.html');
    const hashed = file.includes(`${sep}assets${sep}`);
    const headers = {
      'content-type': TYPES[extname(file)] ?? 'application/octet-stream',
      // Hashed assets never change; the page itself is always revalidated.
      'cache-control': hashed ? 'public, max-age=31536000, immutable' : 'no-cache',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'same-origin',
      vary: 'Accept-Encoding',
    };
    const enc = COMPRESSIBLE.has(extname(file)) && statSync(file).size > COMPRESS_FROM ? encodingFor(res.req) : null;
    if (!enc) {
      res.writeHead(200, headers);
      createReadStream(file).pipe(res);
      return;
    }
    void pack(file, enc).then(
      (body) => {
        res.writeHead(200, { ...headers, 'content-encoding': enc, 'content-length': body.length });
        res.end(body);
      },
      () => {
        res.writeHead(200, headers);
        createReadStream(file).pipe(res);
      },
    );
  };
}

/**
 * A shared access code for the demo deployment, so a public URL does not spend the Claude key for
 * anyone who finds it. It is not sign-in: Entra ID sign-in is on the backlog (spec 25.5).
 */
function demoGate(code: string) {
  const token = createHash('sha256').update(`dinext-demo:${code}`).digest('hex');
  const allowed = (req: IncomingMessage) => /(?:^|;\s*)di_demo=([a-f0-9]{64})/.exec(req.headers.cookie ?? '')?.[1] === token;
  const page = (message = '') => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>DI Next demo</title>
<style>body{font:15px system-ui,sans-serif;background:#f5f7fa;color:#1f2937;display:grid;place-items:center;min-height:100vh;margin:0}form{background:#fff;padding:32px;border-radius:12px;box-shadow:0 2px 12px #0001;display:grid;gap:12px;width:min(340px,90vw)}h1{font-size:20px;margin:0}input,button{font:inherit;padding:10px 12px;border-radius:8px;border:1px solid #6b7280}button{background:#057186;color:#fff;border:0;cursor:pointer}p{margin:0;color:#b42318}</style></head>
<body><form method="post" action="/demo-access"><h1>Kinective DI Next demo</h1><label for="c">Access code</label><input id="c" name="code" type="password" autocomplete="current-password" required autofocus>${message ? `<p role="alert">${message}</p>` : ''}<button type="submit">Continue</button></form></body></html>`;
  return {
    allowed,
    async handle(req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> {
      if (path === '/demo-access') {
        if (req.method === 'POST') {
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(c as Buffer);
          const given = new URLSearchParams(Buffer.concat(chunks).toString('utf8')).get('code') ?? '';
          const a = createHash('sha256').update(given).digest();
          const b = createHash('sha256').update(code).digest();
          if (timingSafeEqual(a, b)) {
            const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
            res.writeHead(303, { location: '/', 'set-cookie': `di_demo=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000${secure}` });
            res.end();
            return true;
          }
          res.writeHead(401, { 'content-type': 'text/html; charset=utf-8' });
          res.end(page('That code is not right.'));
          return true;
        }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(page());
        return true;
      }
      if (allowed(req)) return false;
      if (path.startsWith('/v1/')) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 'DEMO_ACCESS_REQUIRED' }));
      } else {
        res.writeHead(303, { location: '/demo-access' });
        res.end();
      }
      return true;
    },
  };
}

/** Thread titles come from the first request (spec 6.6), trimmed to a readable length. */
function titleFrom(text: string): string {
  const clean = text.replace(/^\/\w+\s*/, '').trim();
  const t = clean.length > 60 ? `${clean.slice(0, 57).trimEnd()}…` : clean;
  return t ? t[0]!.toUpperCase() + t.slice(1) : 'New conversation';
}
