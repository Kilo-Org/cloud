import { afterEach, beforeEach, expect, it, jest } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { and, eq, inArray, or, sql } from 'drizzle-orm';
import {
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

const organizationIds: string[] = [];

beforeEach(() => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    UTS_WEB_ACCOUNT_COPY: 'on',
    UTS_WEB_AUTHORITY_SCRUB: undefined,
    UTS_WEB_AUTHORITY_OUTBOX: undefined,
    UTS_SSO_AUTHORITY_BACKFILL: 'on',
  });
});

afterEach(async () => {
  jest.restoreAllMocks();
  const ids = organizationIds.splice(0);
  if (ids.length > 0)
    await db.update(organizations).set({ sso_domain: null }).where(inArray(organizations.id, ids));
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
      sso_domain: shape.domain ?? null,
      parent_organization_id: shape.parent ?? null,
      ...(shape.deleted ? { deleted_at: sql`now()` } : {}),
    })
    .where(eq(organizations.id, id));
  return id;
}

const domain = () => `${randomUUID()}.example.invalid`;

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

it('enqueues the SSO intent once for each live root organization with a required domain', async () => {
  const first = domain();
  const second = domain();
  const required = [await organization({ domain: first }), await organization({ domain: second })];
  const parent = await organization();
  const skipped = [
    await organization({ domain: domain(), deleted: true }),
    await organization({ domain: domain(), parent }),
    parent,
  ];

  const result = await backfillSsoAuthority();

  expect(result?.enqueued).toBeGreaterThanOrEqual(2);
  const domains = new Map([
    [required[0], first],
    [required[1], second],
  ]);
  expect(await queuedFor([...required, ...skipped])).toEqual(
    [...required].sort().map(subject => ({
      subject,
      stream: 'organization',
      kind: 'sso-organization',
      body: { actor: SSO_AUTHORITY_BACKFILL_ACTOR, domain: domains.get(subject), released: false },
    }))
  );
  expect(
    await db
      .select({ subject: versions.subject })
      .from(versions)
      .where(and(eq(versions.stream, 'organization'), inArray(versions.subject, skipped)))
  ).toEqual([]);
});

it('enqueues nothing more when it runs again', async () => {
  const id = await organization({ domain: domain() });

  await backfillSsoAuthority();
  const [version] = await db
    .select({ sourceVersion: versions.source_version })
    .from(versions)
    .where(and(eq(versions.stream, 'organization'), eq(versions.subject, id)));
  await expect(backfillSsoAuthority()).resolves.toEqual({ enqueued: 0 });

  expect(await queuedFor([id])).toHaveLength(1);
  expect(
    await db
      .select({ sourceVersion: versions.source_version })
      .from(versions)
      .where(and(eq(versions.stream, 'organization'), eq(versions.subject, id)))
  ).toEqual([version]);
});

it('skips an organization whose SSO change already reached the outbox', async () => {
  const ssoDomain = domain();
  const id = await organization({ domain: ssoDomain });
  await withWebAuthorityWriter(tx =>
    enqueueSsoAuthority(tx, id, { actor: 'system:fixture', domain: ssoDomain, released: false })
  );

  await backfillSsoAuthority();

  expect((await queuedFor([id])).map(row => row.body)).toEqual([
    { actor: 'system:fixture', domain: ssoDomain, released: false },
  ]);
});

it('does nothing unless the backfill is switched on', async () => {
  process.env.UTS_SSO_AUTHORITY_BACKFILL = 'off';
  const id = await organization({ domain: domain() });

  await expect(backfillSsoAuthority()).resolves.toBeNull();

  expect(await queuedFor([id])).toEqual([]);
});
