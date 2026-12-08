// Delinquency in depth: the questions it answers, and the history behaving like a real loan book.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CollectionsService, DelinquencyService, OperationsService } from '@dinext/di-core';
import { validateBlock, type TableBlock } from '@dinext/block-schemas';
import { tenantPool, warehouseAvailable, type Pool } from '@dinext/tenant-db';
import { delinquencyModule } from '../src/delinquency.ts';

describe('delinquency questions', () => {
  const spec = delinquencyModule({} as DelinquencyService);
  const plan = (t: string) => spec.plan!(t, {} as never);
  it('routes collections and credit-risk questions to the right tool', () => {
    expect(plan('What are our roll rates?')).toEqual({ tool: 'dq_rolls', args: {} });
    expect(plan('What is the 30-day cure rate?')).toEqual({ tool: 'dq_rolls', args: {} });
    expect(plan('How are recent vintages performing?')).toEqual({ tool: 'dq_vintages', args: {} });
    expect(plan('Which branches and products are worst?')).toEqual({ tool: 'dq_segments', args: {} });
    expect(plan('Show the largest delinquent auto loans 90+ days')).toEqual({ tool: 'dq_loans', args: { min_days: 90, category: 'Auto' } });
    expect(plan('What is our net charge-off ratio?')).toEqual({ tool: 'dq_losses', args: {} });
    expect(plan('What is our NPL ratio?')).toEqual({ tool: 'dq_losses', args: {} });
    expect(plan('Show delinquency by aging bucket for HELOC')).toEqual({ tool: 'dq_aging', args: { category: 'HELOC' } });
  });

  it('hands late loans to the collections team, by segment or one at a time (D1)', () => {
    expect(plan('Assign the 60+ Auto loans at Eastgate to collections')).toEqual({ tool: 'dq_assign', args: { min_days: 60, category: 'Auto', branch: 'Eastgate' } });
    expect(plan('Assign loan 1234 to collections')).toEqual({ tool: 'dq_assign', args: { loan_ids: [1234], min_days: 60 } });
    expect(plan('Assign the 60+ loans at Eastgate to collections')).toEqual({ tool: 'dq_assign', args: { min_days: 60, branch: 'Eastgate' } });
    expect(plan('Show the largest delinquent Mortgage loans at Eastgate')).toEqual({ tool: 'dq_loans', args: { min_days: 60, category: 'Mortgage', branch: 'Eastgate' } });
    expect(spec.request.test('Assign the 60+ loans at Eastgate to collections')).toBe(true);
  });

  it('asks whether late loans are new or older, underwriting or collections (D2)', () => {
    expect(plan('Is the 60+ delinquency at Eastgate new loans or older ones?')).toEqual({ tool: 'dq_new_vs_older', args: { branch: 'Eastgate' } });
    expect(plan('Is our 60+ delinquency new loans or older ones?')).toEqual({ tool: 'dq_new_vs_older', args: {} });
    expect(spec.request.test('Is it an underwriting or collections problem?')).toBe(true);
  });

  it('asks who makes the weaker-credit loans (D4)', () => {
    expect(plan('Who makes our below-prime loans?')).toEqual({ tool: 'dq_by_originator', args: { band: 'below_prime' } });
    expect(plan('Show subprime delinquency by loan officer')).toEqual({ tool: 'dq_by_originator', args: { band: 'subprime' } });
    // The rows of that answer ask for the loans behind them.
    for (const q of ['Show the below-prime loans made by Roger Roberts', 'Show the below-prime indirect loans']) {
      expect(spec.exact!.test(q), q).toBe(true);
      expect(plan(q)).toMatchObject({ tool: 'dq_loans' });
    }
  });

  it('asks for a manager’s review only where it is more than one borrower', async () => {
    const officer = (key: string, balance: number, d60: number) => ({ key, loans: 100, balance, d60, ratio60: (d60 / balance) * 100 });
    // Both are far above the 2% average; Ann's late amount is spread, Bo's is nearly all one mortgage.
    const dq = {
      byOriginator: async () => ({ total: officer('all', 100e6, 2e6), byOfficer: [officer('Ann Lee', 10e6, 600e3), officer('Bo Chan', 10e6, 500e3)], byChannel: [] }),
      loans: async (q: { officer: string }) => [{ loanId: 1, partyId: 9, name: 'A Member', category: 'Mortgage', balance: q.officer === 'Ann Lee' ? 50e3 : 450e3 }],
    };
    const people = { users: async (name: string) => (name.startsWith('Manager ') ? [{ name: 'Mia Ward', userClass: 'Manager', branch: 'East', status: 'Active' }] : [{ name, userClass: 'Lender', branch: 'East' }]) };
    const m = delinquencyModule(dq as never, { people: people as never, memberLink: (id: number) => `/members/${id}` });
    const out = (await m.tools.find((x) => x.name === 'dq_by_originator')!.run({ band: 'below_prime' } as never, { user: { id: 'u', name: 'Dana Lee' }, modules: ['delinquency', 'tasks', 'records-members'], runId: 'r', threadId: 't' })) as { text: string; blocks: TableBlock[] };
    expect(out.blocks[0]!.data.rowActions!.map((a) => a.actions?.[0]?.label)).toEqual(['Ask Mia Ward', 'A Member’s $450K']);
    for (const block of out.blocks) expect(validateBlock(block)).toMatchObject({ ok: true });
    expect(out.text).toContain('Bo Chan looks high, but one mortgage is 90% of the late amount.');
  });

  it('leaves the ratio and its lineage to Analytics', () => {
    expect(spec.request.test('Where does delinquency come from?')).toBe(false);
    expect(spec.request.test('Show delinquency 60+ by branch')).toBe(false);
    expect(spec.request.test('What are our roll rates?')).toBe(true);
  });
});

