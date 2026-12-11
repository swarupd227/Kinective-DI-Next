// @vitest-environment node
// Clearing a 5300's errors and warnings: the fixes are understood wherever they're asked, each row
// offers its own, and nothing is written without approval.
import { describe, expect, it } from 'vitest';
import { CallReportService } from '@dinext/di-core';
import { createPool, tenantPool, warehouseAvailable } from '@dinext/tenant-db';
import { validateBlock } from '@dinext/block-schemas';
import { callReportModule } from '../src/index.ts';
import { moduleCard } from '../src/moduleAgent.ts';

const line = (code: string, name: string, kind = 'input') => ({ code, name, kind }) as never;
const LINES = [line('009C', 'All Other Assets'), line('825', 'Accounts Payable, Accrued Interest on Borrowings, and Other Liabilities'), line('AS0036', 'Total Other Assets', 'total')];
const GL = [
  { glNumber: '1795', name: 'Prepaid software licences', balance: 9850, opened: '2026-07-02', lastPosted: '2026-10-01', likelyLine: 'Prepaid and other assets', note: null },
  { glNumber: '2310', name: 'Suspense, card settlement', balance: 6120, opened: '2026-09-28', lastPosted: '2026-10-24', likelyLine: 'Accrued liabilities', note: null },
  { glNumber: '1188', name: 'Due from CUSO, card program', balance: 2430, opened: '2026-08-19', lastPosted: '2026-10-17', likelyLine: 'Other assets', note: null },
];
const real = new CallReportService({} as never);
const cr = { lineFor: real.lineFor.bind(real), lines: async () => LINES, uncategorized: async () => GL } as unknown as CallReportService;
const ctx = { user: { id: 'user:6001', name: 'Dana Lee' }, modules: ['callreport'], runId: 'r', threadId: 't' };

describe('an approval card', () => {
  it('holds a line name longer than it has room for', () => {
    const long = '825 Accounts Payable, Accrued Interest on Borrowings, and Other Liabilities';
    const card = moduleCard(callReportModule(cr), { approval: { approvalId: 'apr_abc123def456', operation: 'cr.gl_map', riskTier: 'medium', expiresAt: '2026-12-11T10:00:00Z', payloadHash: `sha256:${'a'.repeat(32)}` }, payload: { summary: 'Map GL 2310 to 825', changes: [{ label: long, before: '$1', after: '$2' }] } } as never, { runId: 'R-20261211-ab12', user: { id: 'user:6001', name: 'Dana Lee' } } as never);
    const changes = (card as unknown as { data: { preview: { changes: { label: string }[] } } }).data.preview.changes;
    expect(changes[0]!.label.length).toBeLessThanOrEqual(60);
    expect(JSON.stringify(validateBlock(card))).toContain('"ok":true');
  });
});

