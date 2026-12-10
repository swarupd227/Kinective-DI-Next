// @vitest-environment node
// Choosing peers by size, state or name from NCUA's files, and saving the choice by approval.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { validateBlock, type Block, type TableBlock } from '@dinext/block-schemas';
import { ApprovalStore } from '@dinext/di-core';
import { SemanticService } from '@dinext/semantic';
import { loadPeerUniverse, savedPeers, savePeerGroup, tenantPool, warehouseAvailable, type Pool } from '@dinext/tenant-db';
import { ModuleGateway, PEERS_REQUEST, peersModule, readFilter, readNames, runModuleOffline, type ModuleSpec, type RunSink } from '../src/index.ts';
import { readMeasure } from '../src/peers.ts';
import { boardAnalyses, boardScorecard } from '../src/scorecard.ts';

describe('reading a peer request', () => {
  it('takes size and state from the words', () => {
    expect(readFilter('Compare us with credit unions from $1B to $3B')).toEqual({ min: 1e9, max: 3e9 });
    expect(readFilter('Compare us with credit unions between 2 and 5 billion')).toEqual({ min: 2e9, max: 5e9 });
    expect(readFilter('How do we look against Washington credit unions over $1B?')).toEqual({ state: 'WA' });
    expect(readFilter('Compare us with West Virginia credit unions')).toEqual({ state: 'WV' });
    expect(readFilter('Make credit unions from $1B to $2B our peer group')).toEqual({ min: 1e9, max: 2e9 });
    expect(readFilter('Compare us with credit unions under $500 million')).toEqual({ max: 5e8 });
    expect(readFilter('Compare us with credit unions over $500M')).toEqual({ min: 5e8 });
  });
  it('tells named credit unions from a described group', () => {
    expect(readNames('Compare us with BECU, Gesa and Numerica.')).toEqual(['BECU', 'Gesa', 'Numerica']);
    expect(readNames('Compare us with credit unions over $5B')).toEqual([]);
    expect(readNames('Compare us with plan and peers')).toEqual([]);
  });
  it('knows a question about peers over time, and which measure it is about', () => {
    for (const q of ['Are we gaining or losing ground on peers?', 'How has our margin moved against peers?', 'Show peer trends', 'How do we look against our peers over time?']) expect(PEERS_REQUEST.test(q), q).toBe(true);
    for (const q of ['How has our net worth ratio moved against peers?', 'Are we losing ground on member growth?']) expect(PEERS_REQUEST.test(q), q).toBe(false);
    expect(readMeasure('How has our margin moved against peers?')).toBe('net_interest_margin');
    expect(readMeasure('Are we gaining or losing ground on peers?')).toBeUndefined();
  });
  it('leaves other questions about peers to their own agents', () => {
    for (const q of ['How do we compare with peers on net worth, and are they seeing the same pattern?', 'How does our net charge-off ratio compare with plan and peers?', 'How are we doing against plan?']) expect(PEERS_REQUEST.test(q), q).toBe(false);
  });
});

const up = await warehouseAvailable('dinext_t_test_cu').then((ok) => ok && tenantPool('dinext_t_test_cu').query('SELECT 1 FROM fin_peer_group LIMIT 1').then(() => true, () => false));

