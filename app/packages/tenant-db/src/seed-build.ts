// Adds the build store to tenants that are already seeded, without resetting anything.
// Usage: npm -w @dinext/tenant-db run seed:build
import mysql from 'mysql2/promise';
import { createBuildTables } from './build.ts';
import { ADMIN_DB_URL, dbSsl } from './db.ts';
import { TENANTS } from './generate.ts';

const admin = await mysql.createConnection({ uri: process.env.DI_DB_ADMIN_URL ?? ADMIN_DB_URL, ...dbSsl() });
for (const profile of TENANTS) {
  await createBuildTables(admin, profile.schema);
  console.log(`${profile.key}: a core pull can be published as a build`);
}
await admin.end();
