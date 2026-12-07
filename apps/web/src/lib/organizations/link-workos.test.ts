import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { and, eq } from 'drizzle-orm';
import type { PoolClient } from 'pg';
import {
  organization_sso_domains,
  uts_web_authority_outbox,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import { cleanupDbForTest, db, pool } from '@kilocode/web-shared/lib/drizzle';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { drainWebAuthority } from '@kilocode/web-shared/lib/uts-bff/web-authority-drain';
import {
  enqueueSsoAuthority,
  withWebAuthorityWriter,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import { linkWorkos } from './link-workos';

const mockGetWorkOsClient = jest.fn<Promise<unknown>, [unknown]>();
jest.mock('@/lib/workos', () => ({
  getWorkOsClient: (options: unknown) => mockGetWorkOsClient(options),
}));

const mockGetOrganization = jest.fn<Promise<{ id: string; externalId: string | null }>, [string]>();
const mockUpdateOrganization = jest.fn<Promise<unknown>, [unknown]>();
const ACTOR = 'system:link-workos';

const initialScrub = process.env.UTS_WEB_AUTHORITY_SCRUB;
const initialOutbox = process.env.UTS_WEB_AUTHORITY_OUTBOX;

beforeAll(async () => {
  // The legacy pair enables the authority outbox; the copy switch also enables it and drags in
  // unrelated config.
  process.env.UTS_WEB_AUTHORITY_SCRUB = 'on';
  process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
});

afterAll(() => {
  if (initialScrub === undefined) delete process.env.UTS_WEB_AUTHORITY_SCRUB;
  else process.env.UTS_WEB_AUTHORITY_SCRUB = initialScrub;
  if (initialOutbox === undefined) delete process.env.UTS_WEB_AUTHORITY_OUTBOX;
  else process.env.UTS_WEB_AUTHORITY_OUTBOX = initialOutbox;
});

async function seedOrganization(name: string, ssoDomain: string | null = null) {
  const owner = await insertTestUser();
  const organization = await createTestOrganization(name, owner.id, 0);
  if (ssoDomain !== null)
    await db
      .insert(organization_sso_domains)
      .values({ organization_id: organization.id, domain: ssoDomain });
  return { id: organization.id, ownerId: owner.id };
}

async function ssoEvents(subject: string) {
  return db
    .select({ body: uts_web_authority_outbox.body })
    .from(uts_web_authority_outbox)
    .where(
      and(
        eq(uts_web_authority_outbox.stream, 'organization'),
        eq(uts_web_authority_outbox.subject, subject),
        eq(uts_web_authority_outbox.kind, 'sso-organization')
      )
    );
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
  // Each case starts from an empty authority queue, so an earlier case's unsettled events cannot
  // change what this one discovers.
  beforeEach(cleanupDbForTest);

  beforeEach(() => {
    mockGetOrganization.mockClear();
    mockUpdateOrganization.mockClear();
    mockGetWorkOsClient.mockReset();
    mockGetWorkOsClient.mockResolvedValue({
      organizations: {
        getOrganization: (id: string) => mockGetOrganization(id),
        updateOrganization: (input: unknown) => mockUpdateOrganization(input),
      },
    });
  });

  it('moves the WorkOS organization and syncs the SSO tie of both organizations', async () => {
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
    expect((await ssoEvents(previous.id)).map(row => row.body)).toEqual([
      {
        actor: 'system:link-workos',
        domains: [],
        released: true,
        workosOrganizationId: 'org_workos',
      },
    ]);
    expect((await ssoEvents(target.id)).map(row => row.body)).toEqual([
      {
        actor: 'system:link-workos',
        domains: ['target.test'],
        released: false,
        workosOrganizationId: 'org_workos',
      },
    ]);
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
    expect(await ssoEvents(target.id)).toEqual([]);
    expect(await ssoEvents(previous.id)).toEqual([]);
  });

  it('refuses while an organization holds a UTS authority hold', async () => {
    const target = await seedOrganization(`Link target ${crypto.randomUUID()}`);
    await db.insert(uts_web_authority_versions).values({
      stream: 'organization',
      subject: target.id,
      source_version: 1,
      hold_required: true,
    });
    mockGetOrganization.mockResolvedValue({ id: 'org_workos', externalId: null });

    await expect(linkWorkos(target.id, 'org_workos')).rejects.toMatchObject({
      name: 'LinkWorkosRefused',
      reason: 'authority_hold',
    });
    expect(mockUpdateOrganization).not.toHaveBeenCalled();
  });

  it('refuses to move a tracked organization while the authority outbox is off', async () => {
    const target = await seedOrganization(`Link target ${crypto.randomUUID()}`);
    await db.insert(uts_web_authority_versions).values({
      stream: 'organization',
      subject: target.id,
      source_version: 1,
    });
    mockGetOrganization.mockResolvedValue({ id: 'org_workos', externalId: null });
    const switches = [
      'UTS_WEB_AUTHORITY_SCRUB',
      'UTS_WEB_AUTHORITY_OUTBOX',
      'UTS_WEB_ACCOUNT_COPY',
      'UTS_BROWSER_SESSIONS',
    ] as const;
    const saved = switches.map(name => process.env[name]);
    for (const name of switches) delete process.env[name];
    try {
      await expect(linkWorkos(target.id, 'org_workos')).rejects.toMatchObject({
        name: 'LinkWorkosRefused',
        reason: 'authority_outbox_disabled',
      });
      expect(mockUpdateOrganization).not.toHaveBeenCalled();
    } finally {
      switches.forEach((name, index) => {
        const value = saved[index];
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      });
    }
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
    expect((await ssoEvents(previous.id)).map(row => row.body)).toEqual([
      {
        actor: 'system:link-workos',
        domains: [],
        released: true,
        workosOrganizationId: 'org_workos',
      },
    ]);
  });

  it('releases a recorded predecessor when WorkOS already points at the target', async () => {
    // A run whose provider write succeeded and whose transaction failed leaves the predecessor's
    // recorded binding behind; a plain rerun must still release it.
    const target = await seedOrganization(`Link resumed ${crypto.randomUUID()}`, 'target.test');
    const previous = await seedOrganization(`Link resumed ${crypto.randomUUID()}`);
    await db.insert(uts_web_authority_versions).values({
      stream: 'organization',
      subject: previous.id,
      source_version: 1,
      workos_organization_id: 'org_workos',
    });
    mockGetOrganization.mockResolvedValue({ id: 'org_workos', externalId: target.id });

    await expect(linkWorkos(target.id, 'org_workos')).resolves.toEqual({
      id: 'org_workos',
      previousExternalId: null,
    });
    // The provider already points here, so the rerun does not write it again.
    expect(mockUpdateOrganization).not.toHaveBeenCalled();
    expect((await ssoEvents(previous.id)).map(row => row.body)).toEqual([
      {
        actor: 'system:link-workos',
        domains: [],
        released: true,
        workosOrganizationId: 'org_workos',
      },
    ]);
    expect((await ssoEvents(target.id)).map(row => row.body)).toEqual([
      {
        actor: 'system:link-workos',
        domains: ['target.test'],
        released: false,
        workosOrganizationId: 'org_workos',
      },
    ]);
  });

  it('refuses when a recorded predecessor still requires SSO', async () => {
    const target = await seedOrganization(`Link target ${crypto.randomUUID()}`);
    const previous = await seedOrganization(
      `Link previous ${crypto.randomUUID()}`,
      'previous.test'
    );
    await db.insert(uts_web_authority_versions).values({
      stream: 'organization',
      subject: previous.id,
      source_version: 1,
      workos_organization_id: 'org_workos_recorded',
    });
    mockGetOrganization.mockResolvedValue({ id: 'org_workos_recorded', externalId: null });

    await expect(linkWorkos(target.id, 'org_workos_recorded')).rejects.toMatchObject({
      name: 'LinkWorkosRefused',
      reason: 'previous_org_requires_sso',
    });
    expect(mockUpdateOrganization).not.toHaveBeenCalled();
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

  it('syncs only the target when the WorkOS organization had no app organization', async () => {
    const target = await seedOrganization(`Link fresh ${crypto.randomUUID()}`);
    mockGetOrganization.mockResolvedValue({ id: 'org_workos_new', externalId: null });

    await expect(linkWorkos(target.id, 'org_workos_new')).resolves.toEqual({
      id: 'org_workos_new',
      previousExternalId: null,
    });

    expect((await ssoEvents(target.id)).map(row => row.body)).toEqual([
      {
        actor: 'system:link-workos',
        domains: [],
        released: false,
        workosOrganizationId: 'org_workos_new',
      },
    ]);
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
    expect((await ssoEvents(target.id)).map(row => row.body)).toEqual([
      {
        actor: 'system:link-workos',
        domains: ['target.test'],
        released: false,
        workosOrganizationId: 'org_workos',
      },
    ]);
  });

  it('links a target that already has a pending SSO sync', async () => {
    // The target can require SSO before WorkOS is linked, so its own queued sync is not a blocker:
    // it retries until this move records the binding.
    const target = await seedOrganization(`Link pending ${crypto.randomUUID()}`, 'target.test');
    await withWebAuthorityWriter(tx =>
      enqueueSsoAuthority(tx, target.id, {
        actor: ACTOR,
        domains: ['target.test'],
        released: false,
      })
    );
    mockGetOrganization.mockResolvedValue({ id: 'org_workos_pending', externalId: null });

    await expect(linkWorkos(target.id, 'org_workos_pending')).resolves.toEqual({
      id: 'org_workos_pending',
      previousExternalId: null,
    });
    expect(mockUpdateOrganization).toHaveBeenCalledWith({
      organization: 'org_workos_pending',
      externalId: target.id,
    });
    expect((await ssoEvents(target.id)).map(row => row.body)).toContainEqual({
      actor: ACTOR,
      domains: ['target.test'],
      released: false,
      workosOrganizationId: 'org_workos_pending',
    });
  });

  it('refuses while a predecessor has an unsettled SSO sync', async () => {
    const target = await seedOrganization(`Link pending ${crypto.randomUUID()}`);
    const previous = await seedOrganization(`Link pending ${crypto.randomUUID()}`);
    await withWebAuthorityWriter(tx =>
      enqueueSsoAuthority(tx, previous.id, {
        actor: ACTOR,
        domains: [],
        released: true,
        workosOrganizationId: 'org_workos_pending',
      })
    );
    mockGetOrganization.mockResolvedValue({ id: 'org_workos_pending', externalId: previous.id });

    await expect(linkWorkos(target.id, 'org_workos_pending')).rejects.toMatchObject({
      name: 'LinkWorkosRefused',
      reason: 'organization_sync_pending',
    });
    expect(mockUpdateOrganization).not.toHaveBeenCalled();
  });

  it('does not treat an already released organization as a predecessor again', async () => {
    const target = await seedOrganization(`Link released ${crypto.randomUUID()}`, 'target.test');
    const released = await seedOrganization(`Link detached ${crypto.randomUUID()}`);
    // The organization was bound to this WorkOS organization before.
    await db.insert(uts_web_authority_versions).values({
      stream: 'organization',
      subject: released.id,
      source_version: 1,
      workos_organization_id: 'org_workos',
    });
    await withWebAuthorityWriter(tx =>
      enqueueSsoAuthority(tx, released.id, {
        actor: ACTOR,
        domains: [],
        released: true,
        workosOrganizationId: 'org_workos',
      })
    );
    await expect(
      drainWebAuthority({ lookupSso: async () => null, send: async () => ({ state: 'done' }) })
    ).resolves.toMatchObject({ done: 1 });
    const [version] = await db
      .select({ workos: uts_web_authority_versions.workos_organization_id })
      .from(uts_web_authority_versions)
      .where(
        and(
          eq(uts_web_authority_versions.stream, 'organization'),
          eq(uts_web_authority_versions.subject, released.id)
        )
      );
    // A release clears the recorded binding, so the organization is no longer a live predecessor.
    expect(version.workos).toBeNull();

    // A later sync for a different WorkOS organization does not make it a predecessor of this one.
    await withWebAuthorityWriter(tx =>
      enqueueSsoAuthority(tx, released.id, {
        actor: ACTOR,
        domains: ['released.test'],
        released: false,
        workosOrganizationId: 'org_other',
      })
    );
    mockGetOrganization.mockResolvedValue({ id: 'org_workos', externalId: null });
    await expect(linkWorkos(target.id, 'org_workos')).resolves.toEqual({
      id: 'org_workos',
      previousExternalId: null,
    });
    // The released organization keeps only its own later sync; the move adds no release for it.
    expect((await ssoEvents(released.id)).map(row => row.body)).toEqual([
      {
        actor: 'system:link-workos',
        domains: ['released.test'],
        released: false,
        workosOrganizationId: 'org_other',
      },
    ]);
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

  it('changes nothing for an organization that no longer exists', async () => {
    await expect(linkWorkos(crypto.randomUUID(), 'org_workos_orphan')).resolves.toBeNull();
    expect(mockGetOrganization).not.toHaveBeenCalled();
    expect(mockUpdateOrganization).not.toHaveBeenCalled();
  });
});
