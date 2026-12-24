// Publishing a core pull as a build, end to end in a throwaway tenant of its own: a balance changed in
// the core reaches an answer, a broken pull changes nothing, and the latest build can be taken back.
// Uses the real grants, so it also shows which account may write the tables answers read.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import mysql from 'mysql2/promise';
import { validateBlock } from '@dinext/block-schemas';
import { ApprovalStore, BuildService, SourceService, coreSystem, secretKeyFrom } from '@dinext/di-core';
import { SemanticService } from '@dinext/semantic';
import { TENANT_DDL, buildDbUrl, createBuildTables, createPool, createSourceTables, dbUrl, grantRawZone, replicaDatabase, seedCoreReplica, tenantPool, type Pool } from '@dinext/tenant-db';
import { ModuleGateway, runModuleOffline, sourcesModule, type ModuleSpec, type ModuleTurn, type RunSink } from '../src/index.ts';

const SCHEMA = 'dinext_x_buildtest';
const CORE = replicaDatabase(SCHEMA);
const ADMIN_URL = process.env.DI_DB_ADMIN_URL ?? 'mysql://root:dinext_local_root@127.0.0.1:3307';
const ssl = process.env.DI_DB_SSL === '1' ? { ssl: { minVersion: 'TLSv1.2', rejectUnauthorized: true } } : {};
const connect = () => mysql.createConnection({ uri: ADMIN_URL, connectTimeout: 5000, decimalNumbers: true, dateStrings: true, ...ssl });
const up = await connect().then(async (c) => (await c.end(), true), () => false);
const SAM = { id: 'user:test-bld', name: 'Sam Taylor', title: 'DI Administrator' };

describe('asking to publish', () => {
  const spec = sourcesModule(null, () => '2026-12-24');
  const gateway = new ModuleGateway(null as never, [spec]);
  const tool = (text: string) => (spec.plan(text, {} as never) as { tool: string }).tool;
  it('routes the asks and picks the tool', () => {
    for (const [text, want] of [
      ['Publish the last pull', 'src_publish'],
      ['Publish the Symitar replica’s last pull', 'src_publish'],
      ['What would the last pull change?', 'src_publish'],
      ['Undo the last build', 'src_undo'],
      ['Roll back the build', 'src_undo'],
      ['What did the last build change?', 'src_builds'],
      ['Show the published builds', 'src_builds'],
      ['Use the Symitar replica for the next build', 'src_use'],
      ['How did the last pull go?', 'src_status'],
      ['Pull from the Symitar replica now', 'src_pull'],
    ] as const) {
      expect(gateway.match(text)?.id, text).toBe('sources');
      expect(tool(text), text).toBe(want);
    }
    for (const other of ['Did last night’s build finish?', 'Publish the board report', 'Undo that']) expect(gateway.match(other), other).toBeNull();
  });
});

