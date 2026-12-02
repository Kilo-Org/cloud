import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { and, eq, inArray, sql } from 'drizzle-orm';
import {
  kilocode_users,
  organization_memberships,
  organizations,
  uts_web_authority_outbox,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser as seedUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  captureDeletedUserAuthority,
  primaryEmailAuthorityEvent,
  enqueueInheritedMembershipBackfill,
  enqueueInheritedMembershipReconciliation,
  enqueueSsoAuthority,
  enqueueUserAuthority,
  membershipAuthorityEvent,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import {
  createWebAuthoritySender,
  drainWebAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-drain';
import {
  createOrganization,
  markOrganizationAsDeleted,
} from '@kilocode/web-shared/lib/organizations/organizations';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { blockUser } from './block';

const lookupSso = async () => null;
const flag = process.env.UTS_WEB_AUTHORITY_OUTBOX;
const scrub = process.env.UTS_WEB_AUTHORITY_SCRUB;
const actor = 'system:proof';
const fixtureIds: string[] = [];

async function insertTestUser() {
  const user = await seedUser();
  fixtureIds.push(user.id);
  return user;
}

beforeEach(() => {
  process.env.UTS_WEB_AUTHORITY_SCRUB = 'on';
});

afterEach(async () => {
  if (flag === undefined) delete process.env.UTS_WEB_AUTHORITY_OUTBOX;
  else process.env.UTS_WEB_AUTHORITY_OUTBOX = flag;
  if (scrub === undefined) delete process.env.UTS_WEB_AUTHORITY_SCRUB;
  else process.env.UTS_WEB_AUTHORITY_SCRUB = scrub;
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

  it('does not capture or dispatch personal payloads before sticky scrub is enabled', async () => {
    process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
    delete process.env.UTS_WEB_AUTHORITY_SCRUB;
    const user = await insertTestUser();
    await db.transaction(async tx => {
      await tx
        .update(kilocode_users)
        .set({ google_user_email: 'changed@example.invalid' })
        .where(eq(kilocode_users.id, user.id));
      await enqueueUserAuthority(
        tx,
        user.id,
        primaryEmailAuthorityEvent('changed@example.invalid', actor)
      );
    });
    await expect(
      db
        .select()
        .from(uts_web_authority_outbox)
        .where(eq(uts_web_authority_outbox.subject, user.id))
    ).resolves.toEqual([]);
    await expect(
      db
        .select()
        .from(uts_web_authority_versions)
        .where(eq(uts_web_authority_versions.subject, user.id))
    ).resolves.toEqual([]);
    await expect(drainWebAuthority({ lookupSso })).resolves.toEqual({ enabled: false });
  });

  it('does not accept an ordinary email success as proof of an unconfirmed move', async () => {
    const operation_id = randomUUID();
    const fetch = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(Response.json({ outcome: 'applied', operation_id }));
    try {
      const event = primaryEmailAuthorityEvent('fixture@example.invalid', actor);
      const send = createWebAuthoritySender({
        issuer: 'http://127.0.0.1:8800',
        mint: async () => 'synthetic',
      });
      await expect(
        send({ ...event, operation_id, subject: randomUUID(), source_version: 1, attempts: 1 })
      ).resolves.toEqual({ state: 'retry' });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fetch).toHaveBeenCalledWith(
        new URL('http://127.0.0.1:8800/internal/authority/email-unconfirmed'),
        expect.any(Object)
      );
    } finally {
      fetch.mockRestore();
    }
  });

  it.each(['mismatched', 'generic', 'connection'] as const)(
    'does not mark a %s SSO 409 receipt safe to supersede',
    async shape => {
      const operation_id = randomUUID();
      const response =
        shape === 'generic'
          ? {}
          : {
              outcome: 'retry_later',
              error: shape === 'connection' ? 'connection_conflict' : 'domain_conflict',
              operation_id: shape === 'mismatched' ? randomUUID() : operation_id,
            };
      const fetch = jest
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(Response.json(response, { status: 409 }));
      try {
        const send = createWebAuthoritySender({
          issuer: 'http://127.0.0.1:8800',
          mint: async () => 'synthetic',
        });
        const result = await send({
          kind: 'sso-organization',
          operation_id,
          subject: randomUUID(),
          source_version: 1,
          attempts: 1,
          body: {
            actor,
            workos_organization_id: 'org_fixture',
            workos_connection_ids: ['conn_fixture'],
            verified_domains: ['fixture.example.invalid'],
            enforcement: 'required',
          },
        });
        expect(result.state).toBe('retry');
        expect(result).not.toHaveProperty('confirmedSsoDomainConflict');
        expect(fetch).toHaveBeenCalledTimes(1);
      } finally {
        fetch.mockRestore();
      }
    }
  );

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

  it.each(['retry', 'invalid_event'] as const)(
    'sends a block before an older mailbox %s',
    async disposition => {
      process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
      const user = await insertTestUser();
      await db.transaction(tx =>
        enqueueUserAuthority(
          tx,
          user.id,
          primaryEmailAuthorityEvent('fixture@example.invalid', actor)
        )
      );
      await drainWebAuthority({
        lookupSso,
        send: async () =>
          disposition === 'retry'
            ? { state: 'retry', retryAfter: 120 }
            : { state: 'dead', reason: disposition },
      });
      await blockUser({ kiloUserId: user.id, reason: 'fixture' });
      const sent: string[] = [];
      await expect(
        drainWebAuthority({
          lookupSso,
          send: async row => {
            sent.push(row.kind);
            return { state: 'done' };
          },
        })
      ).resolves.toMatchObject({ claimed: 1, done: 1 });
      expect(sent).toEqual(['revoke']);
    }
  );

  it('scrubs personal payloads while capture is paused and sends the terminal row on resume', async () => {
    process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
    const user = await insertTestUser();
    await db.transaction(tx =>
      enqueueUserAuthority(
        tx,
        user.id,
        primaryEmailAuthorityEvent('fixture@example.invalid', actor)
      )
    );
    delete process.env.UTS_WEB_AUTHORITY_OUTBOX;
    await db.transaction(tx => captureDeletedUserAuthority(tx, user.id, actor));
    await expect(
      drainWebAuthority({
        lookupSso,
        send: async () => {
          throw new Error('must not send while paused');
        },
      })
    ).resolves.toEqual({ enabled: false });
    await expect(
      db
        .select()
        .from(uts_web_authority_outbox)
        .where(eq(uts_web_authority_outbox.subject, user.id))
    ).resolves.toEqual([
      expect.objectContaining({ kind: 'revoke', body: { actor, reason: 'account_deleted' } }),
    ]);
    process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
    await expect(
      drainWebAuthority({ lookupSso, send: async () => ({ state: 'done' }) })
    ).resolves.toMatchObject({ done: 1 });
  });

  it('rolls back the account write when sticky scrub cannot reach an existing authority table', async () => {
    delete process.env.UTS_WEB_AUTHORITY_OUTBOX;
    process.env.UTS_WEB_AUTHORITY_SCRUB = 'on';
    const user = await insertTestUser();
    await expect(
      db.transaction(async tx => {
        await tx.execute(
          sql`ALTER TABLE web_uts_authority.uts_web_authority_outbox RENAME TO unavailable_outbox_fixture`
        );
        await tx
          .update(kilocode_users)
          .set({ google_user_name: 'not committed' })
          .where(eq(kilocode_users.id, user.id));
        await captureDeletedUserAuthority(tx, user.id, actor);
      })
    ).rejects.toThrow();
    await expect(
      db.query.kilocode_users.findFirst({ where: eq(kilocode_users.id, user.id) })
    ).resolves.toMatchObject({ google_user_name: user.google_user_name });
    const { rows } = await db.execute(
      sql`SELECT to_regclass('web_uts_authority.uts_web_authority_outbox') IS NOT NULL AS restored`
    );
    expect(rows[0]?.restored).toBe(true);
  });

  it('supersedes pending personal payloads on deletion and cannot queue against the tombstone', async () => {
    process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
    const user = await insertTestUser();
    await db.transaction(tx =>
      enqueueUserAuthority(
        tx,
        user.id,
        primaryEmailAuthorityEvent('fixture@example.invalid', actor)
      )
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

  it.each([null, 'verified-c.example.invalid'])(
    'delivers %s after a superseded unverified SSO intent',
    async correction => {
      process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
      const user = await insertTestUser();
      const org = await createTestOrganization('Synthetic org', user.id, 0);
      fixtureIds.push(org.id);
      const initial = 'verified-a.example.invalid';
      const updateSso = (domain: string | null) =>
        db.transaction(async tx => {
          await tx
            .update(organizations)
            .set({ sso_domain: domain })
            .where(eq(organizations.id, org.id));
          await enqueueSsoAuthority(tx, org.id, { actor, domain, released: false });
        });
      const applied: unknown[] = [];
      const dispatch = () =>
        drainWebAuthority({
          lookupSso: async () => ({
            id: 'org_fixture',
            connectionIds: ['conn_fixture'],
            verifiedDomains: correction ? [initial, correction] : [initial],
          }),
          send: async row => {
            applied.push(row.body);
            return { state: 'done' };
          },
        });
      await updateSso(initial);
      await expect(dispatch()).resolves.toMatchObject({ done: 1 });
      await updateSso('unverified-b.example.invalid');
      await expect(dispatch()).resolves.toMatchObject({ retry: 1 });
      await updateSso(correction);
      await expect(dispatch()).resolves.toMatchObject({ done: 1, retry: 0 });
      expect(applied).toEqual([
        expect.objectContaining({ enforcement: 'required', verified_domains: [initial] }),
        expect.objectContaining({
          enforcement: correction ? 'required' : 'optional',
          verified_domains: correction ? [correction] : [],
        }),
      ]);
    }
  );

  it('never freezes a superseded SSO intent during organization deletion', async () => {
    process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
    const user = await insertTestUser();
    const org = await createTestOrganization('Synthetic org', user.id, 0);
    fixtureIds.push(org.id);
    const domain = 'scope.example.invalid';
    await db.transaction(tx => enqueueSsoAuthority(tx, org.id, { actor, domain, released: false }));
    const observedLookup = Promise.withResolvers<void>();
    const returnLookup = Promise.withResolvers<void>();
    const sent: string[] = [];
    const dispatch = drainWebAuthority({
      async lookupSso() {
        observedLookup.resolve();
        await returnLookup.promise;
        return { id: 'org_fixture', connectionIds: ['conn_fixture'], verifiedDomains: [domain] };
      },
      async send(row) {
        sent.push(row.kind);
        return { state: 'done' };
      },
    });
    await observedLookup.promise;
    await db.transaction(async tx => {
      const version = await tx.execute(
        sql`SELECT pg_backend_pid() AS pid FROM web_uts_authority.uts_web_authority_versions WHERE subject = ${org.id} FOR UPDATE`
      );
      const pid = version.rows[0]?.pid;
      if (typeof pid !== 'number') throw new Error('missing version lock owner');
      returnLookup.resolve();
      for (let attempt = 0; attempt < 40; attempt++) {
        await tx.execute(sql`SELECT pg_stat_clear_snapshot()`);
        const { rows } = await tx.execute(
          sql`SELECT 1 FROM pg_stat_activity WHERE ${pid} = ANY(pg_blocking_pids(pid)) LIMIT 1`
        );
        if (rows.length > 0) {
          await tx.execute(sql`SET LOCAL lock_timeout = '250ms'`);
          await markOrganizationAsDeleted(org.id, tx);
          return;
        }
        await sleep(15);
      }
      throw new Error('dispatcher did not reach the organization-version lock');
    });
    await expect(dispatch).resolves.toMatchObject({ expired: 1 });
    expect(sent).toEqual([]);
    await expect(
      db.select().from(uts_web_authority_outbox).where(eq(uts_web_authority_outbox.subject, org.id))
    ).resolves.toEqual([
      expect.objectContaining({
        body: expect.objectContaining({ released: true, organizationDeleted: true }),
      }),
    ]);
  });
});

describe('effective inherited membership', () => {
  beforeEach(() => {
    process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
  });

  async function membershipsOf(subject: string) {
    const rows = await db
      .select()
      .from(uts_web_authority_outbox)
      .where(eq(uts_web_authority_outbox.subject, subject))
      .orderBy(uts_web_authority_outbox.source_version);
    return rows
      .filter(row => row.kind === 'membership')
      .map(row => ({
        organizationId:
          typeof row.body.app_organization_id === 'string' ? row.body.app_organization_id : null,
        role: typeof row.body.role === 'string' ? row.body.role : null,
      }));
  }

  async function clearOutbox(subject: string) {
    await db.delete(uts_web_authority_outbox).where(eq(uts_web_authority_outbox.subject, subject));
  }

  async function childOrganization(name: string, parentId: string) {
    const child = await createOrganization(name);
    await db
      .update(organizations)
      .set({ parent_organization_id: parentId })
      .where(eq(organizations.id, child.id));
    return child;
  }

  it('materializes the inherited owner role for the parent and each live child', async () => {
    const owner = await insertTestUser();
    const parent = await createTestOrganization('Inheritance parent', owner.id, 0);
    const child = await childOrganization('Inheritance child', parent.id);

    await db.transaction(async tx => {
      await enqueueUserAuthority(
        tx,
        owner.id,
        membershipAuthorityEvent(owner.id, parent.id, 'owner', actor)
      );
    });

    expect(await membershipsOf(owner.id)).toEqual(
      expect.arrayContaining([
        { organizationId: parent.id, role: 'owner' },
        { organizationId: child.id, role: 'owner' },
      ])
    );
  });

  it('removes the child row when the parent membership is removed', async () => {
    const owner = await insertTestUser();
    const parent = await createTestOrganization('Inheritance removal', owner.id, 0);
    const child = await childOrganization('Inheritance removal child', parent.id);
    await db
      .delete(organization_memberships)
      .where(eq(organization_memberships.organization_id, parent.id));
    await clearOutbox(owner.id);

    await db.transaction(async tx => {
      await enqueueUserAuthority(
        tx,
        owner.id,
        membershipAuthorityEvent(owner.id, parent.id, null, actor)
      );
    });

    expect(await membershipsOf(owner.id)).toEqual(
      expect.arrayContaining([{ organizationId: child.id, role: null }])
    );
  });

  it('lowers a demoted parent role unless a direct child role remains', async () => {
    const owner = await insertTestUser();
    const parent = await createTestOrganization('Inheritance demotion', owner.id, 0);
    const child = await childOrganization('Inheritance demotion child', parent.id);
    await db
      .update(organization_memberships)
      .set({ role: 'member' })
      .where(eq(organization_memberships.organization_id, parent.id));
    await clearOutbox(owner.id);

    await db.transaction(async tx => {
      await enqueueUserAuthority(
        tx,
        owner.id,
        membershipAuthorityEvent(owner.id, parent.id, 'member', actor)
      );
    });
    expect(await membershipsOf(owner.id)).toEqual(
      expect.arrayContaining([{ organizationId: child.id, role: null }])
    );

    await db.insert(organization_memberships).values({
      organization_id: child.id,
      kilo_user_id: owner.id,
      role: 'admin',
    });
    await clearOutbox(owner.id);
    await db.transaction(async tx => {
      await enqueueUserAuthority(
        tx,
        owner.id,
        membershipAuthorityEvent(owner.id, parent.id, 'member', actor)
      );
    });
    expect(await membershipsOf(owner.id)).toEqual(
      expect.arrayContaining([{ organizationId: child.id, role: 'admin' }])
    );
  });

  it('keeps the highest of a direct child role and the inherited parent role', async () => {
    const owner = await insertTestUser();
    const parent = await createTestOrganization('Inheritance precedence', owner.id, 0);
    const child = await childOrganization('Inheritance precedence child', parent.id);
    await db.insert(organization_memberships).values({
      organization_id: child.id,
      kilo_user_id: owner.id,
      role: 'member',
    });
    await clearOutbox(owner.id);

    await db.transaction(async tx => {
      await enqueueUserAuthority(
        tx,
        owner.id,
        membershipAuthorityEvent(owner.id, parent.id, 'owner', actor)
      );
    });
    expect(await membershipsOf(owner.id)).toEqual(
      expect.arrayContaining([{ organizationId: child.id, role: 'owner' }])
    );
  });

  it('reconciles both sides when a child moves to another parent', async () => {
    const previousOwner = await insertTestUser();
    const nextOwner = await insertTestUser();
    const previousParent = await createTestOrganization('Reparent old', previousOwner.id, 0);
    const nextParent = await createTestOrganization('Reparent new', nextOwner.id, 0);
    const child = await childOrganization('Reparent child', previousParent.id);
    await clearOutbox(previousOwner.id);
    await clearOutbox(nextOwner.id);

    await db.transaction(async tx => {
      await tx
        .update(organizations)
        .set({ parent_organization_id: nextParent.id })
        .where(eq(organizations.id, child.id));
      await enqueueInheritedMembershipReconciliation(tx, child.id, previousParent.id);
    });

    expect(await membershipsOf(previousOwner.id)).toEqual(
      expect.arrayContaining([{ organizationId: child.id, role: null }])
    );
    expect(await membershipsOf(nextOwner.id)).toEqual(
      expect.arrayContaining([{ organizationId: child.id, role: 'owner' }])
    );
  });

  it('does not fan out a plain member addition that confers no inheritance', async () => {
    const member = await insertTestUser();
    const parent = await createTestOrganization('Fanout parent', member.id, 0);
    const child = await childOrganization('Fanout child', parent.id);
    await db
      .update(organization_memberships)
      .set({ role: 'member' })
      .where(eq(organization_memberships.organization_id, parent.id));
    await clearOutbox(member.id);

    await db.transaction(async tx => {
      await enqueueUserAuthority(
        tx,
        member.id,
        membershipAuthorityEvent(member.id, parent.id, 'member', 'system:membership-added')
      );
    });

    expect(await membershipsOf(member.id)).toEqual([
      { organizationId: parent.id, role: 'member' },
    ]);
    expect(await membershipsOf(member.id)).not.toEqual(
      expect.arrayContaining([{ organizationId: child.id, role: 'member' }])
    );
  });

  it('emits removals for the full effective roster when a parent is deleted', async () => {
    process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
    const inherited = await insertTestUser();
    const direct = await insertTestUser();
    const parent = await createTestOrganization('Delete parent', inherited.id, 0);
    const child = await childOrganization('Delete child', parent.id);
    await db.insert(organization_memberships).values({
      organization_id: child.id,
      kilo_user_id: direct.id,
      role: 'member',
    });
    await clearOutbox(inherited.id);
    await clearOutbox(direct.id);

    await markOrganizationAsDeleted(parent.id);

    expect(await membershipsOf(inherited.id)).toEqual(
      expect.arrayContaining([
        { organizationId: parent.id, role: null },
        { organizationId: child.id, role: null },
      ])
    );
    expect(await membershipsOf(direct.id)).toEqual(
      expect.arrayContaining([{ organizationId: child.id, role: null }])
    );
  });

  it('refuses to reconcile a child whose parent is already deleted', async () => {
    const owner = await insertTestUser();
    const parent = await createTestOrganization('Stranded parent', owner.id, 0);
    const child = await childOrganization('Stranded child', parent.id);
    await db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, parent.id));
    await clearOutbox(owner.id);

    await db.transaction(tx => enqueueInheritedMembershipReconciliation(tx, child.id));

    expect(await membershipsOf(owner.id)).toEqual([]);
  });

  it('serializes a projection read with a concurrent demotion', async () => {
    process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
    const owner = await insertTestUser();
    const parent = await createTestOrganization('Lock parent', owner.id, 0);
    const child = await childOrganization('Lock child', parent.id);
    await clearOutbox(owner.id);

    const aEnqueued = Promise.withResolvers<void>();
    const releaseA = Promise.withResolvers<void>();
    const bStarted = Promise.withResolvers<void>();
    let bFinished = false;

    const txA = db.transaction(async tx => {
      await tx
        .update(organization_memberships)
        .set({ role: 'member' })
        .where(eq(organization_memberships.organization_id, parent.id));
      await enqueueUserAuthority(
        tx,
        owner.id,
        membershipAuthorityEvent(owner.id, parent.id, 'member', 'system:membership-role')
      );
      aEnqueued.resolve();
      await releaseA.promise;
    });
    await aEnqueued.promise;
    const txB = db.transaction(async tx => {
      bStarted.resolve();
      await enqueueUserAuthority(
        tx,
        owner.id,
        membershipAuthorityEvent(owner.id, child.id, null, 'system:inheritance')
      );
      bFinished = true;
    });
    await bStarted.promise;
    await sleep(50);
    expect(bFinished).toBe(false);
    releaseA.resolve();
    await Promise.all([txA, txB]);

    expect(await membershipsOf(owner.id)).toEqual(
      expect.arrayContaining([{ organizationId: child.id, role: null }])
    );
    expect(await membershipsOf(owner.id)).not.toEqual(
      expect.arrayContaining([{ organizationId: child.id, role: 'owner' }])
    );
  });

  it('backfills existing inherited members from the whole hierarchy', async () => {
    const owner = await insertTestUser();
    const parent = await createTestOrganization('Backfill parent', owner.id, 0);
    const child = await childOrganization('Backfill child', parent.id);
    await clearOutbox(owner.id);

    const children = await db.transaction(tx => enqueueInheritedMembershipBackfill(tx));

    expect(children).toBeGreaterThan(0);
    expect(await membershipsOf(owner.id)).toEqual(
      expect.arrayContaining([{ organizationId: child.id, role: 'owner' }])
    );
  });
});
