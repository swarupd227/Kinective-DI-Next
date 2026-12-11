// @vitest-environment node
// Operations, the Call Report, collections, campaigns and SEG on the shared agent, against the seeded
// warehouse. No model calls are made.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { validateBlock, type Block } from '@dinext/block-schemas';
import { ApprovalError, ApprovalStore, CallReportService, CampaignService, CollectionsService, OperationsService, SegService } from '@dinext/di-core';
import { createPool, tenantPool, warehouseAvailable, type Pool } from '@dinext/tenant-db';
import { ModuleGateway, callReportModule, campaignModule, collectionsModule, operationsModule, runModuleOffline, segModule, type ModuleSpec, type ModuleTurn, type RunSink } from '../src/index.ts';

const SCHEMA = 'dinext_t_test_cu';
const up = await warehouseAvailable(SCHEMA);

function recorder() {
  const blocks: Block[] = [];
  const texts: string[] = [];
  const sink: RunSink = { signal: new AbortController().signal, routing: () => {}, plan: () => 'blk_plan00000000', step: () => {}, text: async (m) => void texts.push(m), block: async (b) => void blocks.push(b), suggestion: () => {} };
  return { sink, blocks, texts };
}

describe.skipIf(!up)('more modules against the warehouse', () => {
  let pool: Pool;
  let admin: Pool;
  let approvals: ApprovalStore;
  let gateway: ModuleGateway;
  let ops: ModuleSpec;
  let cr: ModuleSpec;
  let col: ModuleSpec;
  let cmp: ModuleSpec;
  let seg: ModuleSpec;
  const turn = (text: string, threadId: string, over: Partial<ModuleTurn> = {}): ModuleTurn => ({ runId: `R-${threadId}`, threadId, text, user: { id: 'user:1002', name: 'Sam Taylor', title: 'DI Administrator' }, tenant: { name: 'Harborview' }, modules: ['operations', 'admin', 'callreport', 'collections', 'campaigns', 'seg'], ...over });
  const run = async (spec: ModuleSpec, t: ModuleTurn) => {
    const r = recorder();
    return { r, out: await runModuleOffline(spec, t, { gateway }, r.sink) };
  };

  beforeAll(() => {
    pool = tenantPool(SCHEMA);
    admin = createPool(`${process.env.DI_DB_ADMIN_URL ?? 'mysql://root:dinext_local_root@127.0.0.1:3307'}/${SCHEMA}`);
    approvals = new ApprovalStore(pool);
    ops = operationsModule(new OperationsService(pool));
    cr = callReportModule(new CallReportService(pool));
    col = collectionsModule(new CollectionsService(pool));
    cmp = campaignModule(new CampaignService(pool));
    seg = segModule(new SegService(pool), () => '2026-10-25');
    gateway = new ModuleGateway(approvals, [ops, cr, col, cmp, seg]);
  });
  afterAll(async () => {
    await admin.query("UPDATE iam_user SET status = 'Active' WHERE name = 'Sofia Ruiz'");
    await admin.query("UPDATE iam_user SET user_class = 'Lender' WHERE name = 'Ana Ruiz' AND branch = 'Westport'");
    await admin.query('DELETE FROM col_outreach');
    await admin.query("DELETE FROM seg_interaction WHERE approval_id IS NOT NULL");
    await admin.query("UPDATE seg_company SET stage = 'Meeting Held' WHERE name = 'Acme HR'");
    await admin.query('DELETE FROM cr_adjustment');
    await admin.query('DELETE FROM cr_resolution WHERE approval_id IS NOT NULL');
    await pool.end();
    await admin.end();
  });

  it('routes each request to the right module', () => {
    const cases: [string, string][] = [['Did last night’s build finish?', 'operations'], ['Lock Tom Walsh', 'operations'], ['Which uploaders missed their late-file time?', 'operations'], ['Create a user for Maria Gomez as a Westport MSR', 'operations'], ['Sofia Ruiz has left the credit union. Remove her access.', 'operations'], ['Change Ana Ruiz at Westport to the Manager class', 'operations'], ['Who hasn’t signed in for 90 days?', 'operations'], ['Make D. Novak a Manager', 'operations'], ['Are we ready to file Q3?', 'callreport'], ['How is 025B calculated?', 'callreport'], ['Show the early-warning list', 'collections'], ['Which campaigns produced the most loan dollars?', 'campaigns'], ['Which SEGs had the most new members?', 'seg']];
    for (const [t, id] of cases) expect(gateway.match(t)?.id, t).toBe(id);
    expect(gateway.match('Show loan growth by branch')).toBeNull();
  });

  describe('operations and admin', () => {
    it('reports the build and the late uploader', async () => {
      const { r } = await run(ops, turn('Which uploaders missed their late-file time?', 'thr_a1'));
      expect(r.texts[0]).toContain('Goal scores');
      expect(validateBlock(r.blocks[0]!).ok).toBe(true);
    });

    it('names failed checks', async () => {
      const { r } = await run(ops, turn('Which checks failed this week?', 'thr_a2'));
      // The seeded checks, plus the ontology's when they have run on this database (phase 6).
      expect(r.texts[0]).toMatch(/\*\*[12] of (?:8|\d{2}) checks failed\*\*/);
      expect(r.texts[0]).toContain('Every loan has a branch');
    });

    it('answers who can do something from the class rules', async () => {
      const { r } = await run(ops, turn('Who can approve incentives?', 'thr_a3'));
      expect(r.texts[0]).toContain('Executive and Manager');
    });

    it('explains why someone can’t see something, naming the rule', async () => {
      const { r } = await run(ops, turn('Why can’t Tom Walsh see the Westport referrals?', 'thr_a4'));
      expect(r.texts[0]).toMatch(/Tom Walsh can/);
      const away = await run(ops, turn('Why can’t Sofia Ruiz approve incentives?', 'thr_a5'));
      expect(away.r.texts[0]).toContain('the MSR class doesn’t include that');
    });

    it('makes creating a user high risk with step-up, and needs the permission', async () => {
      const { out } = await run(ops, turn('Create a user for Maria Gomez as a Westport MSR', 'thr_a6'));
      expect(out.approval!.card.data).toMatchObject({ riskTier: 'high', confirmation: { stepUp: true } });
      const none = await run(ops, turn('Create a user for Maria Gomez as a Westport MSR', 'thr_a7', { modules: ['operations'] }));
      expect(none.out.approval).toBeUndefined();
    });

    it('offboards a leaver only with a second approver, never the requester', async () => {
      const { out } = await run(ops, turn('Sofia Ruiz has left the credit union. Remove her access.', 'thr_b1'));
      const card = out.approval!.card.data;
      expect(card).toMatchObject({ riskTier: 'high', summary: 'Offboard Sofia Ruiz: lock their account', confirmation: { stepUp: true, secondApprover: { role: 'An executive or another administrator' } } });
      // A second approval has a working day, not five minutes.
      expect(new Date(card.expiresAt).getTime() - Date.now()).toBeGreaterThan(60 * 60_000);
      const record = out.approval!.record;
      await expect(approvals.decide(record.approvalId, { decision: 'approved', userId: 'user:1002', payloadHash: record.payloadHash })).rejects.toMatchObject({ code: 'SECOND_APPROVER_REQUIRED' });
      const decided = await approvals.decide(record.approvalId, { decision: 'approved', userId: 'user:9229', payloadHash: record.payloadHash });
      await gateway.execute(decided, turn('', 'thr_b1', { user: { id: 'user:9229', name: 'Dana Lee', title: 'President and CEO' } }));
      expect((await new OperationsService(pool).user('Sofia Ruiz')).status).toBe('Locked');
    });

    it('lets the requester withdraw an access change, but not approve it', async () => {
      const { out } = await run(ops, turn('Change Ana Ruiz at Westport to the Manager class', 'thr_b2'));
      expect(out.approval!.card.data.summary).toBe('Move Ana Ruiz from Lender to Manager');
      expect(JSON.stringify(out.approval!.card.data.preview)).toContain('approve incentives');
      const record = out.approval!.record;
      await expect(approvals.decide(record.approvalId, { decision: 'approved', userId: 'user:1002' })).rejects.toBeInstanceOf(ApprovalError);
      expect((await approvals.decide(record.approvalId, { decision: 'denied', userId: 'user:1002' })).status).toBe('denied');
    });

    it('says plainly that sign-in history isn’t recorded', async () => {
      const { r } = await run(ops, turn('Who hasn’t signed in for 90 days?', 'thr_b3'));
      expect(r.texts[0]).toContain('doesn’t record sign-ins yet');
      expect(validateBlock(r.blocks[0]!).ok).toBe(true);
    });

    it('won’t change your own user, or impersonate anyone', async () => {
      const own = await run(ops, turn('Lock Sam Taylor', 'thr_a8'));
      expect(own.r.texts[0]).toContain('your own user');
      const spoof = await run(ops, turn('Impersonate Priya Shah', 'thr_a9'));
      expect(spoof.r.texts[0]).toContain('isn’t available');
    });
  });

  describe('call report', () => {
    it('says whether the quarter is ready, with what failed', async () => {
      const { r } = await run(cr, turn('Are we ready to file Q3?', 'thr_r1'));
      expect(r.texts[0]).toContain('isn’t ready yet');
      expect(r.texts[0]).toContain('uncategorized GL accounts');
      // The failed check names the accounts behind it, with a table to drill into.
      expect(r.texts[0]).toContain('**1795** Prepaid software licences');
      expect(r.blocks.map((b) => b.title)).toContain('Uncategorized GL accounts');
    });

    it('lists the uncategorized GL accounts, largest first, with where each likely belongs', async () => {
      const { r } = await run(cr, turn('Which GL accounts are uncategorized?', 'thr_r5'));
      expect(r.texts[0]).toContain('**3 GL accounts have** no 5300 line yet, totalling **$18,400**');
      const table = r.blocks[0] as Extract<Block, { type: 'table' }>;
      expect(validateBlock(table).ok).toBe(true);
      expect(table.data.rows!.map((x) => x.gl)).toEqual(['1795', '2310', '1188']);
      expect(table.data.rows![0]).toMatchObject({ likely: 'Prepaid and other assets', balance: 9850 });
    });

    it('builds total loans from Schedule A’s loan types, tying to the warehouse', async () => {
      const { r } = await run(cr, turn('How is 025B calculated?', 'thr_r2'));
      expect(r.texts[0]).toMatch(/Line \*\*025B\*\*, TOTAL LOANS & LEASES - Amount, is \*\*\$1,2\d{2},\d{3},\d{3}\*\* at Q3 2026/);
      const table = r.blocks[0] as Extract<Block, { type: 'table' }>;
      expect(validateBlock(table).ok).toBe(true);
      // New and used vehicle, first and junior liens, cards, unsecured and commercial.
      expect(table.data.rows!.map((x) => x.code)).toEqual(expect.arrayContaining(['385', '370', '703A', '386A', '396', '397', '718A5', '400P']));
    });

    it('shows delinquency by days past due, reportable from 60 days, and the GL behind shares', async () => {
      const dq = await run(cr, turn('Show schedule A delinquency', 'thr_r6'));
      const rows = (dq.r.blocks[0] as Extract<Block, { type: 'table' }>).data.rows!.map((x) => x.code);
      expect(rows).toEqual(expect.arrayContaining(['020B', 'DL0141', '021B', '022B', '023B', '041B', '041A']));
      const shares = await run(cr, turn('How is 013 calculated?', 'thr_r7'));
      expect(shares.r.texts[0]).toContain('It comes from the general ledger: GL 25');
      expect(shares.r.texts[0]).toContain('Member shares, certificates');
    });

    it('reports net worth, the PCA category and the CCULR, as Schedules G and H do', async () => {
      const { r } = await run(cr, turn('What’s our net worth ratio?', 'thr_r8'));
      expect(r.texts[0]).toMatch(/The net worth ratio is \*\*10\.\d{2}%\*\* at Q3 2026, up \d+ bp from Q2 2026/);
      expect(r.texts[0]).toContain('**Well Capitalized**');
      expect(r.texts[0]).toContain('it has elected the CCULR, which needs a net worth ratio of 9% or more, so it qualifies');
    });

    it('shows how the ratio got there over every quarter on file', async () => {
      const { r } = await run(cr, turn('Show our net worth ratio by quarter', 'thr_r12'));
      expect(r.texts[0]).toMatch(/It has risen(?: every quarter| or held steady every quarter) since Q3 2025, from 10\.\d{2}% to 10\.\d{2}% at Q3 2026 \(up \d+ bp in all\)\./);
      const table = r.blocks.find((b) => b.title === 'Net worth ratio, last 5 quarters') as { data: { rows: { quarter: string }[] } } | undefined;
      expect(table?.data.rows.map((x) => x.quarter)).toEqual(['Q3 2025', 'Q4 2025', 'Q1 2026', 'Q2 2026', 'Q3 2026']);
      expect(validateBlock(r.blocks[0]!).ok).toBe(true);
      // The change in the sentence is what a reader gets from the table's own figures.
      const rows = (table!.data.rows as unknown as { ratio: number; assets: string }[]);
      expect(r.texts[0]).toContain(`(up ${Math.round((rows.at(-1)!.ratio - rows[0]!.ratio) * 100)} bp in all)`);
      expect(rows.at(-1)!.assets).toMatch(/^\$1,\d{3}\.\dM$/);
      expect(r.texts[0]).toMatch(/net worth of \$\d{3}\.\dM on \$1\.\d{2}B of total assets/);
    });

    it('lists what moved, and never files', async () => {
      const { r } = await run(cr, turn('Show schedule A changes over 10% from last quarter', 'thr_r3'));
      expect(r.texts[0]).toContain('schedule A');
      const write = await run(cr, turn('Export the Q3 5300 for upload', 'thr_r4'));
      expect(write.r.texts[0]).toContain('Filing in CUOnline stays with you');
      const submit = await run(cr, turn('Submit the 5300 to CUOnline', 'thr_r4b'));
      expect(submit.r.texts[0]).toContain('I can’t submit the 5300');
    });

    it('checks DI against the prepared 5300, settles a difference with approval, and the totals follow', async () => {
      const svc = new CallReportService(pool);
      const { r } = await run(cr, turn('Check our prepared figures against DI', 'thr_r9'));
      expect(r.texts[0]).toMatch(/I compared \*\*\d+ lines\*\* with 5300_Q3_2026_prepared\.xlsx/);
      expect(r.texts[0]).toContain('**370**');
      expect(validateBlock(r.blocks[0]!).ok).toBe(true);
      const before = await svc.reconcile();
      // Member shares was settled in the seed; 013's totals only follow it.
      expect(before!.items.find((i) => i.code === '013')!.resolution!.resolution).toBe('Explained');
      expect(before!.items.find((i) => i.code === '018')!.follows).toBe(true);
      expect(before!.open.map((i) => i.code).sort()).toEqual(['003', '370']);

      const loans = (await svc.lines()).find((l) => l.code === '025B')!.current!;
      const { out } = await run(cr, turn('The prepared figure is correct on 370 because the participation sold on September 30', 'thr_r10'));
      const card = out.approval!.card.data;
      expect(card).toMatchObject({ riskTier: 'medium' });
      expect(JSON.stringify(card.preview)).toContain('025B');
      const record = out.approval!.record;
      const decided = await approvals.decide(record.approvalId, { decision: 'approved', userId: 'user:1002', payloadHash: record.payloadHash });
      await gateway.execute(decided, turn('', 'thr_r10'));
      const after = await svc.reconcile();
      expect(after!.items.map((i) => i.code)).not.toContain('370');
      expect(after!.open.map((i) => i.code)).toEqual(['003']);
      // The adjustment is its own record, carried into total loans; DI's computed figure stays beside it.
      const l370 = (await svc.lines()).find((l) => l.code === '370')!;
      expect(l370.adjusted).toBe(-1_250_000);
      expect(l370.computed! + l370.adjusted).toBe(l370.current);
      expect((await svc.lines()).find((l) => l.code === '025B')!.current).toBe(loans - 1_250_000);
      expect((await svc.adjustments())[0]).toMatchObject({ code: '370', amount: -1_250_000, reason: 'Correction', by: 'Sam Taylor' });
      const xml = await svc.xml('Harborview');
      expect(xml).toMatch(/^<\?xml version="1\.0"/);
      expect(xml).toContain('<Adjustment code="370" amount="-1250000"');
      expect(xml).toContain(`<Item code="025B" schedule="SFC">${loans - 1_250_000}</Item>`);
      // A total can't be adjusted directly.
      await expect(svc.previewAdjustment('025B', 1000)).rejects.toThrow(/is a total/);
    });

    it('writes an explanation with approval', async () => {
      const { out } = await run(cr, turn('Use this explanation for 003: Mortgage loans locked for sale in late September ahead of the October securitization.', 'thr_r11'));
      expect(out.approval!.card.data).toMatchObject({ riskTier: 'low', summary: 'Explanation for 003' });
    });

    it('is closed to anyone without it, as for a bank', async () => {
      const { r } = await run(cr, turn('Are we ready to file Q3?', 'thr_r5', { modules: [] }));
      expect(r.texts[0]).toContain('credit unions');
    });
  });

  describe('collections', () => {
    it('lists current loans showing stress, and keeps to the purview', async () => {
      const { r } = await run(col, turn('Show the early-warning list', 'thr_c1', { purviewBranches: ['Westport'] }));
      expect(r.texts[0]).toMatch(/are current but showing stress/);
      expect(validateBlock(r.blocks[0]!).ok).toBe(true);
    });

    it('queues tasks on a medium card and never contacts anyone', async () => {
      const t = turn('Queue outreach tasks for the early-warning list', 'thr_c2', { purviewBranches: ['Westport'] });
      const { out } = await run(col, t);
      expect(out.approval!.card.data.riskTier).toBe('medium');
      const a = await approvals.decide(out.approval!.record.approvalId, { decision: 'approved', userId: t.user.id, payloadHash: out.approval!.record.payloadHash });
      await gateway.execute(a, { user: t.user, purviewBranches: t.purviewBranches, modules: t.modules, runId: t.runId, threadId: t.threadId });
      const again = await run(col, turn('Show the early-warning list', 'thr_c3', { purviewBranches: ['Westport'] }));
      expect(JSON.stringify(again.r.blocks[0])).toContain('Outreach queued');
      const no = await run(col, turn('Call the borrowers on the early-warning list', 'thr_c4'));
      expect(no.out.approval).toBeUndefined();
      expect(no.r.texts[0]).toContain('don’t contact borrowers');
    });

    it('flags HELOCs reaching the end of their draw, with the payment before and after', async () => {
      const w = await new CollectionsService(pool).watchlist({ user: turn('x', 'thr_c5').user, purviewBranches: null } as never);
      const draws = w.items.filter((l) => l.draw);
      expect(draws.length).toBeGreaterThan(0);
      for (const l of draws) {
        expect(l.category).toBe('HELOC');
        expect(l.signals).toContain('HELOC draw period ending');
        // Interest only today; principal and interest after, or the whole line due.
        expect(l.draw!.paymentNow).toBeGreaterThan(0);
        expect(l.draw!.paymentNow).toBeLessThan(l.balance * 0.01);
        expect(l.draw!.paymentAfter).toBeGreaterThan(l.draw!.paymentNow);
        if (l.draw!.balloon) expect(l.draw!.paymentAfter).toBe(Math.round(l.balance));
      }
      // Asked on its own, only the HELOCs, each with its end of draw spelled out.
      const { r } = await run(col, turn('Which HELOCs are reaching the end of their draw period?', 'thr_c6'));
      expect(r.texts[0]).toMatch(/HELOCs? reach\*\* the end of the ten-year draw period in the next 12 months/);
      const table = r.blocks[0]!;
      expect(validateBlock(table).ok).toBe(true);
      const rows = table.type === 'table' ? table.data.rows! : [];
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) expect(String(row.signals)).toMatch(/HELOC draw ends \w{3} \d{4}/);
      // And on the full list too, whatever the borrower's attrition score.
      const all = await run(col, turn('Show the early-warning list', 'thr_c7'));
      expect(all.r.texts[0]).toMatch(/the end of the ten-year draw period/);
    });
  });

  describe('campaigns', () => {
    it('ranks campaigns by dollars', async () => {
      const { r } = await run(cmp, turn('Which campaigns produced the most loan dollars?', 'thr_m1'));
      expect(r.texts[0]).toContain('First home');
    });

    it('shows what suppression removed, and adds up', async () => {
      const { out, r } = await run(cmp, turn('Build an audience of members with no auto loan', 'thr_m2'));
      // Who matched first, then who is left to contact.
      expect(r.texts[0]).toMatch(/have no Auto loan\. After removing .* who opted out .* can be contacted/);
      const changes = out.approval!.card.data.preview.kind === 'diff' ? out.approval!.card.data.preview.changes : [];
      const num = (l: string) => Number(changes.find((c) => c.label.startsWith(l))?.after.replace(/,/g, '') ?? 0);
      expect(num('Matched') - num('Deceased') - num('Marketing') - num('Recent')).toBe(num('Audience'));
      expect(num('Deceased')).toBeGreaterThan(0);
    });
  });

  describe('SEG', () => {
    it('gives a meeting brief with the last interactions', async () => {
      const { r } = await run(seg, turn('Prepare me for my SEG meeting with Albany Medical', 'thr_s1'));
      expect(r.texts[0]).toContain('Board Approved');
      expect(r.texts[0]).toContain('health fair');
    });

    it('needs a note from board stages on', async () => {
      const { out, r } = await run(seg, turn('Move Acme HR to Submit Letter for Board Approval for the SEG', 'thr_s2'));
      expect(out.approval).toBeUndefined();
      expect(out.asked).toBe(true);
      expect(r.texts[0]).toContain('needs a note');
    });
  });
});
