// Publishing a core pull as a build (making a pull feed the answers).
// A pull lands in src_land_* and is compared with DI; nothing more. A build takes a pull that passed
// its checks and puts its rows into the tables answers read, as one transaction, with a new row in
// meta_build. What the build replaced is kept, so the latest build can be taken back.
// The application account can't write any of these tables. The build account can, and only these.
import type mysql from 'mysql2/promise';
import { BUILD_ACCOUNT, buildPassword } from './offcore.ts';
import { SOURCE_TARGETS, landingTable } from './sources.ts';

/** Where a build keeps the rows it changed or removed, as they were. Holds the latest build's only. */
export const undoTable = (diTable: string) => `bld_undo_${diTable.replace(/^cdm_/, '')}`;

export const BUILD_DDL = [
  // One row per published build, kept after it is taken back.
  `CREATE TABLE IF NOT EXISTS bld_run (
     publish_id INT AUTO_INCREMENT PRIMARY KEY,
     build_id VARCHAR(40) NOT NULL,
     connection_id INT NOT NULL,
     connection_name VARCHAR(80) NOT NULL,
     sync_run_id INT NOT NULL,
     as_of_date DATE NOT NULL,
     previous_as_of DATE NOT NULL,
     state VARCHAR(20) NOT NULL,
     can_undo TINYINT NOT NULL DEFAULT 0,
     detail JSON NOT NULL,
     published_by VARCHAR(40) NOT NULL,
     published_name VARCHAR(80) NOT NULL,
     published_at DATETIME NOT NULL,
     approval_id VARCHAR(60) NOT NULL,
     undone_name VARCHAR(80) NULL,
     undone_at DATETIME NULL,
     undo_approval_id VARCHAR(60) NULL,
     UNIQUE KEY ux_bld_run_build (build_id),
     UNIQUE KEY ux_bld_run_approval (approval_id)
   )`,
  // The records the latest build added, so taking it back removes exactly those.
  `CREATE TABLE IF NOT EXISTS bld_added (
     di_table VARCHAR(64) NOT NULL,
     record_id INT NOT NULL,
     PRIMARY KEY (di_table, record_id)
   )`,
  ...SOURCE_TARGETS.map((t) => `CREATE TABLE IF NOT EXISTS ${undoTable(t)} LIKE ${t}`),
];

/** The build store in one tenant schema, and the build account's rights there. Safe to run again. */
export async function createBuildTables(admin: mysql.Connection, schema: string) {
  await admin.query(`USE \`${schema}\``);
  for (const ddl of BUILD_DDL) await admin.query(ddl);
  await admin.query(`CREATE USER IF NOT EXISTS '${BUILD_ACCOUNT}'@'%' IDENTIFIED BY ?`, [buildPassword()]);
  const grant = (rights: string, table: string) => admin.query(`GRANT ${rights} ON \`${schema}\`.\`${table}\` TO '${BUILD_ACCOUNT}'@'%'`);
  for (const t of SOURCE_TARGETS) {
    await grant('SELECT, INSERT, UPDATE, DELETE', t);
    await grant('SELECT, INSERT, DELETE', undoTable(t));
    await grant('SELECT', landingTable(t));
  }
  await grant('SELECT, INSERT, DELETE', 'bld_added');
  await grant('SELECT, INSERT, UPDATE', 'bld_run');
  await grant('SELECT, INSERT, DELETE', 'meta_build');
}