describe.skipIf(!up)('peer comparisons on the warehouse', () => {
  let pool: Pool;
  let spec: ModuleSpec;
  let gateway: ModuleGateway;
  let card: () => ReturnType<typeof boardScorecard>;
  const ask = async (said: string) => {
    const texts: string[] = [];
    const blocks: Block[] = [];
    const sink: RunSink = { signal: new AbortController().signal, routing: () => {}, plan: () => 'blk_plan00000000', step: () => {}, text: async (m) => void texts.push(m), block: async (b) => {
      // What the screen would refuse to show must fail here too.
      const checked = validateBlock(b);
      expect(checked.ok, JSON.stringify(checked)).toBe(true);
      blocks.push(b);
    }, suggestion: () => {} };
    const out = await runModuleOffline(spec, { runId: 'R-peers', threadId: `thr_${Math.random().toString(36).slice(2, 10)}`, text: said, user: { id: 'user:9229', name: 'Dana Lee', title: 'President and CEO' }, tenant: { name: 'Test' }, modules: ['peers'] }, { gateway }, sink);
    return { text: texts.join(' '), blocks, out };
  };
  beforeAll(async () => {
    pool = tenantPool('dinext_t_test_cu');
    const semantic = await SemanticService.create(pool, 'test_cu', 'credit_union');
    card = () => boardScorecard(semantic, pool, 'credit_union');
    spec = peersModule({ pool, scorecard: async () => (await card()).rows, assets: async () => 1.9e9 });
    gateway = new ModuleGateway(new ApprovalStore(pool), [spec]);
  });
  afterAll(async () => {
    await savePeerGroup(pool, {}, { by: 'test', approvalId: 'test' });
    await pool.query('DELETE FROM fin_peer_group').catch(() => {});
  });

  it('compares with credit unions under $1B once every one is loaded', async () => {
    // The demo patch loads them; without it only those over $1B are known.
    if (!(await loadPeerUniverse(pool))) return;
    const mid = await ask('Compare us with credit unions from $100M to $500M');
    expect(mid.text).toMatch(/Against \*\*[\d,]{3,} credit unions from \$100M to \$500M in assets\*\*/);
    const small = await ask('Compare us with credit unions under $500M');
    expect(small.text).toMatch(/credit unions under \$500M in assets/);
  });
  it('compares with a size group and a state, naming the count', async () => {
    const size = await ask('Compare us with credit unions from $1B to $3B');
    expect(size.text).toMatch(/Against \*\*302 credit unions from \$1B to \$3B in assets\*\* \(Q2 2026\)/);
    expect((size.blocks[0] as TableBlock).data.rows).toHaveLength(10);
    const state = await ask('How do we look against Washington credit unions?');
    expect(state.text).toMatch(/18 Washington credit unions/);
    expect(state.text).toMatch(/in line with or better than .*\. (Ahead|Behind) on /);
    expect((state.blocks[0] as TableBlock).data.rows![0]!.against).toMatch(/^(Better|Worse|In line) \(\d+%\)$/);
  });
  it('shows a small group and named ones side by side, and asks when a name is unclear', async () => {
    const closest = await ask('Which credit unions are closest to our size?');
    expect((closest.blocks[0] as TableBlock).data.columns).toHaveLength(6);
    const names = await ask('Compare us with Boeing Employees and Navy');
    expect(names.text).toMatch(/BOEING EMPLOYEES|could be|found no/i);
    expect((await ask('Compare us with Zzyzx Savers')).text).toMatch(/found no credit union/);
  });
  it('says where we gained or lost ground, and follows one measure by quarter', async () => {
    const all = await ask('Are we gaining or losing ground on peers?');
    expect(all.text).toMatch(/^\*\*(Mostly gaining|Mostly losing ground|Mixed)\.\*\* From Q3 2025 to Q2 2026 \(the latest NCUA filings\)/);
    expect(all.text).toMatch(/we (gained ground|lost ground)/);
    expect((all.blocks[0] as TableBlock).data.rows).toHaveLength(10);
    const one = await ask('How has our margin moved against peers?');
    expect(one.text).toMatch(/^Our net interest margin went from \d+ bp (above|below) the peer median in Q3 2025 to \*\*\d+ bp (above|below)\*\* it in Q2 2026/);
    expect(one.blocks.map((b) => b.type)).toEqual(['chart', 'table']);
    const growth = await ask('How has our loan growth moved against peers?');
    expect(growth.text).toMatch(/^Our loan growth is \*\*-?\d+\.\d%\*\* today against a peer median of/);
    expect((growth.blocks[1] as TableBlock).data.columns).toHaveLength(2);
  });
  it('takes the margin gap apart so the parts add up to it', async () => {
    expect(PEERS_REQUEST.test('Why did our margin fall?')).toBe(false);
    const why = await ask('Why is our margin behind peers?');
    expect(why.text).toMatch(/^We're \*\*\d+ bp (below|above)\*\* the peer median in Q2 2026/);
    expect(why.text.length).toBeLessThan(700);
    const block = why.blocks[0] as TableBlock;
    expect(validateBlock(block).ok).toBe(true);
    const rows = block.data.rows!;
    expect(rows).toHaveLength(5);
    const bp = (v: unknown) => Number(String(v).replace('\u2212', '-').replace(/[^-\d]/g, ''));
    // The four parts add up exactly to the total, now and a year earlier, and the change column is the difference.
    for (const col of ['effect', 'was', 'change']) expect(rows.slice(0, 4).reduce((n, r) => n + bp(r[col]), 0)).toBe(bp(rows[4]![col]));
    expect(bp(rows[4]!.effect) - bp(rows[4]!.was)).toBe(bp(rows[4]!.change));
    // Our margin here is the one the scorecard history shows for that quarter.
    const nim = (await card()).rows.find((r) => r.key === 'net_interest_margin')!;
    expect(rows[4]!.ours).toBe(`${nim.trend[nim.ends!.indexOf('2026-06-30')]!.toFixed(2)}%`);
  });
  it('builds a scorecard block the screen accepts', async () => {
    const semantic = await SemanticService.create(pool, 'test_cu', 'credit_union');
    const { block } = await boardAnalyses(semantic, pool, 'credit_union').run('board.scorecard', 'R-board');
    const checked = validateBlock(block);
    expect(checked.ok, JSON.stringify(checked)).toBe(true);
    expect((block as TableBlock).data.columns.map((c) => c.headerName)).toContain('Peers (% beaten)');
  });
  it('proposes a saved group by approval, and saving it moves the scorecard', async () => {
    const card0 = await card();
    const asked = await ask('Make credit unions from $1B to $2B our peer group');
    expect(asked.out.outcome).toBe('approval');
    // The approver sees the group and all ten medians that saving rewrites.
    const approval = asked.blocks.find((b) => b.type === 'approval_card') as unknown as { data: { preview: { changes: unknown[] } } };
    expect(approval.data.preview.changes).toHaveLength(11);
    expect((await savedPeers(pool)).definition).toEqual({});
    await savePeerGroup(pool, { min: 1e9, max: 2e9 }, { by: 'Dana Lee', approvalId: 'test' });
    const card1 = await card();
    expect(card1.peers).toBe('credit unions from $1B to $2B in assets');
    expect(card1.rows.map((r) => r.peer)).not.toEqual(card0.rows.map((r) => r.peer));
    await savePeerGroup(pool, {}, { by: 'Dana Lee', approvalId: 'test' });
    expect((await card()).rows.map((r) => r.peer)).toEqual(card0.rows.map((r) => r.peer));
  });
});
