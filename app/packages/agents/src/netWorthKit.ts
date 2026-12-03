// What the Net Worth agent's parts share: how a figure reads, and what a tool is handed to answer with.
import type { Block, TableBlock } from '@dinext/block-schemas';
import type { CapitalQuarter, NetWorthService, Pace } from '@dinext/di-core';
import type { ScorecardRow } from './scorecard.ts';
import type { ModuleChange, ModuleContext, ModuleSpec, ModuleTool } from './moduleAgent.ts';

export const money = (v: number) => {
  const a = Math.abs(v);
  const s = a >= 1e9 ? `$${(a / 1e9).toFixed(2)}B` : a >= 1e6 ? `$${(a / 1e6).toFixed(a >= 1e8 ? 1 : 2)}M` : `$${Math.round(a / 1e3).toLocaleString('en-US')}K`;
  return v < 0 ? `−${s}` : s;
};
export const signed = (v: number) => `${v >= 0 ? '+' : ''}${money(v)}`;
export const bp = (v: number) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v)} bp`;
export const p2 = (v: number) => `${v.toFixed(2)}%`;
export const p1 = (v: number) => `${v.toFixed(1)}%`;
export const capital1 = (s: string) => `${s.charAt(0).toUpperCase()}${s.slice(1)}`;
/** "8 bp above", "32 bp below": where a ratio stands against a mark. */
export const gap = (ratio: number, mark: number) => `${Math.round(Math.abs(ratio - mark) * 100)} bp ${ratio >= mark ? 'above' : 'below'}`;

export type Column = TableBlock['data']['columns'][number];
/** A column of text: figures come already worded. */
export const col = (field: string, headerName: string): Column => ({ field, headerName, type: 'text' });

/** Where a follow-up's figures come from; each answer names only its own. */
export const FROM = {
  report: { kind: 'table', label: '5300 Call Report', ref: 'table:cr_value' },
  plan: { kind: 'table', label: 'Budget and plan', ref: 'table:fin_budget' },
  accounts: { kind: 'table', label: 'Deposit accounts and history', ref: 'table:cdm_deposit_account' },
  loans: { kind: 'table', label: 'Loan history and charge-offs', ref: 'table:cdm_loan_chargeoff' },
  ledger: { kind: 'table', label: 'General ledger and its budget', ref: 'table:gl_balance_month' },
  rates: { kind: 'table', label: 'Deposit rate history', ref: 'table:hist_deposit_month' },
  oneTime: { kind: 'table', label: 'One-time items (illustrative)', ref: 'table:fin_one_time' },
  history: { kind: 'table', label: 'Earlier quarters (illustrative)', ref: 'table:fin_nw_history' },
  peers: { kind: 'table', label: 'Peer median (NCUA 5300)', ref: 'table:fin_peer_quarter' },
  profile: { kind: 'table', label: 'Credit union profile (illustrative)', ref: 'table:fin_cu_profile' },
  feeKinds: { kind: 'table', label: 'Fee income by kind (illustrative)', ref: 'table:fin_fee_detail' },
} satisfies Record<string, ModuleSpec['sources'][number]>;

export interface Loaded {
  q: CapitalQuarter[];
  now: CapitalQuarter;
  before: CapitalQuarter;
  bench: Awaited<ReturnType<NetWorthService['benchmarks']>>;
  pace: Pace & { quarters: number };
}

export interface NwKit {
  /** Refuses anyone without the module. */
  guard: (ctx: ModuleContext) => void;
  /** The quarters on file, the plan and peers, and the recent pace; refuses without a year of figures. */
  load: () => Promise<Loaded>;
  table: (title: string, runId: string, operation: string, columns: Column[], found: Record<string, string | number>[]) => Block;
  /** Saves the task once its card is approved. */
  apply: NonNullable<ModuleTool['apply']>;
  /** A change that saves a task: for ALCO, a person or the requester. */
  task: (p: { owner: { userId: string; name: string }; title: string; notes: string; dueInDays: number }, say: { summary: string; label: string; after: string; text: string; done: string; risk: 'low' | 'medium' }) => ModuleChange;
}

/** The scorecard's rows, so growth against plan agrees with what the Budget agent shows. */
export type Scorecard = () => Promise<ScorecardRow[]>;
