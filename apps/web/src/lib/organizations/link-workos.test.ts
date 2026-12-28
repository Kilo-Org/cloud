import { beforeEach, describe, expect, it } from '@jest/globals';
import { Client, type PoolClient } from 'pg';
import {
  organization_sso_domains,
  organizations,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import { and, eq, sql } from 'drizzle-orm';
import { cleanupDbForTest, db, pool } from '@kilocode/web-shared/lib/drizzle';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { linkWorkos } from './link-workos';
import { linkWorkOsOrganization } from './workos-organization-link';
import { invalidateAllOrganizationSsoStatus, readOrganizationSsoStatus } from './sso-status';
import { invalidateAllSsoDiscoveryWorkosFallback } from '@/lib/auth/sso-discovery-workos-fallback';

const mockGetWorkOsClient = jest.fn<Promise<unknown>, [unknown]>();
jest.mock('@/lib/workos', () => ({
  getWorkOsClient: (options: unknown) => mockGetWorkOsClient(options),
}));

const mockGetOrganization = jest.fn<Promise<{ id: string; externalId: string | null }>, [string]>();
const mockUpdateOrganization = jest.fn<Promise<unknown>, [unknown]>();
const mockGetOrganizationByExternalId = jest.fn<
  Promise<{ id: string; name: string; domains: { domain: string; state: string }[] }>,
  [string]
>();
const mockListConnections = jest.fn<Promise<{ data: { id: string }[] }>, [unknown]>();

async function seedOrganization(name: string, ssoDomain: string | null = null) {
  const owner = await insertTestUser();
  const organization = await createTestOrganization(name, owner.id, 0);
  if (ssoDomain !== null)
    await db
      .insert(organization_sso_domains)
      .values({ organization_id: organization.id, domain: ssoDomain });
  return { id: organization.id, ownerId: owner.id };
}

async function organizationAuthorityVersion(organizationId: string) {
  const [row] = await db
    .select({ source_version: uts_web_authority_versions.source_version })
    .from(uts_web_authority_versions)
    .where(
      and(
        eq(uts_web_authority_versions.stream, 'organization'),
        eq(uts_web_authority_versions.subject, organizationId)
      )
    );
  return row?.source_version ?? null;
}

async function bindingOf(organizationId: string) {
  const [row] = await db
    .select({ externalOrgId: organizations.external_org_id })
    .from(organizations)
    .where(eq(organizations.id, organizationId));
  return row?.externalOrgId ?? null;
}

/** Pauses between lock probes; Postgres emits no event when a backend starts waiting. */
function pause(ms: number) {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

/**
 * True once some backend waits for an advisory lock in this database. The database exposes a lock
 * wait only as live state, so this integration check probes it in real time.
 */
async function isBlockedOnAdvisoryLock(reader: PoolClient) {
  for (let attempt = 0; attempt < 80; attempt++) {
    const { rows } = await reader.query<{ waiting: number }>(`
      SELECT count(*)::int AS waiting
      FROM pg_locks
      WHERE locktype = 'advisory' AND NOT granted
        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
    `);
    if (rows[0].waiting > 0) return true;
    await pause(25);
  }
  return false;
}

describe('linkWorkos', () => {
  beforeEach(cleanupDbForTest);

  beforeEach(() => {
    invalidateAllOrganizationSsoStatus();
    invalidateAllSsoDiscoveryWorkosFallback();
    mockGetOrganization.mockReset();
    mockUpdateOrganization.mockReset();
    mockGetOrganizationByExternalId.mockReset();
    mockListConnections.mockReset();
    mockListConnections.mockResolvedValue({ data: [] });
    mockGetWorkOsClient.mockReset();
    mockGetWorkOsClient.mockResolvedValue({
      organizations: {
        getOrganization: (id: string) => mockGetOrganization(id),
        getOrganizationByExternalId: (id: string) => mockGetOrganizationByExternalId(id),
        updateOrganization: (input: unknown) => mockUpdateOrganization(input),
      },
      sso: {
        listConnections: (input: unknown) => mockListConnections(input),
      },
    });
  });

  it('moves the WorkOS organization to the target', async () => {
    const target = await seedOrganization(`Link target ${crypto.randomUUID()}`, 'target.test');
    const previous = await seedOrganization(`Link previous ${crypto.randomUUID()}`);
    mockGetOrganization.mockResolvedValue({ id: 'org_workos', externalId: previous.id });

    await expect(linkWorkos(target.id, 'org_workos')).resolves.toEqual({
      id: 'org_workos',
      previousExternalId: previous.id,
    });

    // The provider calls run inside the move's transaction under a short, non-retrying budget.
    expect(mockGetWorkOsClient).toHaveBeenCalledWith({ timeout: 5000, maxRetries: 0 });
    expect(mockUpdateOrganization).toHaveBeenCalledWith({
      organization: 'org_workos',
      externalId: target.id,
    });
  });

  it('refuses to move away from a previous organization that still requires SSO', async () => {
    const target = await seedOrganization(`Link target ${crypto.randomUUID()}`);
    const previous = await seedOrganization(
      `Link previous ${crypto.randomUUID()}`,
      'previous.test'
    );
    mockGetOrganization.mockResolvedValue({ id: 'org_workos', externalId: previous.id });

    await expect(linkWorkos(target.id, 'org_workos')).rejects.toMatchObject({
      name: 'LinkWorkosRefused',
      reason: 'previous_org_requires_sso',
    });
    expect(mockUpdateOrganization).not.toHaveBeenCalled();
  });

  it('moves the canonical organization id when the caller passes an uppercase id', async () => {
    const target = await seedOrganization(`Link canonical ${crypto.randomUUID()}`, 'target.test');
    const previous = await seedOrganization(`Link canonical ${crypto.randomUUID()}`);
    mockGetOrganization.mockResolvedValue({
      id: 'org_workos',
      externalId: previous.id.toUpperCase(),
    });

    await expect(linkWorkos(target.id.toUpperCase(), 'org_workos')).resolves.toEqual({
      id: 'org_workos',
      previousExternalId: previous.id,
    });
    expect(mockUpdateOrganization).toHaveBeenCalledWith({
      organization: 'org_workos',
      externalId: target.id,
    });
  });

  it('waits for a concurrent linker holding the WorkOS organization lock', async () => {
    const target = await seedOrganization(`Link serialized ${crypto.randomUUID()}`);
    mockGetOrganization.mockResolvedValue({ id: 'org_workos_serial', externalId: null });
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(
        `SELECT pg_advisory_xact_lock(hashtextextended('link-workos:org_workos_serial', 0))`
      );
      const linking = linkWorkos(target.id, 'org_workos_serial');
      // The move reads and writes the provider only after the lock, so a concurrent run cannot
      // interleave its read with this run's write.
      expect(await isBlockedOnAdvisoryLock(holder)).toBe(true);
      expect(mockUpdateOrganization).not.toHaveBeenCalled();
      await holder.query('COMMIT');
      await expect(linking).resolves.toEqual({
        id: 'org_workos_serial',
        previousExternalId: null,
      });
      expect(mockUpdateOrganization).toHaveBeenCalledTimes(1);
    } finally {
      await holder.query('ROLLBACK').catch(() => {});
      holder.release();
    }
  });

  it('repairs an uppercase external id instead of treating it as the target', async () => {
    const target = await seedOrganization(`Link repair ${crypto.randomUUID()}`, 'target.test');
    mockGetOrganization.mockResolvedValue({
      id: 'org_workos',
      externalId: target.id.toUpperCase(),
    });

    await expect(linkWorkos(target.id, 'org_workos')).resolves.toEqual({
      id: 'org_workos',
      previousExternalId: null,
    });
    // The provider holds the right organization under the wrong spelling, so it is rewritten.
    expect(mockUpdateOrganization).toHaveBeenCalledWith({
      organization: 'org_workos',
      externalId: target.id,
    });
  });

  it('gives up waiting for a contested row lock instead of pinning the move', async () => {
    const target = await seedOrganization(`Link contested ${crypto.randomUUID()}`);
    mockGetOrganization.mockResolvedValue({ id: 'org_workos_contested', externalId: null });
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM organizations WHERE id = $1 FOR UPDATE', [target.id]);
      // The move stops at its 5 s row-lock budget rather than the provider call's default.
      await expect(linkWorkos(target.id, 'org_workos_contested')).rejects.toMatchObject({
        cause: { code: '55P03' },
      });
    } finally {
      await holder.query('ROLLBACK').catch(() => {});
      holder.release();
    }
  }, 30_000);

  it('moves a backfilled binding off the predecessor onto the target', async () => {
    const workosOrgId = `org_workos_${crypto.randomUUID()}`;
    const target = await seedOrganization(`Link binding ${crypto.randomUUID()}`, 'target.test');
    const previous = await seedOrganization(`Link binding previous ${crypto.randomUUID()}`);
    await db
      .update(organizations)
      .set({ external_org_id: workosOrgId })
      .where(eq(organizations.id, previous.id));
    mockGetOrganization.mockResolvedValue({ id: workosOrgId, externalId: previous.id });

    await expect(linkWorkos(target.id, workosOrgId)).resolves.toEqual({
      id: workosOrgId,
      previousExternalId: previous.id,
    });

    expect(mockUpdateOrganization).toHaveBeenCalledWith({
      organization: workosOrgId,
      externalId: target.id,
    });
    await expect(bindingOf(previous.id)).resolves.toBeNull();
    await expect(bindingOf(target.id)).resolves.toBe(workosOrgId);
    // The reciprocal link writer the admin flow runs next would otherwise hit the unique index.
    await expect(linkWorkOsOrganization(target.id, workosOrgId)).resolves.toBeUndefined();
  });

  it('refuses a binding another live organization holds before calling WorkOS', async () => {
    const workosOrgId = `org_workos_${crypto.randomUUID()}`;
    const target = await seedOrganization(`Link conflict ${crypto.randomUUID()}`);
    const previous = await seedOrganization(`Link conflict previous ${crypto.randomUUID()}`);
    const holder = await seedOrganization(`Link conflict holder ${crypto.randomUUID()}`);
    await db
      .update(organizations)
      .set({ external_org_id: workosOrgId })
      .where(eq(organizations.id, holder.id));
    mockGetOrganization.mockResolvedValue({ id: workosOrgId, externalId: previous.id });

    await expect(linkWorkos(target.id, workosOrgId)).rejects.toMatchObject({
      name: 'LinkWorkosRefused',
      reason: 'binding_conflict',
    });
    expect(mockUpdateOrganization).not.toHaveBeenCalled();
    await expect(bindingOf(holder.id)).resolves.toBe(workosOrgId);
    await expect(bindingOf(target.id)).resolves.toBeNull();
  });

  it('refuses a target already linked to another WorkOS organization', async () => {
    const workosOrgId = `org_workos_${crypto.randomUUID()}`;
    const target = await seedOrganization(`Link target bound ${crypto.randomUUID()}`);
    await db
      .update(organizations)
      .set({ external_org_id: `org_other_${crypto.randomUUID()}` })
      .where(eq(organizations.id, target.id));
    mockGetOrganization.mockResolvedValue({ id: workosOrgId, externalId: null });

    await expect(linkWorkos(target.id, workosOrgId)).rejects.toMatchObject({
      name: 'LinkWorkosRefused',
      reason: 'binding_conflict',
    });
    expect(mockUpdateOrganization).not.toHaveBeenCalled();
  });

  it('ignores an external id that is not one of our organizations', async () => {
    const workosOrgId = `org_workos_${crypto.randomUUID()}`;
    const target = await seedOrganization(`Link foreign ${crypto.randomUUID()}`);
    mockGetOrganization.mockResolvedValue({ id: workosOrgId, externalId: 'not-an-organization' });

    await expect(linkWorkos(target.id, workosOrgId)).resolves.toEqual({
      id: workosOrgId,
      previousExternalId: 'not-an-organization',
    });

    expect(mockUpdateOrganization).toHaveBeenCalledWith({
      organization: workosOrgId,
      externalId: target.id,
    });
    await expect(bindingOf(target.id)).resolves.toBe(workosOrgId);
  });

  it('leaves a predecessor bound to a different WorkOS organization untouched', async () => {
    const workosOrgId = `org_workos_${crypto.randomUUID()}`;
    const otherWorkosId = `org_other_${crypto.randomUUID()}`;
    const target = await seedOrganization(`Link other ${crypto.randomUUID()}`);
    const previous = await seedOrganization(`Link other previous ${crypto.randomUUID()}`);
    await db
      .update(organizations)
      .set({ external_org_id: otherWorkosId })
      .where(eq(organizations.id, previous.id));
    mockGetOrganization.mockResolvedValue({ id: workosOrgId, externalId: previous.id });

    await expect(linkWorkos(target.id, workosOrgId)).resolves.toEqual({
      id: workosOrgId,
      previousExternalId: previous.id,
    });

    await expect(bindingOf(previous.id)).resolves.toBe(otherWorkosId);
    await expect(bindingOf(target.id)).resolves.toBe(workosOrgId);
  });

  it('refuses to move away from a predecessor that still has a directory', async () => {
    const workosOrgId = `org_workos_${crypto.randomUUID()}`;
    const target = await seedOrganization(`Link directory ${crypto.randomUUID()}`);
    const previous = await seedOrganization(`Link directory previous ${crypto.randomUUID()}`);
    await db
      .update(organizations)
      .set({
        external_org_id: workosOrgId,
        directory_id: `directory_${crypto.randomUUID()}`,
      })
      .where(eq(organizations.id, previous.id));
    mockGetOrganization.mockResolvedValue({ id: workosOrgId, externalId: previous.id });

    await expect(linkWorkos(target.id, workosOrgId)).rejects.toMatchObject({
      name: 'LinkWorkosRefused',
      reason: 'directory_bound',
    });
    expect(mockUpdateOrganization).not.toHaveBeenCalled();
    await expect(bindingOf(previous.id)).resolves.toBe(workosOrgId);
    await expect(bindingOf(target.id)).resolves.toBeNull();
  });

  it('settles a move the provider already applied while one stale holder remains', async () => {
    const workosOrgId = `org_workos_${crypto.randomUUID()}`;
    const target = await seedOrganization(`Link retry ${crypto.randomUUID()}`, 'retry.test');
    const holder = await seedOrganization(`Link retry holder ${crypto.randomUUID()}`);
    await db
      .update(organizations)
      .set({ external_org_id: workosOrgId })
      .where(eq(organizations.id, holder.id));
    mockGetOrganization.mockResolvedValue({ id: workosOrgId, externalId: target.id });

    // The earlier attempt moved the provider and its local transaction rolled back.
    await expect(linkWorkos(target.id, workosOrgId)).resolves.toEqual({
      id: workosOrgId,
      previousExternalId: null,
    });

    expect(mockUpdateOrganization).not.toHaveBeenCalled();
    await expect(bindingOf(holder.id)).resolves.toBeNull();
    await expect(bindingOf(target.id)).resolves.toBe(workosOrgId);
  });

  it('advances the organization authority version of the target and the emptied holder', async () => {
    const workosOrgId = `org_workos_${crypto.randomUUID()}`;
    const target = await seedOrganization(`Link versioned ${crypto.randomUUID()}`, 'target.test');
    const previous = await seedOrganization(`Link versioned previous ${crypto.randomUUID()}`);
    await db
      .update(organizations)
      .set({ external_org_id: workosOrgId })
      .where(eq(organizations.id, previous.id));
    mockGetOrganization.mockResolvedValue({ id: workosOrgId, externalId: previous.id });
    await expect(organizationAuthorityVersion(target.id)).resolves.toBeNull();
    await expect(organizationAuthorityVersion(previous.id)).resolves.toBeNull();

    await linkWorkos(target.id, workosOrgId);

    const targetVersion = await organizationAuthorityVersion(target.id);
    if (targetVersion === null) throw new Error('expected an organization authority version');
    expect(targetVersion).toBeGreaterThan(0);
    await expect(organizationAuthorityVersion(previous.id)).resolves.toBeGreaterThan(0);

    // A later relink of the same binding advances the version again, never backwards.
    await linkWorkOsOrganization(target.id, workosOrgId);
    await expect(organizationAuthorityVersion(target.id)).resolves.toBeGreaterThan(targetVersion);
  });

  it('invalidates cached SSO status for the target and predecessor on a successful move', async () => {
    const workosOrgId = 'org_workos_cache_success';
    const target = await seedOrganization(`Link cache success ${crypto.randomUUID()}`);
    const previous = await seedOrganization(`Link cache success previous ${crypto.randomUUID()}`);
    await db
      .update(organizations)
      .set({ external_org_id: workosOrgId })
      .where(eq(organizations.id, previous.id));
    mockGetOrganizationByExternalId.mockResolvedValue({
      id: 'workos_org_cached_success',
      name: 'Cached Success Organization',
      domains: [],
    });
    await readOrganizationSsoStatus(target.id);
    await readOrganizationSsoStatus(previous.id);
    expect(mockGetOrganizationByExternalId).toHaveBeenCalledTimes(2);

    mockGetOrganization.mockResolvedValue({ id: workosOrgId, externalId: previous.id });
    mockUpdateOrganization.mockResolvedValue({});
    await linkWorkos(target.id, workosOrgId);

    await readOrganizationSsoStatus(target.id);
    await readOrganizationSsoStatus(previous.id);
    expect(mockGetOrganizationByExternalId).toHaveBeenCalledTimes(4);
    expect(
      mockGetOrganizationByExternalId.mock.calls.filter(
        ([organizationId]) => organizationId === previous.id
      )
    ).toHaveLength(2);
  });

  it('invalidates cached SSO status for the target and predecessor when updating the WorkOS organization fails', async () => {
    const workosOrgId = 'org_workos_cache_failure';
    const target = await seedOrganization(`Link cache failure ${crypto.randomUUID()}`);
    const previous = await seedOrganization(`Link cache failure previous ${crypto.randomUUID()}`);
    await db
      .update(organizations)
      .set({ external_org_id: workosOrgId })
      .where(eq(organizations.id, previous.id));
    mockGetOrganizationByExternalId.mockResolvedValue({
      id: 'workos_org_cached_failure',
      name: 'Cached Failure Organization',
      domains: [],
    });
    await readOrganizationSsoStatus(target.id);
    await readOrganizationSsoStatus(previous.id);
    expect(mockGetOrganizationByExternalId).toHaveBeenCalledTimes(2);

    mockGetOrganization.mockResolvedValue({ id: workosOrgId, externalId: previous.id });
    mockUpdateOrganization.mockRejectedValue(new Error('WorkOS write failed'));
    await expect(linkWorkos(target.id, workosOrgId)).rejects.toThrow('WorkOS write failed');

    await readOrganizationSsoStatus(target.id);
    await readOrganizationSsoStatus(previous.id);
    expect(mockGetOrganizationByExternalId).toHaveBeenCalledTimes(4);
    expect(
      mockGetOrganizationByExternalId.mock.calls.filter(
        ([organizationId]) => organizationId === previous.id
      )
    ).toHaveLength(2);
  });

  it('invalidates cached SSO status for the target and predecessor when the transaction fails after updating WorkOS', async () => {
    const workosOrgId = `org_workos_cache_commit_${crypto.randomUUID()}`;
    const target = await seedOrganization(`Link cache commit ${crypto.randomUUID()}`);
    const previous = await seedOrganization(`Link cache commit previous ${crypto.randomUUID()}`);
    await db
      .update(organizations)
      .set({ external_org_id: workosOrgId })
      .where(eq(organizations.id, previous.id));
    mockGetOrganizationByExternalId.mockResolvedValue({
      id: `workos_org_cached_commit_${crypto.randomUUID()}`,
      name: 'Cached Commit Organization',
      domains: [],
    });
    await readOrganizationSsoStatus(target.id);
    await readOrganizationSsoStatus(previous.id);
    expect(mockGetOrganizationByExternalId).toHaveBeenCalledTimes(2);

    mockGetOrganization.mockResolvedValue({ id: workosOrgId, externalId: previous.id });
    mockUpdateOrganization.mockResolvedValue({});

    const suffix = crypto.randomUUID().replaceAll('-', '');
    const failFunction = `fail_workos_commit_${suffix}`;
    const failTrigger = `trg_workos_commit_${suffix}`;
    try {
      await db.execute(
        sql.raw(
          `CREATE FUNCTION ${failFunction}() RETURNS trigger LANGUAGE plpgsql AS $$ ` +
            `BEGIN RAISE EXCEPTION 'simulated commit failure'; END; $$`
        )
      );
      await db.execute(
        sql.raw(
          `CREATE CONSTRAINT TRIGGER ${failTrigger} AFTER UPDATE ON organizations ` +
            `DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${failFunction}()`
        )
      );
      // The provider write succeeds inside the transaction before its deferred check fails COMMIT.
      await expect(linkWorkos(target.id, workosOrgId)).rejects.toMatchObject({
        cause: { message: 'simulated commit failure' },
      });
      expect(mockUpdateOrganization).toHaveBeenCalledWith({
        organization: workosOrgId,
        externalId: target.id,
      });
      await expect(bindingOf(target.id)).resolves.toBeNull();
      await expect(bindingOf(previous.id)).resolves.toBe(workosOrgId);
    } finally {
      await db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${failTrigger} ON organizations`));
      await db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${failFunction}()`));
    }

    await readOrganizationSsoStatus(target.id);
    await readOrganizationSsoStatus(previous.id);
    expect(mockGetOrganizationByExternalId).toHaveBeenCalledTimes(4);
    expect(
      mockGetOrganizationByExternalId.mock.calls.filter(
        ([organizationId]) => organizationId === previous.id
      )
    ).toHaveLength(2);
  });

  it('changes nothing for an organization that no longer exists', async () => {
    await expect(linkWorkos(crypto.randomUUID(), 'org_workos_orphan')).resolves.toBeNull();
    expect(mockGetOrganization).not.toHaveBeenCalled();
    expect(mockUpdateOrganization).not.toHaveBeenCalled();
  });

  it('locks organizations without computing SSO domains in the lock select', async () => {
    const target = await seedOrganization(`Link lock lookup ${crypto.randomUUID()}`);
    mockGetOrganization.mockResolvedValue({ id: 'org_workos_lock_lookup', externalId: null });
    const queryTexts: string[] = [];
    const originalQuery = Client.prototype.query;
    const querySpy = jest.spyOn(Client.prototype, 'query').mockImplementation(function (
      this: Client,
      ...args: unknown[]
    ) {
      const [first] = args;
      if (typeof first === 'string') queryTexts.push(first);
      else if (
        first !== null &&
        typeof first === 'object' &&
        'text' in first &&
        typeof first.text === 'string'
      )
        queryTexts.push(first.text);
      return Reflect.apply(originalQuery, this, args) as ReturnType<typeof Client.prototype.query>;
    });
    try {
      await linkWorkos(target.id, 'org_workos_lock_lookup');
    } finally {
      querySpy.mockRestore();
    }

    const lockSelects = queryTexts.filter(
      query => query.includes('from "organizations"') && query.toLowerCase().includes('for update')
    );
    expect(lockSelects.length).toBeGreaterThan(0);
    for (const query of lockSelects) expect(query).not.toContain('organization_sso_domains');
  });
});
