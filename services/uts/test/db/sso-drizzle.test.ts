import { randomUUID } from 'node:crypto';
import type { OrganizationAuthorityHoldRequest } from '@kilocode/uts-contracts';
import { expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import { identityStoreSsoAuthority } from '../../src/subjects/authority';
import { selectedOrgSsoIsCurrent } from '../../src/subjects/selected-sso';
import { applyOrganizationAuthorityHold } from '../../src/subjects/sso-hold';
import { lockOrganizationDomains, syncSsoOrganization, syncSsoRows } from '../../src/subjects/sso-sync';
import { TestDatabase, insertAccount, renewWebReadiness } from './harness';

const orgId = randomUUID();
const newOrgId = randomUUID();
const intentId = randomUUID();
const op = randomUUID();
const domain = 'sso.example.test';
const replacement = 'replacement.example.test';
const input = {
  environment: 'development', workload: 'web', actor: 'system:fixture', operationId: op,
  orgId, workosOrganizationId: 'org_fixture', workosConnectionIds: ['conn_fixture'],
  verifiedDomains: [domain], sourceVersion: 4, enforcement: 'required' as const,
};
const prepare: OrganizationAuthorityHoldRequest = {
  action: 'prepare', intent_id: intentId, app_organization_id: orgId,
  predecessor_version: 4, mutation_digest: 'a'.repeat(64), domains: [replacement],
  effect: { kind: 'sync', actor: input.actor, workos_organization_id: 'org_fixture',
    workos_connection_ids: ['conn_replacement'], verified_domains: [replacement], enforcement: 'optional' },
};

async function capture(arm: 'legacy' | 'drizzle') {
  const db = await TestDatabase.create();
  try {
    const owner = await db.connectAsOwner();
    const app = await db.connect('uts_app_a');
    const store = new IdentityStore(app);
    await renewWebReadiness(owner, input.environment);
    const sync = async (value: typeof input) => {
      if (arm === 'drizzle') {
        const result = await syncSsoOrganization(store, value);
        return { outcome: result.outcome, error: 'error' in result ? result.error : null };
      }
      const { rows } = await app.query<{ outcome: string; error: string | null }>(
        'SELECT outcome, error FROM uts.sync_sso_organization($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
        [value.environment, value.operationId, value.orgId, value.workosOrganizationId, value.workosConnectionIds,
          value.verifiedDomains, value.enforcement, value.actor, value.workload, value.sourceVersion]
      );
      return rows[0];
    };
    const hold = async (request: OrganizationAuthorityHoldRequest) => {
      if (arm === 'drizzle') {
        const result = await applyOrganizationAuthorityHold(store, input.environment, input.workload, request);
        return result.outcome === 'refused'
          ? { outcome: result.outcome, error: result.error, batch_digest: null }
          : { outcome: result.outcome, error: null, batch_digest: result.batch_digest };
      }
      const { rows } = await app.query<{ outcome: string; error: string | null; batch_digest: string | null }>(
        'SELECT outcome, error, batch_digest FROM uts.organization_authority_hold($1, $2, $3)',
        [input.environment, input.workload, request]
      );
      return rows[0];
    };
    const first = await sync(input);
    const replay = await sync(input);
    const prepared = await hold(prepare);
    const conflicting = await sync({ ...input, operationId: '00000000-0000-4000-8000-000000000001', orgId: newOrgId });
    const reservations = (await owner.query('select domain from uts.web_organization_authority_domains order by domain')).rows;
    const digest = prepared?.batch_digest;
    if (!digest) throw new Error('Prepare did not establish the fixture hold');
    const commit = { action: 'commit', intent_id: intentId, app_organization_id: orgId, batch_digest: digest } satisfies OrganizationAuthorityHoldRequest;
    const committed = await hold(commit);
    const repeatedCommit = await hold(commit);
    const stale = await sync({ ...input, operationId: '00000000-0000-4000-8000-000000000002', sourceVersion: 3 });
    const snapshot = await owner.query(`
      select jsonb_build_object(
        'policies', (select jsonb_agg(to_jsonb(p) - 'updated_at' order by org_id) from uts.org_sso_policies p),
        'connections', (select jsonb_agg(to_jsonb(c) - array['id','selected_sso_activation','created_at','updated_at'] order by workos_connection_id) from uts.sso_connections c),
        'domains', (select jsonb_agg(to_jsonb(d) - array['id','requested_at','verified_at'] order by domain) from uts.sso_domains d),
        'holds', (select jsonb_agg(to_jsonb(h) - 'operation_id' order by intent_id) from uts.web_organization_authority_holds h),
        'reservations', (select count(*) from uts.web_organization_authority_domains),
        'receipts', (select jsonb_agg((to_jsonb(r) - array['operation_id','created_at','expires_at']) || jsonb_build_object('ttl', extract(epoch from expires_at - created_at)) order by source_version) from uts.subject_operations r),
        'audit', (select jsonb_agg((event->'data') #- '{attributes,operationId}' order by id) from uts.audit_events)
      ) as state
    `);
    return { first, replay, prepared, conflicting, reservations, committed, repeatedCommit, stale, snapshot: snapshot.rows[0] };
  } finally {
    await db.drop();
  }
}

it('matches the legacy organization sync and hold, including receipts and audit rows', async () => {
  const legacy = await capture('legacy');
  expect(legacy).toEqual(await capture('legacy'));
  expect(await capture('drizzle')).toEqual(legacy);
  expect(legacy.first?.outcome).toBe('applied');
  expect(legacy.replay?.outcome).toBe('already_applied');
  expect(legacy.conflicting).toEqual({ outcome: 'retry_later', error: 'domain_conflict' });
  expect(legacy.reservations).toEqual([{ domain: replacement }, { domain }]);
  expect(legacy.committed?.outcome).toBe('committed');
});

it.each([
  ['legacy', 'legacy'],
  ['legacy', 'drizzle'],
  ['drizzle', 'legacy'],
  ['drizzle', 'drizzle'],
])('serializes competing domain claims (%s winner, %s waiter)', async (winner, waiter) => {
  const db = await TestDatabase.create();
  try {
    const owner = await db.connectAsOwner();
    const first = await db.connect('uts_app_a');
    const second = await db.connect('uts_app_b');
    const [{ pid }] = (await second.query<{ pid: number }>('select pg_backend_pid() as pid')).rows;
    const legacy = async (client: typeof first, value: typeof input) => {
      const { rows } = await client.query<{ outcome: string; error: string | null }>(
        'SELECT outcome, error FROM uts.sync_sso_organization($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
        [value.environment, value.operationId, value.orgId, value.workosOrganizationId, value.workosConnectionIds,
          value.verifiedDomains, value.enforcement, value.actor, value.workload, value.sourceVersion]
      );
      return rows[0];
    };
    const competing = { ...input, operationId: randomUUID(), orgId: newOrgId, workosConnectionIds: ['conn_competing'] };
    let pending;
    const waitForBlockedClaim = async () => {
      pending = waiter === 'legacy' ? legacy(second, competing) : syncSsoOrganization(new IdentityStore(second), competing);
      void pending.catch(() => undefined);
      await expect.poll(async () => {
        const { rows } = await owner.query<{ locked: boolean }>(
          'select cardinality(pg_blocking_pids($1)) > 0 as locked', [pid]
        );
        return rows[0]?.locked;
      }, { timeout: 800, interval: 5 }).toBe(true);
    };
    if (winner === 'legacy') {
      await first.query('BEGIN');
      try {
        expect((await legacy(first, input))?.outcome).toBe('applied');
        await waitForBlockedClaim();
        await first.query('COMMIT');
      } catch (error) {
        await first.query('ROLLBACK');
        throw error;
      }
    } else {
      await new IdentityStore(first).transaction(async tx => {
        await lockOrganizationDomains(tx, input.orgId, input.verifiedDomains);
        expect(await syncSsoRows(tx, input)).toBe('applied');
        await waitForBlockedClaim();
      });
    }
    expect(await pending).toEqual({ outcome: 'retry_later', error: 'domain_conflict' });
    expect((await owner.query('select org_id from uts.sso_domains')).rows).toEqual([{ org_id: orgId }]);
    expect((await owner.query('select operation_id from uts.subject_operations')).rows).toEqual([{ operation_id: op }]);
  } finally {
    await db.drop();
  }
});

it('matches selected-SSO activation, advisory conflict, and row-lock refusal', async () => {
  const db = await TestDatabase.create();
  try {
    const owner = await db.connectAsOwner();
    const legacy = await db.connectAsOwner();
    const app = await db.connect('uts_app_a');
    const store = new IdentityStore(app);
    const subject = await insertAccount(owner);
    const { rows: [{ selected_sso_activation: activation }] } = await owner.query<{ selected_sso_activation: string }>(
      `insert into uts.sso_connections (org_id, workos_connection_id, workos_organization_id)
       values ($1, 'conn_current', 'org_current') returning selected_sso_activation`, [orgId]
    );
    await owner.query(
      `insert into uts.org_memberships (org_id, account_id, role, event_version) values ($1, $2, 'member', 1)`,
      [orgId, subject]
    );
    const legacyCurrent = async () => (await legacy.query<{ current: boolean }>(
      `select uts.selected_org_sso_is_current($1, $2, 'conn_current', 'org_current', $3) as current`,
      [subject, orgId, activation]
    )).rows[0].current;
    const tsCurrent = () => store.transaction(tx =>
      selectedOrgSsoIsCurrent(tx, subject, orgId, 'conn_current', 'org_current', activation)
    );
    const provenance = identityStoreSsoAuthority(store);
    expect(await provenance({ subject, workosConnectionId: 'conn_current', workosOrganizationId: 'org_current' }))
      .toEqual({ status: 'verified', appOrganizationId: orgId });
    expect(await provenance({ subject, workosConnectionId: 'conn_current', workosOrganizationId: 'org_wrong' }))
      .toEqual({ status: 'unverified' });
    expect(await legacyCurrent()).toBe(true);
    expect(await tsCurrent()).toBe(true);
    await owner.query('begin');
    await owner.query(`select pg_advisory_xact_lock(hashtextextended('uts.organization:' || $1::uuid::text, 0))`, [orgId]);
    await expect(legacyCurrent()).rejects.toMatchObject({ code: '40001' });
    await expect(tsCurrent()).rejects.toMatchObject({ sqlState: '40001' });
    await owner.query('rollback');
    await owner.query('begin');
    await owner.query('select 1 from uts.org_memberships where account_id = $1 for update', [subject]);
    await expect(legacyCurrent()).rejects.toMatchObject({ code: '55P03' });
    await expect(tsCurrent()).rejects.toMatchObject({ sqlState: '55P03' });
    await owner.query('rollback');
    await owner.query(`update uts.sso_connections set status = 'inactive' where org_id = $1`, [orgId]);
    await owner.query(`update uts.sso_connections set status = 'active' where org_id = $1`, [orgId]);
    expect(await legacyCurrent()).toBe(false);
    expect(await tsCurrent()).toBe(false);
  } finally {
    await db.drop();
  }
});
