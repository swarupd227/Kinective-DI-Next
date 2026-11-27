// Follow-through (persona review F4): work handed to someone else stays on the giver's day until it is
// done, and a failed data check can be handed to its fixer from the list (P1).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OperationsService, TaskService } from '@dinext/di-core';
import { tenantPool, warehouseAvailable, type Pool } from '@dinext/tenant-db';
import { operationsModule, tasksModule } from '../src/index.ts';

describe('asking what is waiting on others', () => {
  const spec = tasksModule({} as TaskService, {} as OperationsService, () => '2026-10-26');
  it('routes to the delegated list', () => {
    for (const q of ['Show the tasks I gave others', 'What’s waiting on others?', 'What have I delegated?']) {
      expect(spec.request.test(q), q).toBe(true);
      expect(spec.plan(q, {} as never)).toEqual({ tool: 'tsk_delegated', args: {} });
    }
  });
});

const SCHEMA = 'dinext_t_test_cu';
const up = await warehouseAvailable(SCHEMA);

describe.skipIf(!up)('follow-through on the warehouse', () => {
  let pool: Pool;
  beforeAll(() => {
    pool = tenantPool(SCHEMA);
  });
  afterAll(async () => pool.end());

  it('lists what someone gave others, open first', async () => {
    const d = await new TaskService(pool).delegated({ userId: 'u_dana', name: 'Dana Lee' });
    expect(Array.isArray(d.open)).toBe(true);
    expect(d.open.every((i) => i.open)).toBe(true);
    expect(d.done.every((i) => !i.open)).toBe(true);
  });

  it('gives each failed check an owner from the list', async () => {
    const ops = new OperationsService(pool);
    const spec = operationsModule(ops);
    const ctx = { user: { id: 'u_priya', name: 'Priya Shah' }, modules: ['operations'], runId: 'R-ops', threadId: 't' };
    const out = (await spec.tools.find((t) => t.name === 'ops_checks_list')!.run({ failed_only: true } as never, ctx as never)) as { text: string; blocks: { data: { rowActions?: { actions?: { label: string; link: string }[] }[] } }[]; suggestions?: string[] };
    if (!(await ops.checks(true)).failed) return;
    const first = out.blocks[0]!.data.rowActions![0]!.actions![0]!;
    expect(first.label).toBe('Raise with Sam');
    expect(decodeURIComponent(first.link)).toMatch(/^\/c\/new\?q=Create a task for Sam Taylor to fix the \d[\d,]* .+ rows failing the check “.+”$/);
  });
});