const SCHEMA = 'dinext_t_test_cu';
const up = await warehouseAvailable(SCHEMA);

describe.skipIf(!up)('delinquency on the warehouse', () => {
  let pool: Pool;
  beforeAll(() => {
    pool = tenantPool(SCHEMA);
  });
  afterAll(async () => pool.end());
  const one = async (sql: string) => Number(((await pool.query(sql))[0] as Record<string, unknown>[])[0]!.n);

  it('ties 60+ to the loan history, and the buckets add up to the book', async () => {
    const svc = new DelinquencyService(pool);
    const g = await svc.aging();
    const hist = await one(`SELECT SUM(delinquent_60_balance) AS n FROM hist_loan_month WHERE month_end = '${g.month}'`);
    expect(g.delinquent60).toBeCloseTo(hist, -1);
    expect(g.buckets.map((b) => b.bucket)).toEqual(['Current', '30–59 days', '60–89 days', '90–179 days', '180–359 days', '360+ days']);
    expect(g.buckets.reduce((s, b) => s + b.balance, 0)).toBeCloseTo(g.total, 0);
    // A seasoned book: 30-59 is about 1%, 60+ under 1%, and more of 60+ is 60-179 than 180+.
    expect(g.ratio60).toBeGreaterThan(0.5);
    expect(g.ratio60).toBeLessThan(1.2);
    const early = g.buckets[2]!.balance + g.buckets[3]!.balance;
    expect(early).toBeGreaterThan(g.buckets[4]!.balance + g.buckets[5]!.balance);
  });

  it('has roll rates like a real loan book', async () => {
    const r = await new DelinquencyService(pool).rolls();
    const row = (from: string) => r.matrix.find((x) => x.from === from)!.to;
    // Most current loans stay current; a share of 30-day loans cure; most 60-day loans roll on.
    expect(row('Current')['Current']).toBeGreaterThan(98);
    expect(row('30–59 days')['Current']).toBeGreaterThan(20);
    expect(row('60–89 days')['90–179 days']).toBeGreaterThan(35);
    for (const x of r.matrix) expect(Object.values(x.to).reduce((s, v) => s + v, 0)).toBeCloseTo(100, 0);
  });

  it('turns the late loans into a worklist: each opens the member, and one approval sends them to collections (D1)', async () => {
    const svc = new DelinquencyService(pool);
    const spec = delinquencyModule(svc, { collections: new CollectionsService(pool), people: new OperationsService(pool), memberLink: (id) => `/members/tok${id}` });
    const ctx = { user: { id: 'u_dana', name: 'Dana Lee' }, modules: ['delinquency', 'collections', 'records-members'], runId: 'R-dq', threadId: 't' };
    const tool = (n: string) => spec.tools.find((t) => t.name === n)!;
    const shown = (await tool('dq_loans').run({ min_days: 60, branch: 'Eastgate', limit: 20 } as never, ctx as never)) as { text: string; blocks: TableBlock[]; suggestions: string[] };
    const table = shown.blocks[0]!;
    expect(table.data.rowActions?.length).toBe(table.data.rows!.length);
    expect(table.data.rowActions![0]!.link).toMatch(/^\/members\/tok\d+$/);
    expect(table.data.rowActions![0]!.actions![0]).toMatchObject({ label: 'To collections', link: expect.stringMatching(/^\/c\/new\?q=Assign%20.+loan%20\d+%20to%20collections$/) });
    expect(shown.suggestions).toEqual([]);
    expect(table.data.tableActions).toHaveLength(1);
    expect(table.data.columns.map((c) => c.field)).not.toContain('branch');
    const oneRow = decodeURIComponent(table.data.rowActions![0]!.actions![0]!.link.split('?q=')[1]!);
    expect(spec.plan!(oneRow, ctx as never)).toMatchObject({ tool: 'dq_assign', args: { loan_ids: [expect.any(Number)] } });
    // Without collections access the rows still open the member, but offer no assignment.
    const reader = (await tool('dq_loans').run({ min_days: 60, branch: 'Eastgate', limit: 5 } as never, { ...ctx, modules: ['delinquency', 'records-members'] } as never)) as { blocks: TableBlock[]; suggestions: string[] };
    expect(reader.blocks[0]!.data.rowActions![0]!.actions).toBeUndefined();
    expect(reader.suggestions).toEqual([]);
    const draft = (await tool('dq_assign').run({ min_days: 60, branch: 'Eastgate' } as never, ctx as never)) as { change: { summary: string; records: number; risk: string; apply: { loanIds: number[]; branches: string[] } } };
    expect(draft.change.summary).toMatch(/^Send \d+ loans at Eastgate to the collections team$/);
    expect(draft.change.risk).toBe('medium');
    expect(draft.change.apply.branches).toEqual(['Eastgate']);
    expect(draft.change.records).toBe(draft.change.apply.loanIds.length);
    await expect(tool('dq_assign').run({ min_days: 60, branch: 'Eastgate' } as never, { ...ctx, modules: ['delinquency'] } as never)).rejects.toThrow(/collections team isn’t part of your DI access/);
  });

  it('drills from a branch and product row, or a category row, to the loans behind it', async () => {
    const spec = delinquencyModule(new DelinquencyService(pool), { collections: new CollectionsService(pool) });
    const ctx = { user: { id: 'u_dana', name: 'Dana Lee' }, modules: ['delinquency', 'collections'], runId: 'R-drill', threadId: 't' };
    const run = async (n: string, a: object) => (await spec.tools.find((t) => t.name === n)!.run(a as never, ctx as never)) as { text: string; blocks: TableBlock[] };
    const asked = (link: string) => decodeURIComponent(link.split('?q=')[1]!);
    const route = (link: string) => spec.plan!(asked(link), ctx as never) as { tool: string; args: object };
    const segments = (await run('dq_segments', {})).blocks[0]!;
    const categories = (await run('dq_aging', {})).blocks[1]!;
    for (const table of [segments, categories]) {
      expect(table.data.rowActions?.length).toBe(table.data.rows!.length);
      for (const [i, row] of table.data.rows!.entries()) {
        const ask = asked(table.data.rowActions![i]!.link!);
        // Each link is a question this agent answers with that row's own category and branch.
        expect(spec.request.test(ask)).toBe(true);
        const planned = route(table.data.rowActions![i]!.link!);
        expect(planned.tool).toBe('dq_loans');
        expect(planned.args).toMatchObject({ min_days: 60, category: row.category, ...(row.branch ? { branch: row.branch } : {}) });
      }
    }
    const planned = route(segments.data.rowActions![0]!.link!);
    const drilled = await run('dq_loans', { ...planned.args, limit: 20 });
    expect(drilled.text).toContain(String(segments.data.rows![0]!.branch));
    expect(segments.data.columns[0]!.field).toBe('segment');
    // Someone who sees one branch is told which, and gets the product as the link.
    const own = { ...ctx, purviewBranches: ['Westport'] };
    const as = async (n: string, a: object) => (await spec.tools.find((t) => t.name === n)!.run(a as never, own as never)) as { text: string; blocks: TableBlock[] };
    expect((await as('dq_aging', {})).text).toMatch(/^At Westport in /);
    expect((await as('dq_segments', {})).blocks[0]!.data.columns[0]!.headerName).toBe('Product');
    expect((await as('dq_loans', { min_days: 60, limit: 50 })).text).toMatch(/loans? at Westport (is|are) 60\+|largest loans at Westport/);
    expect(drilled.text).toContain('delinquency ratios are as of September 30');
  });

  it('splits 60+ into loans newly late and those already late, by who made them (D2)', async () => {
    const svc = new DelinquencyService(pool);
    const r = (await svc.newVsOlder({ branch: 'Eastgate' }))!;
    expect(r.fresh.count + r.older.count).toBeGreaterThan(0);
    expect(r.byOfficer.reduce((s, o) => s + o.count, 0)).toBe(r.fresh.count);
    const out = (await delinquencyModule(svc).tools.find((t) => t.name === 'dq_new_vs_older')!.run({ branch: 'Eastgate' } as never, { user: { id: 'u', name: 'Dana Lee' }, modules: ['delinquency'], runId: 'R-nv', threadId: 't' } as never)) as { text: string };
    expect(out.text).toMatch(/^Of \*\*\$[\d.]+[MK]\*\* in loans at Eastgate 60\+ days past due, \*\*\$[\d.]+[MK]\*\* \(\d+%, \d+ loans\) reached 60 days since June/);
    expect(out.text).toMatch(/points to \*\*(underwriting|collections)\*\*/);
    // Every row opens exactly the loans it counted.
    const spec = delinquencyModule(svc);
    const context = { user: { id: 'u', name: 'Dana Lee' }, modules: ['delinquency'], runId: 'R-nv', threadId: 't' } as never;
    const blocks = (out as unknown as { blocks: { data: { rows: { count: number }[]; rowActions: { link?: string }[] } }[] }).blocks;
    for (const block of blocks) {
      for (const [i, rowOf] of block.data.rows.entries()) {
        const link = block.data.rowActions[i]!.link;
        if (!link) continue;
        const asked = decodeURIComponent(link.slice(link.indexOf('=') + 1).replace(/\+/g, ' '));
        expect(spec.request.test(asked)).toBe(true);
        const planned = spec.plan(asked, context) as { tool: string; args: object };
        expect(planned.tool).toBe('dq_loans');
        const opened = (await spec.tools.find((x) => x.name === 'dq_loans')!.run({ ...planned.args, min_days: 60, limit: 20 } as never, context)) as { text: string; blocks?: { data: { rows: unknown[] } }[] };
        const gone = Number(/(\d+) more (?:has|have) since/.exec(opened.text)?.[1] ?? 0);
        expect((opened.blocks?.[0]?.data.rows.length ?? 0) + gone).toBe(Math.min(100, rowOf.count));
      }
    }
  });

  it('breaks below-prime loans down by officer and channel (D4)', async () => {
    const r = await new DelinquencyService(pool).byOriginator({ maxScore: 679 });
    expect(r.total.loans).toBeGreaterThan(0);
    expect(r.byOfficer.reduce((s, o) => s + o.loans, 0)).toBe(r.total.loans);
    // Every row of the answer drills into its loans, and those are that officer's, in the band.
    const spec = delinquencyModule(new DelinquencyService(pool), { people: new OperationsService(pool) });
    const ctx = { user: { id: 'u', name: 'Dana Lee' }, modules: ['delinquency', 'tasks'], runId: 'r', threadId: 't' };
    type Out = { text: string; blocks: { data: { rows: Record<string, string | number>[]; rowActions?: { link?: string; actions?: { label: string }[] }[] } }[] };
    const who = (await spec.tools.find((x) => x.name === 'dq_by_originator')!.run({ band: 'below_prime' } as never, { ...ctx, question: 'Who makes our below-prime loans?' })) as Out;
    expect(who.blocks[0]!.data.rowActions!.filter((a) => a.link).length).toBeGreaterThan(0);
    expect(who.blocks[1]!.data.rowActions!.every((a) => a.link)).toBe(true);
    for (const block of who.blocks) expect(validateBlock(block)).toMatchObject({ ok: true });
    const officer = String(who.blocks[0]!.data.rows[0]!.key);
    const theirs = (await spec.tools.find((x) => x.name === 'dq_loans')!.run({ min_days: 60, limit: 20 } as never, { ...ctx, question: `Show the below-prime loans made by ${officer}` })) as Out;
    expect(theirs.text).toContain(`below-prime loans made by ${officer}`);
    expect(theirs.blocks[0]!.data.rows.every((x) => Number(x.score) <= 679)).toBe(true);
    expect(r.byChannel.reduce((s, o) => s + o.balance, 0)).toBeCloseTo(r.total.balance, 0);
  });

  it('keeps a branch to its own loans', async () => {
    const svc = new DelinquencyService(pool);
    const loans = await svc.loans({ purviewBranches: ['Westport'], minDays: 30, limit: 50 });
    expect(loans.length).toBeGreaterThan(0);
    expect(new Set(loans.map((l) => l.branch))).toEqual(new Set(['Westport']));
    expect(loans.every((l) => l.days >= 30)).toBe(true);
    const seg = await svc.segments({ purviewBranches: ['Westport'] });
    expect(seg.every((s) => s.branch === 'Westport')).toBe(true);
  });
});

// A bank's charge-offs and nonperforming loans come from its FFIEC Call Report, not a 5300.
const bankUp = await warehouseAvailable('dinext_t_test_bank').then((ok) => ok && tenantPool('dinext_t_test_bank').query('SELECT 1 FROM cr_value LIMIT 1').then(() => true, () => false));
describe.skipIf(!bankUp)('a bank’s losses and nonperforming loans', () => {
  it('reads RI-B and RC-N, and gives the NPL ratio', async () => {
    const pool = tenantPool('dinext_t_test_bank');
    try {
      const l = (await new DelinquencyService(pool).losses())!;
      expect(l.bank).toBe(true);
      expect(l.netChargeOffs).toBeGreaterThan(0);
      expect(l.ncoRatio).toBeGreaterThan(0);
      expect(l.ncoRatio).toBeLessThan(3);
      expect(l.nonperforming).toBeGreaterThan(0);
      expect(l.nplRatio!).toBeGreaterThan(0);
      expect(l.nplRatio!).toBeLessThan(5);
      expect(l.coverage!).toBeGreaterThan(1);
    } finally {
      await pool.end();
    }
  });
});
