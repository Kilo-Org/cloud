import { randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { TestDatabase } from './harness';
import { renewReadiness } from './readiness';

/**
 * Organization authority holds (migration 0036). A reservation on a domain another organization
 * still verifies blocks that organization's release sync, while committing the prepared effect
 * refuses the same domain. A prepare that reserves first therefore leaves both operations stuck,
 * so a domain verified by another organization is refused before the reservation is written.
 */

const environment = 'development';
const holdSql =
  'SELECT outcome, error, batch_digest FROM uts.organization_authority_hold($1, $2, $3)';

let db: TestDatabase;
let owner: pg.Client;
let app: pg.Client;

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  app = await db.connect('uts_app_a');
});
afterAll(() => db.drop());

function syncPrepare(appOrganizationId: string, domain: string, predecessorVersion: number) {
  return {
    action: 'prepare',
    app_organization_id: appOrganizationId,
    intent_id: randomUUID(),
    predecessor_version: predecessorVersion,
    mutation_digest: 'a'.repeat(64),
    domains: [domain],
    effect: {
      kind: 'sync',
      actor: 'system:domain-transfer-test',
      workos_organization_id: `org_${randomUUID()}`,
      workos_connection_ids: [`conn_${randomUUID()}`],
      verified_domains: [domain],
      enforcement: 'required',
    },
  };
}

it('refuses a domain verified by another organization until that owner releases it', async () => {
  const ownerOrg = randomUUID();
  const transferringOrg = randomUUID();
  const domain = `${randomUUID()}.example.test`;
  await owner.query(
    `INSERT INTO uts.sso_connections (org_id, workos_connection_id, workos_organization_id)
     VALUES ($1, $2, $3)`,
    [ownerOrg, `conn_${randomUUID()}`, `org_${randomUUID()}`]
  );
  await owner.query(
    `INSERT INTO uts.sso_domains (org_id, domain, status, dns_challenge_hash, verified_at)
     VALUES ($1, $2, 'verified', $3, now())`,
    [ownerOrg, domain, randomBytes(32)]
  );
  await owner.query(
    `INSERT INTO uts.org_sso_policies (org_id, enforcement, event_version)
     VALUES ($1, 'optional', 1)`,
    [ownerOrg]
  );
  await renewReadiness(owner, environment);

  const refused = await app.query(holdSql, [
    environment,
    'web',
    syncPrepare(transferringOrg, domain, 0),
  ]);
  expect(refused.rows).toEqual([
    { outcome: 'refused', error: 'domain_conflict', batch_digest: null },
  ]);
  expect(
    (
      await owner.query('SELECT 1 FROM uts.web_organization_authority_domains WHERE domain = $1', [
        domain,
      ])
    ).rows
  ).toEqual([]);

  const released = await owner.query(
    'SELECT outcome, error FROM uts.sync_sso_organization($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
    [
      environment,
      randomUUID(),
      ownerOrg,
      `org_${randomUUID()}`,
      [],
      [],
      'optional',
      'system:domain-transfer-test',
      'web',
      2,
    ]
  );
  expect(released.rows).toEqual([{ outcome: 'applied', error: null }]);

  const prepared = await app.query(holdSql, [
    environment,
    'web',
    syncPrepare(transferringOrg, domain, 0),
  ]);
  expect(prepared.rows[0]).toMatchObject({ outcome: 'prepared', error: null });
});
