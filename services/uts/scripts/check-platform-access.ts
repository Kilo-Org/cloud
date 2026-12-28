import pg from 'pg';
import { z } from 'zod';
import { operatorClientConfig } from './connection';
import { checkPlatformAccess } from './platform-access';

/**
 * Deploy-time check of roles outside the UTS role matrix (README, "Platform roles"). Prints the
 * members of the predefined data roles, every privilege a Supabase API role holds on the identity
 * store and every grant an audit partition holds beyond its owner, and exits with status 1 when
 * there is any such privilege or grant, or when an audit partition is owned by another role.
 * `UTS_MIGRATION_DATABASE_URL` is the same admin connection the migrator uses.
 */

const environment = z
  .object({ UTS_MIGRATION_DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }) })
  .parse(process.env);

const client = new pg.Client(operatorClientConfig(environment.UTS_MIGRATION_DATABASE_URL));
await client.connect();
try {
  // The check only reads catalogs and fully-qualified uts.* objects: pin the path to the
  // catalog inside a read-only transaction, so no pooler-default schema can shadow a name.
  await client.query('BEGIN READ ONLY');
  await client.query('SET LOCAL search_path = pg_catalog, pg_temp');
  const report = await checkPlatformAccess(client);
  await client.query('COMMIT');
  for (const { role, member } of report.dataRoleMembers) console.log(`${role} member: ${member}`);
  console.log(`platform roles present: ${report.presentRoles.join(', ') || 'none'}`);
  for (const { role, privilege } of report.findings) console.log(`FAIL ${role}: ${privilege}`);
  for (const { partition, grantee, privilege } of report.auditPartitionGrants)
    console.log(`FAIL uts.${partition}: ${privilege} granted to ${grantee}`);
  for (const { partition, owner } of report.auditPartitionOwners)
    console.log(`FAIL uts.${partition}: owned by ${owner}, not by the audit_events owner`);
  if (
    report.findings.length > 0 ||
    report.auditPartitionGrants.length > 0 ||
    report.auditPartitionOwners.length > 0
  )
    process.exitCode = 1;
  else console.log('no platform role holds a privilege on the identity store');
} finally {
  await client.end();
}
