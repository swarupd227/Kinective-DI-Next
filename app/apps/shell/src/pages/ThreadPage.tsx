// A task (spec 6.6, 6.8). The thread is rebuilt from the stream: following it replays its events, so
// reloads, shared links and reconnects all land on the same state. A task with a plan opens its
// progress beside the conversation, and the report it builds opens there when it is ready.
import { useEffect, useLayoutEffect, useRef, type KeyboardEvent } from 'react';
import { useParams } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ListChecks } from 'lucide-react';
import { useStore } from 'zustand';
import { BlockHostProvider } from '@dinext/blocks';
import { Button, useAnnouncer } from '@dinext/ui';
import { ApiError } from '@dinext/stream-client';
import { useSession } from '../session/SessionProvider.tsx';
import { useShellBlockHost } from '../shell/useShellBlockHost.ts';
import { useUi } from '../shell/uiStore.ts';
import { useBreakpoint } from '../shell/useBreakpoint.ts';
import { AgentTurn, EmptyConversation, UserTurn } from '../conversation/Turns.tsx';
import styles from './ThreadPage.module.css';
import page from './Page.module.css';

/** Room for the sticky task title above the question. */
const QUESTION_OFFSET = 72;

export function ThreadPage() {
  const { threadId = '', blockId } = useParams();
  const { api, connection, stream, send, terms } = useSession();
  const { announce } = useAnnouncer();
  const host = useShellBlockHost({ threadId });
  const summary = useQuery({ queryKey: ['thread', threadId], queryFn: () => api.thread(threadId), refetchInterval: (q) => (q.state.data?.title === 'New conversation' ? 1500 : false) });
  const thread = useStore(stream.store, (s) => s.threads[threadId]);

  useEffect(() => {
    connection.subscribe(threadId);
  }, [connection, threadId]);

  useEffect(() => {
    if (summary.data) useUi.getState().visit({ kind: 'thread', path: `/c/${threadId}`, label: summary.data.title });
  }, [summary.data, threadId]);

  const bp = useBreakpoint();
  const wide = bp === 'desktop' || bp === 'laptop';
  const blocks = thread?.blocks;
  const hasPlan = Object.values(blocks ?? {}).some((b) => b.envelope.type === 'plan_steps' && b.envelope.output);
  // The latest document a task produced: a record, then the brief written from it.
  const report = Object.values(blocks ?? {}).findLast((b) => (b.envelope.type === 'report_canvas' || b.envelope.type === 'member_360' || b.envelope.type === 'text') && b.envelope.output && b.status === 'complete');
  const openTask = () => useUi.getState().openWorkspace({ kind: 'task', threadId, label: 'This task' });
  const shown = useRef(new Set<string>());
  useEffect(() => {
    if (!wide) return;
    if (hasPlan && !shown.current.has('plan')) {
      shown.current.add('plan');
      openTask();
    }
    if (report && !shown.current.has(report.envelope.id)) {
      shown.current.add(report.envelope.id);
      useUi.getState().openWorkspace({ kind: 'output', threadId, blockId: report.envelope.id, label: report.envelope.output!.label });
      // A member a task reviewed goes on the composer, so "refer her" means them (FE-RM-003).
      if (report.envelope.type === 'member_360') useUi.getState().addContext(threadId, { type: 'member', ref: String(report.envelope.data.memberRef), label: String(report.envelope.data.displayName) });
    }
  });
  // A task's pane belongs to that task.
  useEffect(
    () => () => {
      const w = useUi.getState().workspace;
      if (w && (w.kind === 'task' || w.kind === 'output') && w.threadId === threadId) useUi.getState().closeWorkspace();
    },
    [threadId],
  );

  // Hold the latest question at the top, so the answer reads from its first line as it arrives,
  // rather than ending on whatever came last. Any scrolling by the user stops this until they ask again.
  const pinned = useRef(true);
  const questions = useRef(0);
  useEffect(() => {
    const canvas = document.getElementById('canvas');
    if (!canvas) return;
    const release = () => {
      pinned.current = false;
    };
    canvas.addEventListener('wheel', release, { passive: true });
    canvas.addEventListener('touchmove', release, { passive: true });
    return () => {
      canvas.removeEventListener('wheel', release);
      canvas.removeEventListener('touchmove', release);
    };
  }, []);
  useLayoutEffect(() => {
    const canvas = document.getElementById('canvas');
    if (!canvas || blockId) return;
    const asked = canvas.querySelectorAll('[data-question]');
    if (asked.length !== questions.current) {
      questions.current = asked.length;
      pinned.current = true;
    }
    const latest = asked[asked.length - 1];
    if (!latest || !pinned.current) return;
    const top = latest.getBoundingClientRect().top - canvas.getBoundingClientRect().top + canvas.scrollTop - QUESTION_OFFSET;
    canvas.scrollTop = Math.min(top, canvas.scrollHeight - canvas.clientHeight);
  });

  // A card waiting for a decision is the next thing to do, so it's brought into view.
  const waiting = thread?.pendingApprovals.at(-1);
  useEffect(() => {
    if (!waiting) return;
    pinned.current = false;
    document.getElementById(`b-${waiting}`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [waiting]);

  // /c/:threadId/b/:blockId scrolls to the block and highlights it (spec 11.4).
  const blockReady = Boolean(blockId && thread?.blocks[blockId]);
  useEffect(() => {
    if (!blockId || !blockReady) return;
    pinned.current = false;
    document.getElementById(`b-${blockId}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [blockId, blockReady]);

  // "Response complete, 3 blocks: chart, table, approval needed" (spec 10.8).
  const announced = useRef(new Set<string>());
  const first = useRef(true);
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!thread) return;
    for (const t of thread.turns) {
      if (t.kind !== 'agent' || t.state === 'running' || announced.current.has(t.runId)) continue;
      announced.current.add(t.runId);
      if (first.current) continue; // replayed history is not announced
      const types = t.blockIds.map((id) => thread.blocks[id]?.envelope.type).filter((x) => x && x !== 'plan_steps');
      announce(t.state === 'completed' ? `Response complete, ${types.length} ${types.length === 1 ? 'block' : 'blocks'}: ${types.map((x) => x!.replace('_', ' ')).join(', ')}` : `Run ${t.state}`);
      // One member found: the 360 opens beside the conversation and the member becomes a context
      // chip (spec 8.24 acceptance, FE-RM-003). Phones keep the conversation; the card has Open 360.
      const blocks = t.blockIds.map((id) => thread.blocks[id]?.envelope);
      const card = blocks.find((b) => b?.type === 'member_card' && b.data.selected === true);
      if (card && t.state === 'completed') {
        const ref = String(card.data.memberRef);
        const label = String(card.data.displayName);
        useUi.getState().addContext(threadId, { type: 'member', ref, label });
        if (bp === 'desktop' || bp === 'laptop') useUi.getState().openWorkspace({ kind: 'member', ref, label });
      }
      // With a result already open beside the conversation, a follow-up's result takes its place,
      // so the pane shows what was just asked; Back returns to the one before. A closed pane stays
      // closed: the answer is in the conversation.
      const open = useUi.getState().workspace;
      if (!card && t.state === 'completed' && open && open.kind !== 'task' && (bp === 'desktop' || bp === 'laptop')) {
        // A task's own document (a brief, a report, a record) is what it opens; a list beside it doesn't replace it.
        const own = blocks.some((b) => b && b.output && (b.type === 'text' || b.type === 'report_canvas' || b.type === 'member_360'));
        const result = own ? undefined : blocks.findLast((b) => b && (b.type === 'chart' || b.type === 'table' || b.type === 'list'));
        if (result) useUi.getState().openWorkspace({ kind: 'output', threadId, blockId: result.id, label: result.output?.label ?? result.title ?? 'Result' });
      }
      // An approved change to a member record (a decline) shows at once in an open 360.
      if (blocks.some((b) => b?.type === 'approval_card' && b.data.operation === 'relationship.suggestion.decline')) void queryClient.invalidateQueries({ queryKey: ['member'] });
    }
    first.current = false;
  }, [thread, announce, threadId, bp, queryClient]);

  const running = thread?.turns.findLast((t) => t.kind === 'agent' && t.state === 'running');
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && running?.kind === 'agent') {
      e.preventDefault();
      void api.cancelRun(running.runId);
      announce('Stopping the run');
    }
  };

  if (summary.isError && summary.error instanceof ApiError && summary.error.status === 404) {
    return (
      <div className={page.center}>
        <h1 className={page.title}>This conversation is not available</h1>
        <p className={page.lede}>It may have been deleted, or it was shared with someone else.</p>
      </div>
    );
  }

  return (
    // Esc cancels the running run from anywhere in the canvas (FE-EXP-090).
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <div className={styles.thread} role="log" aria-label={summary.data?.title ?? 'Conversation'} onKeyDown={onKeyDown}>
      {summary.data && (
        <header className={styles.head}>
          <h1 className={styles.title}>{summary.data.title}</h1>
          {hasPlan && (
            <Button size="sm" variant="ghost" icon={<ListChecks size={14} aria-hidden />} onClick={openTask}>
              Show steps
            </Button>
          )}
        </header>
      )}
      {/* A task that has turns is still replaying them: it is opening, not empty. */}
      {!thread?.turns.length &&
        (summary.isPending || (summary.data?.turns ?? 0) > 0 ? (
          <EmptyConversation title="Opening conversation…">{null}</EmptyConversation>
        ) : (
          <EmptyConversation title="Ask DI anything">
            <p className={page.lede}>Type below, or press Ctrl+K to find a report, table or {terms.person}.</p>
          </EmptyConversation>
        ))}
      <BlockHostProvider value={host}>
        {thread?.turns.map((t) =>
          t.kind === 'user' ? (
            <UserTurn key={t.id} turn={t} />
          ) : (
            <AgentTurn key={t.id} turn={t} thread={thread} highlight={blockId} onSuggestion={(s) => void send(threadId, s)} onFeedback={(runId, rating, comment) => api.feedback({ runId, rating, comment })} />
          ),
        )}
      </BlockHostProvider>
    </div>
  );
}