describe('fixing the 5300', () => {
  const spec = callReportModule(cr);
  const plan = (q: string) => spec.plan(q, {} as never);

  it('takes each fix to the 5300 whatever else the words mention', () => {
    for (const q of ['Which lines need an explanation?', 'Which GL accounts are uncategorized?', 'Draft explanations for the 5300 lines that moved more than 25%', 'Draft the explanation for AS0007', 'Draft the explanations for AS0007 and 003', 'Map GL 1795 to 009C', 'Map the 3 uncategorized GL accounts to their likely lines', 'How is AS0007 calculated?']) expect(spec.exact!.test(q), q).toBe(true);
    for (const q of ['Show loan growth by branch', 'Draft the explanation of the denial for this applicant', 'Which loan pipeline lines have sat in underwriting?']) expect(spec.exact!.test(q), q).toBe(false);
  });

  it('plans drafts, mappings and the lines still to explain', () => {
    expect(plan('Which lines need an explanation?')).toEqual({ tool: 'cr_variance', args: { min_pct: 25, needed_only: true } });
    expect(plan('Show all 5300 lines that moved 25% or more')).toEqual({ tool: 'cr_variance', args: { min_pct: 25 } });
    expect(plan('Draft explanations for the 5300 lines that moved more than 25%')).toEqual({ tool: 'cr_explain_draft', args: {} });
    expect(plan('Draft the explanations for AS0007 and 003')).toEqual({ tool: 'cr_explain_draft', args: { codes: ['AS0007', '003'] } });
    expect(plan('Map the 3 uncategorized GL accounts to their likely lines')).toEqual({ tool: 'cr_gl_map_suggested', args: {} });
    expect(plan('Map GL 2310 to 825')).toEqual({ tool: 'cr_gl_map', args: { gl: '2310', code: '825' } });
    expect(plan('Use this explanation for AS0007: We moved maturing cash into certificates.')).toMatchObject({ tool: 'cr_explain_write', args: { code: 'AS0007' } });
  });

  it('offers each uncategorized account its mapping, and all of them at once', async () => {
    const tool = (n: string) => spec.tools.find((t) => t.name === n)!;
    const shown = (await tool('cr_uncategorized').run({} as never, ctx as never)) as { text: string; blocks: { data: { rowActions: { actions: { label: string }[] }[]; tableActions: { label: string }[] } }[] };
    expect(shown.text).toContain('for your approval');
    expect(shown.blocks[0]!.data.rowActions.map((a) => a.actions[0]!.label)).toEqual(['Map to 009C', 'Map to 825', 'Map to 009C']);
    expect(shown.blocks[0]!.data.tableActions[0]!.label).toBe('Map them all');
    const all = (await tool('cr_gl_map_suggested').run({} as never, ctx as never)) as { change: { risk: string; apply: { code: string }[] } };
    expect(all.change.risk).toBe('medium');
    expect(all.change.apply.map((a) => a.code)).toEqual(['009C', '825', '009C']);
  });
});

const DB = 'dinext_t_test_cu';
const up = await warehouseAvailable(DB).then((ok) => ok && tenantPool(DB).query('SELECT 1 FROM cr_explanation LIMIT 1').then(() => true, () => false));
describe.skipIf(!up)('fixing the 5300, against the warehouse', () => {
  it('drafts what still needs explaining, and approving it clears the warning', async () => {
    const pool = tenantPool(DB);
    const admin = createPool(`${process.env.DI_DB_ADMIN_URL ?? 'mysql://root:dinext_local_root@127.0.0.1:3307'}/${DB}`);
    const svc = new CallReportService(pool);
    const needed = (await svc.explanations()).filter((e) => e.status === 'Needed').map((e) => e.code);
    try {
      const warned = async () => (await svc.readiness()).warnings.some((c) => c.name === 'Large balance changes are explained');
      expect(needed.length).toBeGreaterThan(0);
      expect(await warned()).toBe(true);
      const spec = callReportModule(svc);
      const asked = (await spec.tools.find((t) => t.name === 'cr_variance')!.run({ min_pct: 25, needed_only: true } as never, ctx as never)) as unknown as { text: string; blocks: { data: { rows: { code: string }[] } }[] };
      expect(asked.blocks[0]!.data.rows.map((r) => r.code).sort()).toEqual([...needed].sort());
      const tool = spec.tools.find((t) => t.name === 'cr_explain_draft')!;
      const draft = (await tool.run({} as never, ctx as never)) as { change: { text: string; apply: { code: string; explanation: string }[] } };
      expect(draft.change.apply.map((a) => a.code).sort()).toEqual([...needed].sort());
      for (const a of draft.change.apply) expect(draft.change.text).toContain(a.explanation);
      const done = (await tool.apply!(draft.change.apply as never, { approvalId: 'apr_t_crexp' } as never, ctx as never)) as unknown as { text: string };
      expect(done.text).toContain('Wrote the explanation');
      expect(await warned()).toBe(false);
    } finally {
      for (const code of needed) await admin.query("UPDATE cr_explanation SET explanation = NULL, status = 'Needed', written_by = NULL WHERE code = ?", [code]);
      await admin.end();
    }
  });
});
