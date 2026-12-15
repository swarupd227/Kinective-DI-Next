// Drill to records: the loans, accounts or members behind a figure, under its filters and purview,
// and the same total as the figure itself.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SemanticService } from '@dinext/semantic';
import { tenantPool, warehouseAvailable, type Pool } from '@dinext/tenant-db';
import { parseRecordsRequest, recordsModule, RECORDS_REQUEST } from '../src/index.ts';
import { recordsAction } from '../src/answer.ts';

describe('asking for the records behind a figure', () => {
  it('recognises the request and leaves other questions alone', () => {
    expect(RECORDS_REQUEST.test('Show the loans behind delinquency 60+ for Eastgate')).toBe(true);
    expect(RECORDS_REQUEST.test('List the accounts behind certificates maturing in the next 90 days')).toBe(true);
    expect(RECORDS_REQUEST.test('Show delinquency 60+ by branch')).toBe(false);
    expect(RECORDS_REQUEST.test('Show my stalled applications')).toBe(false);
  });
});

const SCHEMA = 'dinext_t_test_cu';
const up = await warehouseAvailable(SCHEMA);

describe.skipIf(!up)('records on the warehouse', () => {
  let pool: Pool;
  let svc: SemanticService;
  beforeAll(async () => {
    pool = tenantPool(SCHEMA);
    svc = await SemanticService.create(pool, 'test_cu', 'credit_union');
  });
  afterAll(async () => pool.end());

  it('reads the metric and filters from the words, using the catalog', () => {
    expect(parseRecordsRequest(svc, 'Show the loans behind delinquency 60+ for Eastgate')).toEqual({ metric: 'delinquency_ratio_60_plus', filters: [{ dimension: 'branch', values: ['Eastgate'] }] });
    expect(parseRecordsRequest(svc, 'Show the accounts behind certificates maturing in the next 90 days').metric).toBe('certificates_maturing_90_days');
    expect(parseRecordsRequest(svc, 'Show the loans behind total loan balance for auto loans at Westport').filters).toEqual(expect.arrayContaining([{ dimension: 'branch', values: ['Westport'] }, { dimension: 'loan_category', values: ['Auto'] }]));
    // What is asked for says which balance it is, so the answers' branch rows can ask in plain words.
    for (const [q, metric] of [['Show the loans in first mortgages at Eastgate', 'loan_balance'], ['Show the accounts in certificates at Eastgate', 'deposit_balance']] as const) expect(parseRecordsRequest(svc, q).metric, q).toBe(metric);
  });

  it('lists every product the branch rows ask for, under exactly its filters, with no model', async () => {
    const spec = recordsModule(svc);
    const products: [string, string, string, string?][] = [
      ['loans', 'first mortgages', 'Mortgage'], ['loans', 'indirect auto', 'Auto', 'Indirect'], ['loans', 'direct auto', 'Auto', 'Direct'], ['loans', 'business lending', 'Business'],
      ['loans', 'home equity (HELOC)', 'HELOC'], ['loans', 'credit cards', 'Credit Card'], ['loans', 'personal lending', 'Personal'],
      ['loans', 'all auto', 'Auto'], ['accounts', 'certificates', 'Certificates'], ['accounts', 'share savings', 'Share Savings'], ['accounts', 'checking', 'Checking'], ['accounts', 'money market', 'Money Market'], ['accounts', 'IRA shares', 'IRA'],
    ];
    for (const [kind, words, category, channel] of products) {
      const q = `Show the ${kind} in ${words} at Eastgate`;
      expect(spec.exact!.test(q), q).toBe(true);
      const plan = spec.plan(q, {} as never) as { args: { metric: string; filters: { dimension: string; values: string[] }[] } };
      const want = [{ dimension: 'branch', values: ['Eastgate'] }, { dimension: kind === 'loans' ? 'loan_category' : 'deposit_category', values: [category] }, ...(channel ? [{ dimension: 'origination_channel', values: [channel] }] : [])];
      expect(plan.args.filters, q).toHaveLength(want.length);
      expect(plan.args.filters, q).toEqual(expect.arrayContaining(want));
      await expect(svc.records({ metric: plan.args.metric, filters: plan.args.filters, limit: 1 }, {}), q).resolves.toBeTruthy();
    }
    expect(spec.exact!.test('Show the loans in Downtown that are 60 days past due')).toBe(false);
    const two = spec.plan('Show the loans in cards and personal loans at Eastgate', {} as never) as { args: { filters: { dimension: string; values: string[] }[] } };
    expect(two.args.filters.find((f) => f.dimension === 'loan_category')!.values.sort()).toEqual(['Credit Card', 'Personal']);
    // One product at one branch reads in plain words, without the two columns that would repeat on every row.
    const plan = spec.plan('Show the accounts in certificates at Eastgate', {} as never) as unknown as { args: never };
    const out = (await spec.tools[0]!.run(plan.args, { user: { id: 'u', name: 'Dana Lee' }, modules: ['records'], runId: 'R-cd', threadId: 't' })) as { text: string; blocks: { title?: string; data: { columns: { field: string }[] } }[] };
    expect(out.text).toMatch(/^\*\*Eastgate holds [\d,]+ certificates, \$[\d.,]+M?\.\*\*/);
    expect(out.blocks[0]!.title).toBe('Certificates at Eastgate');
    expect(out.blocks[0]!.data.columns.map((c) => c.field)).toEqual(['id', 'member', 'balance', 'rate', 'matures']);
    expect((out.blocks[0]!.data.columns[1] as { width?: number }).width).toBe(130);
    // Loan lists keep to what fits beside the panel: no term or opening date, and no LTV where none is recorded.
    const headers = async (q: string) => {
      const p = spec.plan(q, {} as never) as unknown as { args: never };
      const o = (await spec.tools[0]!.run(p.args, { user: { id: 'u', name: 'Dana Lee' }, modules: ['records'], runId: 'R-cd', threadId: 't' })) as { blocks: { data: { columns: { headerName: string }[] } }[] };
      return o.blocks[0]!.data.columns.map((c) => c.headerName);
    };
    expect(await headers('Show the loans in cards and personal loans at Eastgate')).toEqual(['Loan', 'Member', 'Type', 'Balance', 'Rate', 'Score', 'Days late']);
    expect(await headers('Show the loans in first mortgages at Eastgate')).toEqual(['Loan', 'Member', 'Balance', 'Rate', 'Score', 'LTV', 'Days late']);
  });

  it('adds up to the figure it explains', async () => {
    const r = await svc.records({ metric: 'delinquency_ratio_60_plus', filters: [{ dimension: 'branch', values: ['Eastgate'] }] }, {});
    const q = await svc.query({ metrics: ['delinquent_loan_balance'], filters: [{ dimension: 'branch', op: 'in', values: ['Eastgate'] }] }, { canViewSql: false });
    expect(r.kind).toBe('loans');
    expect(r.total).toBeCloseTo(Number(q.rows[0]!.delinquent_loan_balance), 0);
    expect(r.rows.every((x) => Number(x.days_past_due) >= 60)).toBe(true);
    expect(r.rows[0]!.member).toMatch(/^Member …\d{4}$/);
  });

  it('stays inside the purview, and names members only with member details', async () => {
    await expect(svc.records({ metric: 'loan_balance', filters: [{ dimension: 'branch', values: ['Eastgate'] }] }, { purviewBranches: ['Westport'] })).rejects.toThrow(/outside the branches you can see/);
    const mine = await svc.records({ metric: 'loan_balance', limit: 5 }, { purviewBranches: ['Westport'], memberDetails: true });
    expect(mine.rows.every((x) => x.branch === 'Westport')).toBe(true);
    expect(mine.rows[0]!.member).toMatch(/^[A-Z][a-z]+ [A-Z][a-z]+ \(…\d{4}\)$/);
  });

  it('runs as a module, and offers the drill on any block from such a metric', async () => {
    const spec = recordsModule(svc);
    const plan = spec.plan('Show the loans behind delinquency 60+ for Eastgate', {} as never);
    expect(plan).toEqual({ tool: 'rec_list', args: { metric: 'delinquency_ratio_60_plus', filters: [{ dimension: 'branch', values: ['Eastgate'] }], limit: 50 } });
    const out = (await spec.tools[0]!.run((plan as unknown as { args: never }).args, { user: { id: 'u', name: 'Dana Lee' }, modules: ['records', 'records-members'], runId: 'R-rec', threadId: 't' })) as { text: string };
    expect(out.text).toMatch(/^\*\*\d+ loans\*\* \(Eastgate\) make up delinquency ratio \(60\+ days\), \*\*\$/);
    const result = await svc.query({ metrics: ['delinquency_ratio_60_plus'], filters: [{ dimension: 'branch', op: 'in', values: ['Eastgate'] }] }, { canViewSql: false });
    expect(recordsAction(result, 'delinquency_ratio_60_plus', 'Delinquency ratio (60+ days)')).toEqual([{ id: 'records', kind: 'ask_followup', label: 'Show the loans behind it', params: { question: 'Show the loans behind delinquency ratio for Eastgate' } }]);
    const ratio = await svc.query({ metrics: ['net_worth_ratio'] }, { canViewSql: false });
    expect(recordsAction(ratio, 'net_worth_ratio', 'Net worth ratio')).toEqual([]);
  });
});
