// Referrals inbox (spec 17.3, FE-REF-001, FE-WF-001): work assigned to you, your team's work and what
// you sent, with the stage bar, history and actions for one referral beside the list. Clicking here
// is the person's own action; anything DI proposes in a conversation comes as an approval card.
import { useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { Check, CircleAlert, Inbox, Landmark, MessageSquarePlus, Play, Send, Sparkles, UserRound, Users, X } from 'lucide-react';
import { Button, SegmentedControl, Skeleton, TextInput, useAnnouncer, useToast } from '@dinext/ui';
import type { ContextRef, ReferralAction, ReferralDetail, ReferralsIndex, ReferralStageName, ReferralSummary } from '@dinext/block-schemas';
import { ApiError } from '@dinext/stream-client';
import { useSession } from '../session/SessionProvider.tsx';
import { DiTake } from '../shell/DiTake.tsx';
import { KpiTiles } from '../shell/KpiTiles.tsx';
import { useUi } from '../shell/uiStore.ts';
import page from './Page.module.css';
import styles from './ReferralsPage.module.css';

type Box = 'mine' | 'team' | 'sent';

const STAGES: ReferralStageName[] = ['New Referral', 'Active', 'Sold', 'Not Interested', 'Done'];
const CLOSED = ['Sold', 'Not Interested', 'Done'];
const age = (days: number) => (days === 0 ? 'Today' : days === 1 ? '1 day old' : `${days} days old`);
const DAY = 86_400_000;
const plural = (n: number) => `${n} ${n === 1 ? 'day' : 'days'}`;
/** How late it is, counted the way DI's read counts it, so the row and the sentence above agree. */
const lateBy = (dueAt: string) => Math.max(1, Math.ceil((Date.now() - Date.parse(dueAt)) / DAY));
/** What a row says under its stage: how late, when it's due, or how old. */
const timing = (r: ReferralSummary) => {
  if (r.overdue) return `${plural(lateBy(r.dueAt))} overdue`;
  if (!isOpen(r.stage)) return age(r.ageDays);
  const left = Math.ceil((Date.parse(r.dueAt) - Date.now()) / DAY);
  return left <= 0 ? 'Due today' : left === 1 ? 'Due tomorrow' : `Due in ${plural(left)}`;
};
// US dates for everyone (“Nov 21”), whatever the browser's own language.
const when = (iso: string) => new Intl.DateTimeFormat('en-US', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }).format(new Date(iso));
const due = (iso: string) => new Intl.DateTimeFormat('en-US', { day: 'numeric', month: 'short' }).format(new Date(iso));
// Sold, Not Interested and Done close an item; any other stage, such as one the workflow adds, is open.
const isOpen = (stage: ReferralStageName) => !CLOSED.includes(stage);

