import { afterEach, describe, expect, it } from '@jest/globals';
import { eq, inArray, sql } from 'drizzle-orm';
import {
  organizations,
  uts_web_authority_outbox,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser as seedUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  enqueueSsoAuthority,
  enqueueUserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import { drainWebAuthority } from '@kilocode/web-shared/lib/uts-bff/web-authority-drain';
import { markOrganizationAsDeleted } from '@kilocode/web-shared/lib/organizations/organizations';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { blockUser } from './block';

const lookupSso = async () => null;
const flag = process.env.UTS_WEB_AUTHORITY_OUTBOX;
const actor = 'system:proof';
const fixtureIds: string[] = [];

async function insertTestUser() {
  const user = await seedUser();
  fixtureIds.push(user.id);
  return user;
}

afterEach(async () => {
  if (flag === undefined) delete process.env.UTS_WEB_AUTHORITY_OUTBOX;
  else process.env.UTS_WEB_AUTHORITY_OUTBOX = flag;
  const ids = fixtureIds.splice(0);
  if (ids.length === 0) return;
  await db.delete(uts_web_authority_outbox).where(inArray(uts_web_authority_outbox.subject, ids));
  await db
    .delete(uts_web_authority_versions)
    .where(inArray(uts_web_authority_versions.subject, ids));
});

describe('Web lifecycle authority outbox', () => {
  it('leaves the legacy mutation in place without creating an event by default', async () => {
    delete process.env.UTS_WEB_AUTHORITY_OUTBOX;
    const user = await insertTestUser();
    await expect(blockUser({ kiloUserId: user.id, reason: 'proof' })).resolves.toBe(true);
    await expect(db.select().from(uts_web_authority_outbox)).resolves.toEqual([]);
    await expect(drainWebAuthority({ lookupSso })).resolves.toEqual({ enabled: false });
  });

  it('rolls back the block and stable outbox operation together', async () => {
    process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
    const user = await insertTestUser();
    await expect(
      db.transaction(async tx => {
        expect(await blockUser({ kiloUserId: user.id, reason: 'proof', dbOrTx: tx })).toBe(true);
        expect(await tx.select().from(uts_web_authority_outbox)).toHaveLength(1);
        throw new Error('force rollback');
      })
    ).rejects.toThrow('force rollback');
    await expect(db.select().from(uts_web_authority_outbox)).resolves.toEqual([]);
    await expect(blockUser({ kiloUserId: user.id, reason: 'proof' })).resolves.toBe(true);
    await expect(blockUser({ kiloUserId: user.id, reason: 'proof' })).resolves.toBe(false);
    const events = await db.select().from(uts_web_authority_outbox);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: 'revoke', body: { reason: 'access_block' } });
  });

  it('keeps a retry at the front of the subject and reuses the exact receipt across claims', async () => {
    process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
    const user = await insertTestUser();
    await db.transaction(tx =>
      enqueueUserAuthority(
        tx,
        user.id,
        { kind: 'revoke', body: { actor, reason: 'access_block' } },
        { kind: 'unblock', body: { actor, reason: 'access_unblock' } }
      )
    );
    const deliveries: { id: string; version: number; kind: string }[] = [];
    const first = await drainWebAuthority({
      lookupSso,
      send: async row => {
        deliveries.push({ id: row.operation_id, version: row.source_version, kind: row.kind });
        return { state: 'retry', retryAfter: 77 };
      },
    });
    expect(first).toMatchObject({ retry: 1, claimed: 1 });
    await expect(
      drainWebAuthority({ lookupSso, send: async () => ({ state: 'done' }) })
    ).resolves.toMatchObject({ claimed: 0 });
    const operation = deliveries[0];
    if (!operation) throw new Error('missing claim');
    await db
      .update(uts_web_authority_outbox)
      .set({ due_at: sql`now()` })
      .where(eq(uts_web_authority_outbox.operation_id, operation.id));
    async function deliver(row: { operation_id: string; source_version: number; kind: string }) {
      deliveries.push({ id: row.operation_id, version: row.source_version, kind: row.kind });
      return { state: 'done' as const };
    }
    await expect(drainWebAuthority({ lookupSso, send: deliver })).resolves.toMatchObject({
      claimed: 1,
      done: 1,
    });
    await expect(drainWebAuthority({ lookupSso, send: deliver })).resolves.toMatchObject({
      claimed: 1,
      done: 1,
    });
    expect(deliveries[1]).toEqual(operation);
    expect(deliveries[2]).toMatchObject({ version: operation.version + 1, kind: 'unblock' });
  });

  it('supersedes pending personal payloads on deletion and cannot queue against the tombstone', async () => {
    process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
    const user = await insertTestUser();
    await db.transaction(tx =>
      enqueueUserAuthority(tx, user.id, {
        kind: 'email',
        body: { actor, primary_email: 'fixture@example.invalid' },
      })
    );
    const before = await db
      .select()
      .from(uts_web_authority_versions)
      .where(eq(uts_web_authority_versions.subject, user.id));
    await db.transaction(tx =>
      enqueueUserAuthority(tx, user.id, {
        kind: 'revoke',
        body: { actor, reason: 'account_deleted' },
      })
    );
    await db.transaction(tx =>
      enqueueUserAuthority(tx, user.id, {
        kind: 'unblock',
        body: { actor, reason: 'access_unblock' },
      })
    );
    await db.transaction(tx =>
      enqueueUserAuthority(tx, user.id, {
        kind: 'revoke',
        body: { actor, reason: 'account_deleted' },
      })
    );
    const events = await db.select().from(uts_web_authority_outbox);
    expect(events).toEqual([
      expect.objectContaining({ kind: 'revoke', body: { actor, reason: 'account_deleted' } }),
    ]);
    expect(events[0]?.source_version).toBeGreaterThan(before[0]?.source_version ?? 0);
    await expect(
      drainWebAuthority({ lookupSso, send: async () => ({ state: 'done' }) })
    ).resolves.toMatchObject({ done: 1 });
    await db.transaction(tx =>
      enqueueUserAuthority(tx, user.id, {
        kind: 'unblock',
        body: { actor, reason: 'access_unblock' },
      })
    );
    await expect(db.select().from(uts_web_authority_outbox)).resolves.toEqual([]);
  });

  it('closes parent policy and both membership scopes when the parent is deleted', async () => {
    process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
    const user = await insertTestUser();
    const parent = await createTestOrganization('Synthetic parent', user.id, 0);
    const child = await createTestOrganization('Synthetic child', user.id, 0);
    fixtureIds.push(parent.id, child.id);
    const domain = 'parent.example.invalid';
    await db.transaction(async tx => {
      await tx
        .update(organizations)
        .set({ sso_domain: domain })
        .where(eq(organizations.id, parent.id));
      await tx
        .update(organizations)
        .set({ parent_organization_id: parent.id })
        .where(eq(organizations.id, child.id));
      await enqueueSsoAuthority(tx, parent.id, { actor, domain, released: false });
    });
    await markOrganizationAsDeleted(parent.id);
    await db.transaction(tx =>
      enqueueSsoAuthority(tx, parent.id, { actor, domain, released: false })
    );
    const rows = await db
      .select()
      .from(uts_web_authority_outbox)
      .orderBy(uts_web_authority_outbox.source_version);
    expect(rows.filter(row => row.stream === 'organization')).toEqual([
      expect.objectContaining({
        subject: parent.id,
        body: expect.objectContaining({ domain, released: true, organizationDeleted: true }),
      }),
    ]);
    expect(rows.filter(row => row.kind === 'membership').map(row => row.body)).toMatchObject([
      { app_organization_id: parent.id, role: null },
      { app_organization_id: child.id, role: null },
    ]);
  });
});
