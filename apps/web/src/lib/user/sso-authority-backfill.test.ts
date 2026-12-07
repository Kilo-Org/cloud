import { afterEach, beforeEach, expect, it, jest } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { and, eq, inArray, or, sql } from 'drizzle-orm';
import {
  organization_sso_domains,
  organizations,
  uts_web_authority_outbox as outbox,
  uts_web_authority_versions as versions,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  backfillSsoAuthority,
  SSO_AUTHORITY_BACKFILL_ACTOR,
} from '@kilocode/web-shared/lib/uts-bff/sso-authority-backfill';
import {
  enqueueSsoAuthority,
  withWebAuthorityWriter,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';

type WorkosAuthority = { id: string; connectionIds: string[]; verifiedDomains: string[] };

const organizationIds: string[] = [];
const workos = new Map<string, WorkosAuthority | Error>();
const lookupSso = async (id: string) => {
  const found = workos.get(id);
  if (found instanceof Error) throw found;
  return found ?? null;
};

beforeEach(async () => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    UTS_WEB_ACCOUNT_COPY: 'on',
    UTS_WEB_AUTHORITY_SCRUB: undefined,
    UTS_WEB_AUTHORITY_OUTBOX: undefined,
    UTS_SSO_AUTHORITY_BACKFILL: 'on',
  });
  // Other suites in this worker's database can leave unsynced SSO organizations behind; they
  // would take this suite's per-run lookup slots.
  await db.delete(organization_sso_domains).where(sql`TRUE`);
});

afterEach(async () => {
  jest.restoreAllMocks();
  workos.clear();
  const ids = organizationIds.splice(0);
  if (ids.length > 0)
    await db
      .delete(organization_sso_domains)
      .where(inArray(organization_sso_domains.organization_id, ids));
  const queued = await db
    .delete(outbox)
    .where(
      or(
        ...(ids.length > 0 ? [inArray(outbox.subject, ids)] : []),
        sql`${outbox.body}->>'actor' = ${SSO_AUTHORITY_BACKFILL_ACTOR}`
      )
    )
    .returning({ subject: outbox.subject });
  const subjects = [...new Set([...ids, ...queued.map(row => row.subject)])];
  if (subjects.length > 0)
    await db
      .delete(versions)
      .where(and(eq(versions.stream, 'organization'), inArray(versions.subject, subjects)));
});

async function organization(
  shape: { domain?: string; deleted?: boolean; parent?: string } = {}
): Promise<string> {
  const owner = await insertTestUser();
  const { id } = await createTestOrganization('Synthetic SSO organization', owner.id, 0);
  organizationIds.push(id);
  await db
    .update(organizations)
    .set({
      parent_organization_id: shape.parent ?? null,
      ...(shape.deleted ? { deleted_at: sql`now()` } : {}),
    })
    .where(eq(organizations.id, id));
  if (shape.domain) {
    await db
      .insert(organization_sso_domains)
      .values({ organization_id: id, domain: shape.domain.trim().toLowerCase() });
  }
  return id;
}

const domain = () => `${randomUUID()}.example.invalid`;

function verify(id: string, ...verifiedDomains: string[]) {
  workos.set(id, { id: `org_${id}`, connectionIds: [`conn_${id}`], verifiedDomains });
}

async function verifiedOrganization(ssoDomain = domain()) {
  const id = await organization({ domain: ssoDomain });
  verify(id, ssoDomain.toLowerCase());
  return id;
}

async function queuedFor(ids: string[]) {
  return db
    .select({
      subject: outbox.subject,
      stream: outbox.stream,
      kind: outbox.kind,
      body: outbox.body,
    })
    .from(outbox)
    .where(inArray(outbox.subject, ids))
    .orderBy(outbox.subject);
}

async function syncedVersions(ids: string[]) {
  return db
    .select({ subject: versions.subject, sourceVersion: versions.source_version })
    .from(versions)
    .where(and(eq(versions.stream, 'organization'), inArray(versions.subject, ids)));
}