export function ReferralsPage() {
  const { api, terms } = useSession();
  const [params, setParams] = useSearchParams();
  const selected = Number(params.get('id')) || null;
  const [box, setBox] = useState<Box | null>(null);
  const q = useQuery({ queryKey: ['referrals', box ?? 'mine'], queryFn: () => api.referrals(box ?? 'mine'), refetchInterval: 15_000 });
  // Someone with no queue of their own starts on their team.
  const active: Box = box ?? (q.data && !q.data.hasOwnQueue ? 'team' : 'mine');
  const list = useQuery({ queryKey: ['referrals', active], queryFn: () => api.referrals(active), enabled: active !== (box ?? 'mine'), refetchInterval: 15_000 });
  const data = active === (box ?? 'mine') ? q.data : list.data;
  const open = (id: number | null) => setParams(id ? { id: String(id) } : {});

  useEffect(() => {
    useUi.getState().visit({ kind: 'view', path: '/workflows/referrals/inbox', label: 'Referrals' });
  }, []);

  return (
    <div className={page.page}>
      <header className={page.header}>
        <h1 className={page.title}>Referrals</h1>
        <p className={page.lede}>{data ? (data.counts.overdue ? 'Overdue first, most urgent at the top: priority counts as well as days late.' : 'Oldest first, so nothing waits too long.') : `Work on your ${terms.person}s’ referrals, or ask DI what’s on your plate.`}</p>
        <SegmentedControl
          label="Referrals view"
          value={active}
          onChange={(v) => {
            setBox(v);
            open(null);
          }}
          options={[
            ...(q.data?.hasOwnQueue === false ? [] : [{ value: 'mine' as const, label: `Mine${data ? ` (${data.counts.mine})` : ''}`, icon: <Inbox size={14} aria-hidden /> }]),
            { value: 'team' as const, label: `Team${data ? ` (${data.counts.team})` : ''}`, icon: <Users size={14} aria-hidden /> },
            { value: 'sent' as const, label: `Sent${data?.counts.sent !== undefined ? ` (${data.counts.sent >= 100 ? '100+' : data.counts.sent})` : ''}`, icon: <Send size={14} aria-hidden /> },
          ]}
        />
      </header>

      {q.isPending && <Skeleton height="240px" radius="md" />}
      {q.isError && (
        <p className={styles.message} role="alert">
          {q.error instanceof ApiError && q.error.status === 404 ? 'Referrals are not loaded in this environment. Run npm run db:seed, then restart the server.' : 'Referrals could not be loaded. Try again in a moment.'}
        </p>
      )}

      {q.data && <DiTake take={q.data.take} />}

      {data && active !== 'sent' && (
        <KpiTiles
          tiles={[
            ...(q.data?.hasOwnQueue === false ? [] : [{ label: 'Waiting for you', value: String(data.counts.mine) }]),
            { label: 'Open for the team', value: String(data.counts.team) },
            // No question on this tile: DI's read above already offers the same one as its button.
            { label: 'Overdue', value: String(data.counts.overdue), tone: data.counts.overdue ? ('danger' as const) : ('neutral' as const) },
            { label: 'Oldest open', value: data.items.length ? age(Math.max(...data.items.map((r) => r.ageDays))).replace(' old', '') : '—' },
          ]}
        />
      )}

      {data && (
        <div className={clsx(styles.columns, selected && styles.withDetail)}>
          {data.items.length === 0 ? (
            <p className={styles.message}>{active === 'sent' ? 'You haven’t sent any referrals yet.' : active === 'mine' ? 'Nothing is waiting for you.' : 'Nothing is open for your team.'}</p>
          ) : (
            <ul className={styles.list} aria-label="Referrals">
              {data.items.map((r) => (
                <li key={r.comId}>
                  <Row item={r} showAssignee={active !== 'mine'} selected={r.comId === selected} onOpen={() => open(r.comId)} edit={data.edit} compact={Boolean(selected)} />
                </li>
              ))}
            </ul>
          )}
          {selected && <Detail key={selected} id={selected} onClose={() => open(null)} />}
        </div>
      )}
    </div>
  );
}