describe.skipIf(!up)('publishing a pull', () => {
  let admin: mysql.Connection;
  let pool: Pool;
  let buildPool: Pool;
  let approvals: ApprovalStore;
  let sources: SourceService;
  let builds: BuildService;
  let gateway: ModuleGateway;
  let spec: ModuleSpec;
  let semantic: SemanticService;
  let connectionId = 0;
  let seq = 0;

  const q = async <T>(sql: string, params: unknown[] = []) => (await admin.query(sql, params))[0] as T[];
  const core = (sql: string, params: unknown[] = []) => admin.query(sql.replaceAll('CORE.', `\`${CORE}\`.`), params);
  const pull = () => sources.pull(connectionId, { approvalId: `t-pull-${++seq}` });
  const loans = async () => Number((await semantic.query({ metrics: ['loan_balance'] }, { canViewSql: false })).rows[0]!.loan_balance);
  /** Every value in the three tables, to prove a table is exactly what it was. */
  const prints = async () => {
    const out: string[] = [];
    for (const [t, k] of [['cdm_party', 'party_id'], ['cdm_deposit_account', 'account_id'], ['cdm_loan', 'loan_id']]) out.push(JSON.stringify(await q(`SELECT * FROM \`${SCHEMA}\`.${t} ORDER BY ${k}`)));
    return out;
  };
  const ask = async (text: string) => {
    const texts: string[] = [];
    const blocks: unknown[] = [];
    const sink: RunSink = { signal: new AbortController().signal, routing: () => {}, plan: () => 'blk_plan00000000', step: () => {}, text: async (m) => void texts.push(m), block: async (b) => void blocks.push(b), suggestion: () => {} };
    const id = `thr_bld_${++seq}`;
    const turn: ModuleTurn = { runId: `R-${id}`, threadId: id, text, user: SAM, tenant: { name: 'Harborview' }, modules: ['sources', 'admin'] };
    const out = await runModuleOffline(spec, turn, { gateway }, sink);
    for (const b of blocks) expect(validateBlock(b).ok).toBe(true);
    return { out, text: texts.join(' ') };
  };
  const approve = async (out: Awaited<ReturnType<typeof ask>>['out']) => {
    const rec = out.approval!.record;
    const decided = await approvals.decide(rec.approvalId, { decision: 'approved', userId: SAM.id, payloadHash: rec.payloadHash });
    return gateway.execute(decided, { user: SAM, modules: ['sources'], runId: 'R-exec', threadId: 'thr_bld_exec' });
  };

  beforeAll(async () => {
    admin = await connect();
    await admin.query(`DROP DATABASE IF EXISTS \`${SCHEMA}\``);
    await admin.query(`CREATE DATABASE \`${SCHEMA}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
    await admin.query(`USE \`${SCHEMA}\``);
    for (const ddl of TENANT_DDL) await admin.query(ddl);
    // The approval table as the shared test tenant's seed makes it, from any seeded tenant.
    const [from] = await q<{ s: string }>("SELECT TABLE_SCHEMA AS s FROM information_schema.TABLES WHERE TABLE_NAME = 'ai_approvals' AND TABLE_SCHEMA LIKE 'dinext\\_t\\_%' LIMIT 1");
    await admin.query(`CREATE TABLE ai_approvals LIKE \`${from!.s}\`.ai_approvals`);
    await admin.query("INSERT INTO cdm_location VALUES (1, 'Harbor', 'North', '2001-01-01'), (2, 'Eastgate', 'South', '2004-01-01')");
    const people = Array.from({ length: 400 }, (_, i) => [i + 1, `First${i + 1}`, `Last${i + 1}`, '1980-04-02', '2015-06-01', (i % 2) + 1, 'Retail', i + 1, 1]);
    await admin.query('INSERT INTO cdm_party VALUES ?', [people]);
    await admin.query('INSERT INTO cdm_deposit_account (account_id, party_id, branch_id, deposit_category, open_date, balance, rate) VALUES ?', [people.map((p) => [p[0], p[0], p[5], 'Checking', '2015-06-01', 1000 + Number(p[0]), 0.25])]);
    await admin.query('INSERT INTO cdm_loan (loan_id, party_id, branch_id, officer_id, loan_category, is_indirect, open_date, original_amount, balance, rate, days_delinquent, credit_score) VALUES ?', [people.map((p) => [p[0], p[0], p[5], 1, 'Auto', 0, '2024-01-01', 20_000, 10_000, 6.5, 0, 700])]);
    await admin.query("INSERT INTO cdm_loan (loan_id, party_id, branch_id, officer_id, loan_category, is_indirect, open_date, original_amount, balance, rate, days_delinquent, source) VALUES (9000001, 0, 1, 0, 'Auto', 0, '2024-01-01', 5000, 4000, 5, 0, 'Off-core: Participations')");
    await admin.query("INSERT INTO hist_loan_month (month_end, branch_id, loan_category, is_indirect, balance, delinquent_60_balance, loan_count, new_loan_amount, new_loan_count) VALUES ('2026-09-30', 1, 'Auto', 0, 1, 0, 1, 1, 1)");
    await admin.query("INSERT INTO meta_build VALUES ('bld_20261026', '2026-10-25', '2026-10-26 04:10:00', 'completed')");
    await admin.query(`GRANT SELECT ON \`${SCHEMA}\`.* TO 'dinext'@'%'`);
    await admin.query(`GRANT INSERT, UPDATE ON \`${SCHEMA}\`.ai_approvals TO 'dinext'@'%'`);
    await createSourceTables(admin, SCHEMA);
    await grantRawZone(admin, SCHEMA);
    await createBuildTables(admin, SCHEMA);
    await seedCoreReplica(admin, SCHEMA);
    // The core's own loans only: its replica was copied from cdm_loan, off-core rows and all.
    await core('DELETE FROM CORE.LOAN WHERE SERIAL > 9000000');

    pool = tenantPool(SCHEMA);
    buildPool = createPool(`${buildDbUrl()}/${SCHEMA}`, { connectionLimit: 2 });
    approvals = new ApprovalStore(pool);
    const url = new URL(dbUrl());
    sources = new SourceService(pool, { secretKey: secretKeyFrom(), allowedHosts: [url.hostname], ...(process.env.DI_DB_SSL === '1' ? { ssl: { minVersion: 'TLSv1.2' } } : {}) });
    builds = new BuildService(pool, () => buildPool, sources);
    semantic = await SemanticService.create(pool, 'test_cu', 'credit_union');
    spec = sourcesModule(sources, () => '2026-12-24', builds, async () => void (await semantic.refreshBuild()));
    gateway = new ModuleGateway(approvals, [spec]);
    const saved = await sources.saveLogin({ system: 'symitar', host: url.hostname, port: Number(url.port || 3306), database: CORE, login: 'core_reader', password: process.env.DI_CORE_READER_PASSWORD ?? 'core_reader_demo' }, { userId: SAM.id });
    connectionId = await sources.create({ credentialId: saved.credentialId, name: 'Symitar replica', schedule: 'Nightly at 2:00 am', tables: coreSystem('symitar')!.mappings!.map((m) => m.diTable) }, { userId: SAM.id, name: SAM.name }, { approvalId: 't-connect', on: '2026-12-24' });
  }, 240_000);

  afterAll(async () => {
    await pool?.end();
    await buildPool?.end();
    if (!admin) return;
    for (const d of await q<Record<string, string>>(`SHOW DATABASES LIKE '${SCHEMA.replaceAll('_', '\\_')}%'`)) await admin.query(`DROP DATABASE IF EXISTS \`${Object.values(d)[0]}\``);
    await admin.end();
  });

  it('won’t publish until builds use the connection', async () => {
    await pull();
    expect((await ask('Publish the last pull')).text).toMatch(/Builds don’t use the Symitar replica yet/);
    await sources.setInUse(connectionId, true, { on: '2026-12-24' });
  }, 60_000);

  it('makes answers use the core’s rows, keeps what the core doesn’t send, and undoes it exactly', async () => {
    const before = await prints();
    const was = await loans();
    // A day later in the core: a payment, a new process date.
    await core('UPDATE CORE.LOAN SET BALANCE = BALANCE - 2500 WHERE SERIAL = 200');
    await core("UPDATE CORE.CONTROL SET PROCESSDATE = '20261026'");
    await pull();
    expect(await loans()).toBe(was); // A pull alone changes no answer.
    const { out, text } = await ask('Publish the last pull');
    expect(out.outcome, text).toBe('approval');
    expect(await prints()).toEqual(before); // Nor does asking.
    const moved = 2500 + 412.37 + 1250 + 286.9;
    const done = await approve(out);
    expect(done.view?.text).toMatch(/Published/);
    expect(await loans()).toBeCloseTo(was - moved, 2);
    expect(semantic.build.asOf).toBe('2026-10-26');
    expect(semantic.build.buildId).not.toBe('bld_20261026');
    const [kept] = await q<{ credit_score: number; balance: number }>(`SELECT credit_score, balance FROM \`${SCHEMA}\`.cdm_loan WHERE loan_id = 200`);
    expect(kept).toEqual({ credit_score: 700, balance: 7500 });
    expect((await q<{ n: number }>(`SELECT COUNT(*) AS n FROM \`${SCHEMA}\`.cdm_loan WHERE source = 'Off-core: Participations' AND balance = 4000`))[0]!.n).toBe(1);
    expect((await q<{ n: number }>(`SELECT COUNT(*) AS n FROM \`${SCHEMA}\`.cdm_party`))[0]!.n).toBe(402);
    // The same approval again publishes nothing more.
    const [b] = await builds.builds();
    const again = await builds.publish({ connectionId, runId: b!.syncRunId }, { userId: SAM.id, name: SAM.name }, { approvalId: b!.approvalId });
    expect(again.publishId).toBe(b!.publishId);
    expect((await ask('What did the last build change?')).text).toMatch(/published by Sam Taylor/);

    const undo = await ask('Undo the last build');
    expect(undo.out.outcome).toBe('approval');
    await approve(undo.out);
    expect(await prints()).toEqual(before);
    expect(await loans()).toBe(was);
    expect(semantic.build.buildId).toBe('bld_20261026');
    expect((await ask('Undo the last build')).out.outcome).not.toBe('approval');
  }, 120_000);

  it('changes nothing when the pull is broken', async () => {
    const before = await prints();
    const refused = async (check: RegExp) => {
      await pull();
      const { out, text } = await ask('Publish the last pull');
      expect(out.outcome).not.toBe('approval');
      expect(text).toMatch(check);
      const run = (await sources.lastPull(connectionId))!.runId;
      await expect(builds.publish({ connectionId, runId: run }, { userId: SAM.id, name: SAM.name }, { approvalId: `t-broken-${++seq}` })).rejects.toThrow(/Nothing was published/);
      expect(await prints()).toEqual(before);
    };
    // Cut short: a tenth of the loans never arrive.
    await core('CREATE TABLE CORE.KEEP AS SELECT * FROM CORE.LOAN WHERE SERIAL <= 40');
    await core('DELETE FROM CORE.LOAN WHERE SERIAL <= 40');
    await refused(/Loan accounts: records gone/);
    await core('INSERT INTO CORE.LOAN SELECT * FROM CORE.KEEP');
    // A loan type nobody has mapped.
    await core('UPDATE CORE.LOAN SET TYPE = 88 WHERE SERIAL = 77');
    await refused(/Values DI needs/);
    await core('UPDATE CORE.LOAN SET TYPE = 1 WHERE SERIAL = 77');
    // A total that moves too far: one balance with two extra zeros.
    await core('UPDATE CORE.LOAN SET BALANCE = BALANCE * 100 WHERE SERIAL = 78');
    await refused(/Loan accounts: open balance/);
    await core('UPDATE CORE.LOAN SET BALANCE = BALANCE / 100 WHERE SERIAL = 78');
    // Data older than DI's, then data past the month-ends DI has.
    await core("UPDATE CORE.CONTROL SET PROCESSDATE = '20261020'");
    await refused(/Date of the data/);
    await core("UPDATE CORE.CONTROL SET PROCESSDATE = '20261102'");
    await refused(/Month-end history/);
    await core("UPDATE CORE.CONTROL SET PROCESSDATE = '20261026'");
  }, 180_000);

  it('publishes only the pull that was approved, and nothing at all if it fails part way', async () => {
    const before = await prints();
    await pull();
    const { out } = await ask('Publish the last pull');
    await pull();
    await expect(approve(out)).rejects.toThrow(/another pull since you approved/);
    expect(await prints()).toEqual(before);

    // The last table can't be loaded: the ones already written go back too.
    const run = (await sources.lastPull(connectionId))!.runId;
    await admin.query(`REVOKE UPDATE ON \`${SCHEMA}\`.cdm_loan FROM 'dinext_build'@'%'`);
    await expect(builds.publish({ connectionId, runId: run }, { userId: SAM.id, name: SAM.name }, { approvalId: 't-halfway' })).rejects.toThrow(/denied/i);
    await admin.query(`GRANT UPDATE ON \`${SCHEMA}\`.cdm_loan TO 'dinext_build'@'%'`);
    expect(await prints()).toEqual(before);
    expect(await q(`SELECT build_id FROM \`${SCHEMA}\`.meta_build`)).toEqual([{ build_id: 'bld_20261026' }]);
  }, 120_000);

  it('lets only the build account write the tables answers read', async () => {
    await expect(pool.query('UPDATE cdm_loan SET balance = 0 WHERE loan_id = 1')).rejects.toThrow(/denied/i);
    await expect(pool.query("INSERT INTO meta_build VALUES ('x', '2027-01-01', '2027-01-01', 'completed')")).rejects.toThrow(/denied/i);
    await expect(pool.query("UPDATE bld_run SET state = 'x'")).rejects.toThrow(/denied/i);
    await expect(buildPool.query('SELECT * FROM src_credential')).rejects.toThrow(/denied/i);
    await expect(buildPool.query('UPDATE meta_build SET as_of_date = NOW()')).rejects.toThrow(/denied/i);
  });
});