it('enqueues the SSO intent for each live root organization whose WorkOS domain is verified', async () => {
  const first = domain();
  const mixedCase = `Upper-${randomUUID()}.Example.Invalid`;
  const required = [await verifiedOrganization(first), await verifiedOrganization(mixedCase)];
  const parent = await organization();
  const deleted = await organization({ domain: domain(), deleted: true });
  const child = await organization({ domain: domain(), parent });
  for (const id of [parent, deleted, child]) verify(id, 'ignored.example.invalid');

  await expect(backfillSsoAuthority({ lookupSso })).resolves.toEqual({
    pending: 0,
    enqueued: 2,
    skipped: 0,
  });

  const domains = new Map([
    [required[0], first],
    [required[1], mixedCase.toLowerCase()],
  ]);
  expect(await queuedFor([...required, parent, deleted, child])).toEqual(
    [...required].sort().map(subject => ({
      subject,
      stream: 'organization',
      kind: 'sso-organization',
      body: {
        actor: SSO_AUTHORITY_BACKFILL_ACTOR,
        domains: [domains.get(subject)],
        released: false,
      },
    }))
  );
  expect(await syncedVersions([parent, deleted, child])).toEqual([]);
});

it('skips an unverified domain, a missing WorkOS organization and a failed lookup', async () => {
  const unverified = await organization({ domain: domain() });
  verify(unverified, 'other.example.invalid');
  const missing = await organization({ domain: domain() });
  const failing = await organization({ domain: domain() });
  workos.set(failing, new Error('WorkOS unavailable'));

  await expect(backfillSsoAuthority({ lookupSso })).resolves.toEqual({
    pending: 0,
    enqueued: 0,
    skipped: 3,
  });

  expect(await queuedFor([unverified, missing, failing])).toEqual([]);
  expect(await syncedVersions([unverified, missing, failing])).toEqual([]);
});

it('enqueues nothing more when it runs again', async () => {
  const id = await verifiedOrganization();

  await backfillSsoAuthority({ lookupSso });
  const version = await syncedVersions([id]);
  await expect(backfillSsoAuthority({ lookupSso })).resolves.toEqual({
    pending: 1,
    enqueued: 0,
    skipped: 0,
  });

  expect(await queuedFor([id])).toHaveLength(1);
  expect(await syncedVersions([id])).toEqual(version);
});

it('keeps at most one drain batch of backfill rows outstanding', async () => {
  const ids: string[] = [];
  for (let index = 0; index < 17; index++) ids.push(await verifiedOrganization());

  await expect(backfillSsoAuthority({ lookupSso })).resolves.toEqual({
    pending: 0,
    enqueued: 16,
    skipped: 0,
  });
  await expect(backfillSsoAuthority({ lookupSso })).resolves.toEqual({
    pending: 16,
    enqueued: 0,
    skipped: 0,
  });
  // The drain deletes a row once UTS applies it.
  await db.delete(outbox).where(inArray(outbox.subject, ids));
  await expect(backfillSsoAuthority({ lookupSso })).resolves.toEqual({
    pending: 0,
    enqueued: 1,
    skipped: 0,
  });

  expect(await syncedVersions(ids)).toHaveLength(17);
});

it('leaves an organization whose SSO change already reached the outbox', async () => {
  const ssoDomain = domain();
  const id = await verifiedOrganization(ssoDomain);
  await withWebAuthorityWriter(tx =>
    enqueueSsoAuthority(tx, id, { actor: 'system:fixture', domain: ssoDomain, released: false })
  );

  await expect(backfillSsoAuthority({ lookupSso })).resolves.toEqual({
    pending: 0,
    enqueued: 0,
    skipped: 0,
  });

  expect((await queuedFor([id])).map(row => row.body)).toEqual([
    { actor: 'system:fixture', domain: ssoDomain, released: false },
  ]);
});

it('does nothing unless the backfill is switched on', async () => {
  process.env.UTS_SSO_AUTHORITY_BACKFILL = 'off';
  const id = await verifiedOrganization();

  await expect(backfillSsoAuthority({ lookupSso })).resolves.toBeNull();

  expect(await queuedFor([id])).toEqual([]);
});