function Row({ item, showAssignee, selected, onOpen, edit, compact }: { item: ReferralSummary; showAssignee: boolean; selected: boolean; onOpen: () => void; edit?: ReferralsIndex['edit']; compact: boolean }) {
  const { api } = useSession();
  const toast = useToast();
  const { announce } = useAnnouncer();
  const queryClient = useQueryClient();
  // Editing in the list (DI's inline edit): stage, priority and who has it. Closing a referral, Sold above
  // all since it can pay incentive credit, is confirmed in its own view.
  const act = useMutation({
    mutationFn: (action: ReferralAction) => api.referralAction(item.comId, action),
    onSuccess: (detail) => {
      queryClient.setQueryData(['referral', item.comId], detail);
      void queryClient.invalidateQueries({ queryKey: ['referrals'] });
      announce(`Referral ${item.comId} updated.`);
    },
    onError: (err) => toast.show(err instanceof ApiError ? err.message : 'That didn’t go through. Try again.'),
  });
  const team = edit?.teams[item.queueName] ?? [];
  const inline = edit && !compact && !item.readOnly && isOpen(item.stage) ? edit : null;
  const label = `referral #${item.comId}, ${item.name}`;
  return (
    <div className={clsx(styles.row, selected && styles.rowSelected, inline && styles.rowEditable)}>
      <button type="button" className={styles.rowOpen} aria-current={selected || undefined} onClick={onOpen}>
        <span className={styles.rowMain}>
          <span className={styles.rowTitle}>{item.name}</span>
          <span className={styles.rowSub}>
            {item.typeLabel} · {item.branch}
            {showAssignee && !inline && ` · ${item.assignee?.name ?? 'Not claimed'}`}
          </span>
        </span>
        <span className={styles.rowSide}>
          {/* How late it is leads; the stage stays in view under it unless the select beside shows it. */}
          {item.overdue ? (
            <span className={styles.overdue}>
              <CircleAlert size={12} aria-hidden />
              {timing(item)}
            </span>
          ) : (
            !inline && <span className={styles.stage}>{item.stage}</span>
          )}
          {item.overdue ? !inline && <span className={styles.rowSub}>{item.stage}</span> : <span className={styles.rowSub}>{timing(item)}</span>}
        </span>
      </button>
      {inline && (
        <span className={styles.inline}>
          <select aria-label={`Stage of ${label}`} value={item.stage} disabled={act.isPending} onChange={(e) => act.mutate({ kind: 'stage', stage: e.target.value })}>
            {[...new Set([item.stage, ...inline.stages.filter((st) => st !== 'New Referral')])].map((st) => (
              <option key={st} value={st}>
                {st}
              </option>
            ))}
          </select>
          <select aria-label={`Priority of ${label}`} value={item.priority} disabled={act.isPending} onChange={(e) => act.mutate({ kind: 'priority', priority: e.target.value as 'Low' | 'Normal' | 'High' | 'Urgent' })}>
            {inline.priorities.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>
          {/* Every row keeps the same three columns: with no one to pass it to, the holder shows as text. */}
          {team.length === 0 && <span className={styles.inlineName}>{item.assignee ? `${item.assignee.name} (no one to pass it to)` : 'Not claimed'}</span>}
          {team.length > 0 && (
            <select aria-label={`Assignee of ${label}`} value={item.assignee?.employeeId ?? ''} disabled={act.isPending} onChange={(e) => act.mutate({ kind: 'assign', employeeId: Number(e.target.value) })}>
              {!item.assignee && <option value="">Not claimed</option>}
              {item.assignee && !team.some((m) => m.employeeId === item.assignee!.employeeId) && <option value={item.assignee.employeeId}>{item.assignee.name}</option>}
              {team.map((m) => (
                <option key={m.employeeId} value={m.employeeId}>
                  {m.name}
                </option>
              ))}
            </select>
          )}
        </span>
      )}
    </div>
  );
}

function Detail({ id, onClose }: { id: number; onClose: () => void }) {
  const { api, startThread, terms } = useSession();
  const navigate = useNavigate();
  const toast = useToast();
  const { announce } = useAnnouncer();
  const queryClient = useQueryClient();
  const [note, setNote] = useState('');
  const [closing, setClosing] = useState<'Sold' | 'Not Interested' | 'Done' | null>(null);
  /** Writing to the holder, by someone who may only read this one. */
  const [asking, setAsking] = useState(false);
  const [question, setQuestion] = useState('');
  const questionRef = useRef<HTMLInputElement>(null);
  // Opening the box is a click on "Ask", so the words go straight into it.
  useEffect(() => {
    if (asking) questionRef.current?.focus();
  }, [asking]);
  const q = useQuery({ queryKey: ['referral', id], queryFn: () => api.referral(id) });
  const name = q.data?.name;
  // While it's open, DI knows which referral "this" means (FE-EXP-051).
  useEffect(() => {
    if (!name) return;
    const pinned: ContextRef = { type: 'workflow_item', ref: `referral:${id}`, label: `Referral #${id}, ${name}` };
    useUi.getState().addContext('new', pinned);
    return () => useUi.getState().removeContext('new', pinned);
  }, [id, name]);
  const act = useMutation({
    mutationFn: (action: ReferralAction) => api.referralAction(id, action),
    onSuccess: (detail) => {
      queryClient.setQueryData(['referral', id], detail);
      void queryClient.invalidateQueries({ queryKey: ['referrals'] });
      setNote('');
      setClosing(null);
      announce(`Referral ${id} updated. Stage: ${detail.stage}.`);
    },
    onError: (err) => toast.show(err instanceof ApiError ? err.message : 'That didn’t go through. Try again.'),
  });

  if (q.isPending) return <Skeleton height="320px" radius="md" />;
  if (!q.data) {
    return (
      <section className={styles.detail}>
        <p className={styles.message}>This referral isn’t available. It may be outside your access.</p>
      </section>
    );
  }
  const r: ReferralDetail = q.data;
  const chip: ContextRef = { type: 'member', ref: r.memberRef, label: r.name };
  const canAct = r.canWork && isOpen(r.stage);
  const contact = r.fields.preferred_contact;
  // A follow-up task for staff closes as Done; it is not a sale.
  const task = r.category === 'Task';
  const closes = task ? ['Done'] : r.stage === 'Not Interested' ? ['Not Interested'] : ['Sold'];

  return (
    <section className={styles.detail} aria-labelledby="referral-title">
      <header className={styles.detailHead}>
        <div>
          <h2 id="referral-title" className={styles.detailTitle}>
            {r.name}
          </h2>
          <p className={styles.rowSub}>
            {r.typeLabel} · Referral #{r.comId} · {r.last4 === 'new' ? 'New prospect' : `${terms.person[0]!.toUpperCase()}${terms.person.slice(1)} ending ${r.last4}`}
          </p>
        </div>
        <button type="button" className={styles.close} aria-label="Close referral" onClick={onClose}>
          <X size={16} aria-hidden />
        </button>
      </header>

      <ol className={styles.stages} aria-label="Stage">
        {(r.stages ?? STAGES).filter((s) => isOpen(s) || closes.includes(s)).map((s) => (
          <li key={s} className={clsx(styles.stageStep, s === r.stage && styles.stageNow)} aria-current={s === r.stage ? 'step' : undefined}>
            {s}
          </li>
        ))}
      </ol>

      <dl className={styles.facts}>
        <div>
          <dt>Assigned to</dt>
          <dd>{r.assignee?.name ?? 'Not claimed'}</dd>
        </div>
        <div>
          <dt>{r.overdue ? 'Was due' : 'Due'}</dt>
          <dd className={clsx(r.overdue && styles.overdue)}>{due(r.dueAt)}</dd>
        </div>
        <div>
          <dt>Priority</dt>
          <dd>{r.priority}</dd>
        </div>
        {contact !== undefined && (
          <div>
            <dt>Prefers</dt>
            <dd>{String(contact)}</dd>
          </div>
        )}
      </dl>
      {r.readOnly ? (
        <p className={styles.note}>
          Lending staff work this follow-up and its note.{r.assignee ? ` Ask ${r.assignee.name} if the ${terms.person} needs an update.` : ''}
        </p>
      ) : (
        // Labelled as the note it is, so it doesn't read as the referral's status.
        r.notes && (
          <div className={styles.noteBlock}>
            <p className={styles.noteLabel}>Last note</p>
            <p className={styles.note}>{r.notes}</p>
          </div>
        )
      )}

      <div className={styles.actions}>
        <Button icon={<UserRound size={14} aria-hidden />} onClick={() => useUi.getState().openWorkspace({ kind: 'member', ref: r.memberRef, label: r.name })}>
          Open {terms.person}
        </Button>
        {/* Someone who may only read it asks its holder, through a task DI prepares for approval. */}
        {r.readOnly ? (
          r.assignee &&
          !asking && (
            <Button icon={<MessageSquarePlus size={14} aria-hidden />} onClick={() => setAsking(true)}>
              Ask {r.assignee.name}
            </Button>
          )
        ) : (
          <>
            <Button icon={<Sparkles size={14} aria-hidden />} onClick={() => void startThread(`Prepare me for my meeting with ${r.name}`, [chip]).then((t) => navigate(`/c/${t}`))}>
              Prepare me
            </Button>
            {r.fields.application_id !== undefined && (
              <Button icon={<Landmark size={14} aria-hidden />} onClick={() => navigate(`/m/lap?id=${r.fields.application_id}`)}>
                Open application
              </Button>
            )}
          </>
        )}
      </div>
      {r.readOnly && asking && r.assignee && (
        <form
          className={clsx(styles.noteForm, styles.askForm)}
          onSubmit={(e) => {
            e.preventDefault();
            const words = question.trim();
            if (words) void startThread(`Ask ${r.assignee!.name} about referral #${r.comId}: ${words}`).then((t) => navigate(`/c/${t}`));
          }}
        >
          <TextInput label={`What should ${r.assignee.name} know?`} placeholder="e.g. called asking for an update" maxLength={100} ref={questionRef} value={question} onChange={(e) => setQuestion(e.target.value)} />
          <Button type="submit" variant="primary" icon={<Send size={14} aria-hidden />} disabled={!question.trim()}>
            Prepare
          </Button>
        </form>
      )}

      {canAct && (
        <div className={styles.work}>
          {closing ? (
            <div className={styles.confirm} role="group" aria-label={`Confirm ${closing}`}>
              <p>{closing === 'Sold' ? 'Mark this Sold? It can drive incentive credit.' : closing === 'Done' ? 'Mark this task done?' : 'Mark this Not Interested?'} This closes it.</p>
              <div className={styles.actions}>
                <Button variant="primary" icon={<Check size={14} aria-hidden />} disabled={act.isPending} onClick={() => act.mutate({ kind: 'close', stage: closing, note: note.trim() || undefined })}>
                  Confirm
                </Button>
                <Button variant="ghost" onClick={() => setClosing(null)}>
                  Cancel
                </Button>
              </div>
            </div>
          ) : (
            <div className={styles.actions}>
              {r.stage === 'New Referral' && (
                <Button variant="primary" icon={<Play size={14} aria-hidden />} disabled={act.isPending} onClick={() => act.mutate({ kind: 'start' })}>
                  Start working
                </Button>
              )}
              {task ? (
                <Button disabled={act.isPending} onClick={() => setClosing('Done')}>
                  Mark done
                </Button>
              ) : (
                <>
                  <Button disabled={act.isPending} onClick={() => setClosing('Sold')}>
                    Sold
                  </Button>
                  <Button variant="ghost" disabled={act.isPending} onClick={() => setClosing('Not Interested')}>
                    Not interested
                  </Button>
                </>
              )}
            </div>
          )}
          <form
            className={styles.noteForm}
            onSubmit={(e) => {
              e.preventDefault();
              if (note.trim() && !closing) act.mutate({ kind: 'note', text: note.trim() });
            }}
          >
            <TextInput label="Add a note" hideLabel placeholder="Add a note, such as “left voicemail”" value={note} onChange={(e) => setNote(e.target.value)} />
            <Button type="submit" icon={<MessageSquarePlus size={14} aria-hidden />} disabled={!note.trim() || Boolean(closing) || act.isPending}>
              Add
            </Button>
          </form>
          {r.team.length > 1 && (
            <label className={styles.assign}>
              <span>Assign to</span>
              <select value={r.assignee?.employeeId ?? ''} disabled={act.isPending} onChange={(e) => act.mutate({ kind: 'assign', employeeId: Number(e.target.value) })}>
                {!r.assignee && <option value="">Not claimed</option>}
                {r.team.map((m) => (
                  <option key={m.employeeId} value={m.employeeId}>
                    {m.name}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
      )}

      <section aria-labelledby="referral-history">
        <h3 id="referral-history" className={styles.historyTitle}>
          History
        </h3>
        {r.history.length === 0 ? (
          <p className={styles.rowSub}>Sent by {r.senderName}.</p>
        ) : (
          <ol className={styles.history}>
            {r.history.map((h, i) => (
              <li key={i}>
                <span>{h.text}</span>
                <span className={styles.rowSub}>{when(h.at)}</span>
              </li>
            ))}
          </ol>
        )}
      </section>
    </section>
  );
}
