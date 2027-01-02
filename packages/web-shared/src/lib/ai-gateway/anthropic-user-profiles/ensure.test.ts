jest.mock('./api', () => ({
  createAnthropicUserProfile: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/claude-billing/operator', () => ({
  isClaudeOperatorConfigured: jest.fn(() => true),
}));
jest.mock('./hash-key', () => ({
  readAnthropicUserProfileHashKey: jest.fn(),
}));

import { beforeEach, describe, expect, it } from '@jest/globals';
import { randomUUID } from 'crypto';
import { eq, inArray, sql } from 'drizzle-orm';
import { kilocode_users, organizations } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { createOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { lockOrganizationHierarchyMutations } from '@kilocode/web-shared/lib/organizations/sso-domain-authority-lock';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createAnthropicUserProfile } from './api';
import { ensureAnthropicUserProfile } from './ensure';
import { readAnthropicUserProfileHashKey } from './hash-key';

async function organizationProfile(organizationId: string) {
  const [row] = await db
    .select({ id: organizations.anthropic_user_profile_id })
    .from(organizations)
    .where(eq(organizations.id, organizationId));
  return row?.id;
}

async function blockedBackend(blocker: number): Promise<number> {
  for (let attempt = 0; attempt < 2000; attempt++) {
    const { rows } = await db.execute<{ pid: number }>(sql`
      SELECT pid FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'
        AND ${blocker} = ANY(pg_blocking_pids(pid))
    `);
    const pid = rows[0]?.pid;
    if (pid !== undefined) return pid;
  }
  throw new Error(`No PostgreSQL backend queued behind ${blocker}`);
}

describe('ensureAnthropicUserProfile', () => {
  beforeEach(() => {
    let next = 0;
    jest
      .mocked(createAnthropicUserProfile)
      .mockReset()
      .mockImplementation(async () => `uprof_${++next}_${randomUUID()}`);
    jest.mocked(readAnthropicUserProfileHashKey).mockReset().mockResolvedValue(Buffer.alloc(32));
  });

  it('creates nothing without the hash key', async () => {
    jest.mocked(readAnthropicUserProfileHashKey).mockResolvedValue(null);
    const user = await insertTestUser();
    await expect(ensureAnthropicUserProfile({ kind: 'user', userId: user.id })).resolves.toBeNull();
    expect(createAnthropicUserProfile).not.toHaveBeenCalled();
  });

  it('creates and stores a passthrough profile for a user once', async () => {
    const user = await insertTestUser();
    const first = await ensureAnthropicUserProfile({ kind: 'user', userId: user.id }, 'DE');
    const second = await ensureAnthropicUserProfile({ kind: 'user', userId: user.id });
    expect(first).toMatch(/^uprof_/);
    expect(second).toBe(first);
    expect(createAnthropicUserProfile).toHaveBeenCalledTimes(1);
    expect(createAnthropicUserProfile).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'user', userId: user.id, country: 'DE' })
    );
  });

  it('keeps the profile another request stored first', async () => {
    const user = await insertTestUser();
    jest.mocked(createAnthropicUserProfile).mockImplementationOnce(async () => {
      // Another instance stores its profile while this one is creating.
      await db
        .update(kilocode_users)
        .set({ anthropic_user_profile_id: 'uprof_winner' })
        .where(eq(kilocode_users.id, user.id));
      return 'uprof_loser';
    });
    expect(await ensureAnthropicUserProfile({ kind: 'user', userId: user.id })).toBe(
      'uprof_winner'
    );
  });

  it('shares one in-flight creation between concurrent calls', async () => {
    const user = await insertTestUser();
    const results = await Promise.all([
      ensureAnthropicUserProfile({ kind: 'user', userId: user.id }),
      ensureAnthropicUserProfile({ kind: 'user', userId: user.id }),
    ]);
    expect(results[0]).toBe(results[1]);
    expect(createAnthropicUserProfile).toHaveBeenCalledTimes(1);
  });

  it('does not reattach a profile when the user is soft-deleted during the create', async () => {
    const user = await insertTestUser();
    jest.mocked(createAnthropicUserProfile).mockImplementationOnce(async () => {
      await db
        .update(kilocode_users)
        .set({
          blocked_reason: 'soft-deleted at 2026-11-19T00:00:00.000Z',
          anthropic_user_profile_id: null,
        })
        .where(eq(kilocode_users.id, user.id));
      return 'uprof_late';
    });
    expect(await ensureAnthropicUserProfile({ kind: 'user', userId: user.id })).toBeNull();
    const [row] = await db
      .select({ id: kilocode_users.anthropic_user_profile_id })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, user.id));
    expect(row?.id).toBeNull();
  });

  it('does not give an organization attached to a parent during the create its own profile', async () => {
    const organization = await createOrganization(`Root ${randomUUID()}`);
    const parent = await createOrganization(`New parent ${randomUUID()}`);
    jest.mocked(createAnthropicUserProfile).mockImplementationOnce(async () => {
      await db
        .update(organizations)
        .set({ parent_organization_id: parent.id })
        .where(eq(organizations.id, organization.id));
      return 'uprof_standalone';
    });
    expect(
      await ensureAnthropicUserProfile({
        kind: 'organization',
        organizationId: organization.id,
        rootOrganizationId: organization.id,
      })
    ).toBeNull();
    expect(await organizationProfile(organization.id)).toBeNull();
  });

  it('does not reattach a profile when the organization is deleted during the create', async () => {
    const organization = await createOrganization(`Deleted ${randomUUID()}`);
    jest.mocked(createAnthropicUserProfile).mockImplementationOnce(async () => {
      await db
        .update(organizations)
        .set({ deleted_at: new Date().toISOString() })
        .where(eq(organizations.id, organization.id));
      return 'uprof_late';
    });
    expect(
      await ensureAnthropicUserProfile({
        kind: 'organization',
        organizationId: organization.id,
        rootOrganizationId: organization.id,
      })
    ).toBeNull();
    expect(await organizationProfile(organization.id)).toBeNull();
  });

  it('creates nothing for a blocked user', async () => {
    const user = await insertTestUser({
      blocked_reason: 'abuse',
      blocked_at: new Date().toISOString(),
    });
    expect(await ensureAnthropicUserProfile({ kind: 'user', userId: user.id })).toBeNull();
    expect(createAnthropicUserProfile).not.toHaveBeenCalled();
  });

  it('creates nothing for a user blocked without a reason', async () => {
    const user = await insertTestUser({
      blocked_reason: null,
      blocked_at: new Date().toISOString(),
    });
    expect(await ensureAnthropicUserProfile({ kind: 'user', userId: user.id })).toBeNull();
    expect(createAnthropicUserProfile).not.toHaveBeenCalled();
  });

  it("gives a sub-organization its parent's profile and shares it with siblings", async () => {
    const parent = await createOrganization(`Parent ${randomUUID()}`);
    const child = await createOrganization(`Child ${randomUUID()}`);
    const sibling = await createOrganization(`Sibling ${randomUUID()}`);
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(eq(organizations.id, child.id));
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(eq(organizations.id, sibling.id));

    const profile = await ensureAnthropicUserProfile({
      kind: 'organization',
      organizationId: child.id,
      rootOrganizationId: parent.id,
    });
    expect(profile).toMatch(/^uprof_/);
    expect(createAnthropicUserProfile).toHaveBeenCalledTimes(1);
    expect(createAnthropicUserProfile).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'organization', organizationId: parent.id })
    );
    expect(await organizationProfile(parent.id)).toBe(profile);
    expect(await organizationProfile(child.id)).toBe(profile);
    expect(await organizationProfile(sibling.id)).toBe(profile);
  });

  it('repairs a child whose stored profile differs from the root profile', async () => {
    const parent = await createOrganization(`Parent ${randomUUID()}`);
    const child = await createOrganization(`Child ${randomUUID()}`);
    const profile = `uprof_root_${randomUUID()}`;
    await db
      .update(organizations)
      .set({ anthropic_user_profile_id: profile })
      .where(eq(organizations.id, parent.id));
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id, anthropic_user_profile_id: 'uprof_stale' })
      .where(eq(organizations.id, child.id));

    await expect(
      ensureAnthropicUserProfile({
        kind: 'organization',
        organizationId: child.id,
        rootOrganizationId: parent.id,
      })
    ).resolves.toBe(profile);
    expect(createAnthropicUserProfile).not.toHaveBeenCalled();
    expect(await organizationProfile(parent.id)).toBe(profile);
    expect(await organizationProfile(child.id)).toBe(profile);
  });

  it("shares a parent's existing profile without the hash key", async () => {
    jest.mocked(readAnthropicUserProfileHashKey).mockResolvedValue(null);
    const parent = await createOrganization(`Parent ${randomUUID()}`);
    const child = await createOrganization(`Child ${randomUUID()}`);
    const profile = `uprof_existing_${randomUUID()}`;
    await db
      .update(organizations)
      .set({ anthropic_user_profile_id: profile })
      .where(eq(organizations.id, parent.id));
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(eq(organizations.id, child.id));

    await expect(
      ensureAnthropicUserProfile({
        kind: 'organization',
        organizationId: child.id,
        rootOrganizationId: parent.id,
      })
    ).resolves.toBe(profile);
    expect(createAnthropicUserProfile).not.toHaveBeenCalled();
    expect(await organizationProfile(child.id)).toBe(profile);
  });

  it('creates no organization profile without the hash key', async () => {
    jest.mocked(readAnthropicUserProfileHashKey).mockResolvedValue(null);
    const organization = await createOrganization(`Root ${randomUUID()}`);
    await expect(
      ensureAnthropicUserProfile({
        kind: 'organization',
        organizationId: organization.id,
        rootOrganizationId: organization.id,
      })
    ).resolves.toBeNull();
    expect(createAnthropicUserProfile).not.toHaveBeenCalled();
  });

  it('publishes the profile for an uppercase root id to its canonical hierarchy', async () => {
    const root = await createOrganization(`Root ${randomUUID()}`);
    const child = await createOrganization(`Child ${randomUUID()}`);
    await db
      .update(organizations)
      .set({ parent_organization_id: root.id })
      .where(eq(organizations.id, child.id));
    const profile = await ensureAnthropicUserProfile({
      kind: 'organization',
      organizationId: root.id.toUpperCase(),
      rootOrganizationId: root.id,
    });
    expect(profile).toMatch(/^uprof_/);
    expect(await organizationProfile(root.id)).toBe(profile);
    expect(await organizationProfile(child.id)).toBe(profile);
  });

  it('binds one parameter for the organization rows while publishing a wide hierarchy', async () => {
    const root = await createOrganization(`Wide root ${randomUUID()}`);
    const children = 64;
    await db.execute(sql`
      INSERT INTO ${organizations} (name, parent_organization_id)
      SELECT 'Synthetic child', ${root.id}::uuid FROM generate_series(1, ${children}::int)
    `);
    let publication: Promise<string | null> | undefined;
    try {
      await db.transaction(async tx => {
        await tx
          .select({ id: organizations.id })
          .from(organizations)
          .where(eq(organizations.id, root.id))
          .for('update');
        const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
        publication = ensureAnthropicUserProfile({
          kind: 'organization',
          organizationId: root.id,
          rootOrganizationId: root.id,
        });
        void publication.catch(() => undefined);
        const pid = await blockedBackend(rows[0].pid);
        const { rows: active } = await tx.execute<{ binds: number }>(sql`
          SELECT regexp_count(query, '\\$[0-9]+')::int AS binds FROM pg_stat_activity WHERE pid = ${pid}
        `);
        expect(active[0]?.binds).toBe(1);
      });
      const profile = await publication;
      expect(profile).toMatch(/^uprof_/);
      const { rows } = await db.execute<{ published: number }>(sql`
        SELECT count(*)::int AS published FROM ${organizations}
        WHERE ${organizations.parent_organization_id} = ${root.id}
          AND ${organizations.anthropic_user_profile_id} = ${profile}
      `);
      expect(rows[0]?.published).toBe(children);
    } finally {
      await publication?.catch(() => undefined);
      await db.delete(organizations).where(eq(organizations.parent_organization_id, root.id));
      await db.delete(organizations).where(eq(organizations.id, root.id));
    }
  });

  it('creates nothing for a deleted organization', async () => {
    const organization = await createOrganization(`Gone ${randomUUID()}`);
    await db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, organization.id));
    expect(
      await ensureAnthropicUserProfile({
        kind: 'organization',
        organizationId: organization.id,
        rootOrganizationId: organization.id,
      })
    ).toBeNull();
    expect(createAnthropicUserProfile).not.toHaveBeenCalled();
  });

  it('publishes an unrelated tenant while another root waits on its row lock', async () => {
    const waitingRoot = await createOrganization(`Waiting ${randomUUID()}`);
    const otherRoot = await createOrganization(`Other ${randomUUID()}`);
    const { promise: locked, resolve: signalLocked } = Promise.withResolvers<void>();
    const { promise: release, resolve: allowRelease } = Promise.withResolvers<void>();
    let holderPid = 0;
    const holder = db.transaction(async tx => {
      await tx.execute(sql`SELECT 1 FROM organizations WHERE id = ${waitingRoot.id} FOR UPDATE`);
      const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
      holderPid = rows[0].pid;
      signalLocked();
      await release;
    });
    await locked;

    const waiting = ensureAnthropicUserProfile({
      kind: 'organization',
      organizationId: waitingRoot.id,
      rootOrganizationId: waitingRoot.id,
    });
    try {
      await blockedBackend(holderPid);
      // The other tenant's publication needs no row or advisory lock the
      // waiting one holds, so it commits while that one is still queued.
      await expect(
        ensureAnthropicUserProfile({
          kind: 'organization',
          organizationId: otherRoot.id,
          rootOrganizationId: otherRoot.id,
        })
      ).resolves.toMatch(/^uprof_/);
    } finally {
      allowRelease();
      await holder;
    }

    const published = await waiting;
    expect(published).toMatch(/^uprof_/);
    expect(await organizationProfile(waitingRoot.id)).toBe(published);
  }, 15_000);

  it('shares the profile with a child committed after the publisher took its snapshot', async () => {
    // The publisher locks ids ascending and this child sorts first, so it is
    // already queued on that child before the root is taken. The new child
    // lands while the publisher waits, after its statement snapshot, and sorts
    // below the root: taking it then proves the publisher restarts its
    // ascending lock order rather than locking late.
    const rootId = `80000000-0000-4000-8000-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
    const existingChildId = `40000000-0000-4000-8000-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
    const newChildId = `60000000-0000-4000-8000-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
    await db.insert(organizations).values({ id: rootId, name: `Root ${randomUUID()}` });
    await db.insert(organizations).values({
      id: existingChildId,
      name: `Existing child ${randomUUID()}`,
      parent_organization_id: rootId,
    });

    const { promise: locked, resolve: signalLocked } = Promise.withResolvers<void>();
    const { promise: release, resolve: allowRelease } = Promise.withResolvers<void>();
    let holderPid = 0;
    const holder = db.transaction(async tx => {
      await tx.execute(sql`SELECT 1 FROM organizations WHERE id = ${existingChildId} FOR UPDATE`);
      const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
      holderPid = rows[0].pid;
      signalLocked();
      await release;
    });
    await locked;

    const publishing = ensureAnthropicUserProfile({
      kind: 'organization',
      organizationId: rootId,
      rootOrganizationId: rootId,
    });
    try {
      await blockedBackend(holderPid);
      // A direct group insert, not going through the parent share lock, lands
      // after the publisher's locking statement took its snapshot. The root is
      // still unlocked because the publisher is queued behind the lower child.
      await db.insert(organizations).values({
        id: newChildId,
        name: `New child ${randomUUID()}`,
        parent_organization_id: rootId,
      });
    } finally {
      allowRelease();
      await holder;
    }

    const profile = await publishing;
    expect(profile).toMatch(/^uprof_/);
    expect(createAnthropicUserProfile).toHaveBeenCalledTimes(1);
    expect(await organizationProfile(rootId)).toBe(profile);
    expect(await organizationProfile(existingChildId)).toBe(profile);
    expect(await organizationProfile(newChildId)).toBe(profile);
  }, 15_000);

  it('copies the published profile when a child is reparented while publication waits', async () => {
    const root = await createOrganization(`Reparent root ${randomUUID()}`);
    const child = await createOrganization(`Reparent child ${randomUUID()}`);
    const { promise: locked, resolve: signalLocked } = Promise.withResolvers<void>();
    const { promise: release, resolve: allowRelease } = Promise.withResolvers<void>();
    let holderPid = 0;
    const holder = db.transaction(async tx => {
      await tx.execute(sql`SELECT 1 FROM organizations WHERE id = ${root.id} FOR UPDATE`);
      const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
      holderPid = rows[0].pid;
      signalLocked();
      await release;
    });
    await locked;

    const publishing = ensureAnthropicUserProfile({
      kind: 'organization',
      organizationId: root.id,
      rootOrganizationId: root.id,
    });
    let reparent: Promise<void> | undefined;
    try {
      await blockedBackend(holderPid);
      // The same critical section `setParent` runs: the hierarchy advisory
      // lock, the parent under a share lock, then the child's new profile.
      reparent = db.transaction(async tx => {
        await lockOrganizationHierarchyMutations(tx, [root.id, child.id]);
        const [parent] = await tx
          .select({ profileId: organizations.anthropic_user_profile_id })
          .from(organizations)
          .where(eq(organizations.id, root.id))
          .for('share');
        await tx
          .update(organizations)
          .set({
            parent_organization_id: root.id,
            anthropic_user_profile_id: parent?.profileId ?? null,
          })
          .where(eq(organizations.id, child.id));
      });
    } finally {
      allowRelease();
      await holder;
    }

    const profile = await publishing;
    await reparent;
    expect(profile).toMatch(/^uprof_/);
    expect(await organizationProfile(child.id)).toBe(profile);
  }, 15_000);

  it('restarts and releases an ineligible high child while waiting for a late middle child', async () => {
    // The publisher takes its candidate ids before locking, so the high child
    // is a candidate and the still-profiled middle child is not. The blocker
    // updates the lower and high children while holding the lower row, so the
    // publisher queues there; the middle child becomes eligible only after the
    // publisher's snapshot. The high child no longer qualifies, but the restart
    // is driven by the middle id sorting below the tracked ceiling. The high
    // row must already be released when the publisher waits on the middle
    // holder.
    const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
    const rootId = `10000000-0000-4000-8000-${suffix}`;
    const blockerChildId = `30000000-0000-4000-8000-${suffix}`;
    const middleChildId = `60000000-0000-4000-8000-${suffix}`;
    const highChildId = `90000000-0000-4000-8000-${suffix}`;
    const alignedProfile = `uprof_aligned_${suffix}`;
    await db.insert(organizations).values({
      id: rootId,
      name: `Root ${randomUUID()}`,
      anthropic_user_profile_id: alignedProfile,
    });
    await db.insert(organizations).values([
      {
        id: blockerChildId,
        name: `Blocker child ${randomUUID()}`,
        parent_organization_id: rootId,
      },
      { id: highChildId, name: `High child ${randomUUID()}`, parent_organization_id: rootId },
      {
        id: middleChildId,
        name: `Middle child ${randomUUID()}`,
        parent_organization_id: rootId,
        anthropic_user_profile_id: alignedProfile,
      },
    ]);

    const { promise: blockerLocked, resolve: signalBlockerLocked } = Promise.withResolvers<void>();
    const { promise: releaseBlocker, resolve: allowBlockerRelease } = Promise.withResolvers<void>();
    let blockerPid = 0;
    const blocker = db.transaction(async tx => {
      // One update aligns both children with the root in versions the
      // publisher's statement snapshot cannot see, and holds the lower row it
      // reaches first.
      await tx
        .update(organizations)
        .set({ anthropic_user_profile_id: alignedProfile })
        .where(inArray(organizations.id, [blockerChildId, highChildId]));
      const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
      blockerPid = rows[0].pid;
      signalBlockerLocked();
      await releaseBlocker;
    });
    await blockerLocked;

    const { promise: middleLocked, resolve: signalMiddleLocked } = Promise.withResolvers<void>();
    const { promise: releaseMiddle, resolve: allowMiddleRelease } = Promise.withResolvers<void>();
    let middlePid = 0;
    let middleHolder: Promise<void> | undefined;
    // A root that already has a profile skips publication from a root subject,
    // so trigger hierarchy publication through a misaligned child.
    const publishing = ensureAnthropicUserProfile({
      kind: 'organization',
      organizationId: blockerChildId,
      rootOrganizationId: rootId,
    });
    let published: string | null = null;
    try {
      await blockedBackend(blockerPid);
      // The middle child becomes misaligned after the publisher's statement
      // snapshot, outside its locking statement.
      await db
        .update(organizations)
        .set({ anthropic_user_profile_id: 'uprof_old' })
        .where(eq(organizations.id, middleChildId));
      middleHolder = db.transaction(async tx => {
        await tx.execute(sql`SELECT 1 FROM organizations WHERE id = ${middleChildId} FOR UPDATE`);
        const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
        middlePid = rows[0].pid;
        signalMiddleLocked();
        await releaseMiddle;
      });
      await middleLocked;

      allowBlockerRelease();
      await blocker;
      await blockedBackend(middlePid);

      // The publisher is queued on the middle child. A restarted lock order has
      // already released the rejected high child, so another session takes it
      // immediately; a publisher that waited while still holding the high id
      // would leave it locked.
      const { rows: high } = await db.execute<{ one: number }>(
        sql`SELECT 1 AS one FROM organizations WHERE id = ${highChildId} FOR UPDATE NOWAIT`
      );
      expect(high).toHaveLength(1);

      allowMiddleRelease();
      published = await publishing;
    } finally {
      allowBlockerRelease();
      allowMiddleRelease();
      await blocker;
      if (middleHolder) await middleHolder;
      await publishing.catch(() => null);
    }

    expect(published).toBe(alignedProfile);
    expect(createAnthropicUserProfile).not.toHaveBeenCalled();
    expect(await organizationProfile(rootId)).toBe(alignedProfile);
    expect(await organizationProfile(middleChildId)).toBe(alignedProfile);
    expect(await organizationProfile(blockerChildId)).toBe(alignedProfile);
    expect(await organizationProfile(highChildId)).toBe(alignedProfile);
  }, 15_000);

  it('stores the root profile when a detach from a parent commits while its lock waits', async () => {
    // The publisher reads the live root and then pauses inside the remote
    // create, the only point before its locking statement. Attaching the
    // childless root makes the committed snapshot ineligible; the detach holds
    // the root row with the live-root state uncommitted. A publisher that names
    // the root by identity queues on that lock and sees the detach once it
    // commits. A publisher that reads eligibility outside the lock settles on
    // the attached state instead and stores nothing.
    const root = await createOrganization(`Detached root ${randomUUID()}`);
    const parent = await createOrganization(`Detach parent ${randomUUID()}`);
    const { promise: created, resolve: signalCreated } = Promise.withResolvers<void>();
    const { promise: releaseCreated, resolve: allowCreated } = Promise.withResolvers<void>();
    jest.mocked(createAnthropicUserProfile).mockImplementationOnce(async () => {
      signalCreated();
      await releaseCreated;
      return 'uprof_detached';
    });

    const publishing = ensureAnthropicUserProfile({
      kind: 'organization',
      organizationId: root.id,
      rootOrganizationId: root.id,
    });
    await created;

    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(eq(organizations.id, root.id));

    const { promise: detachLocked, resolve: signalDetachLocked } = Promise.withResolvers<void>();
    const { promise: releaseDetach, resolve: allowDetach } = Promise.withResolvers<void>();
    let detachPid = 0;
    const detach = db.transaction(async tx => {
      await tx
        .update(organizations)
        .set({ parent_organization_id: null })
        .where(eq(organizations.id, root.id));
      const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
      detachPid = rows[0].pid;
      signalDetachLocked();
      await releaseDetach;
    });

    let published: string | null = null;
    try {
      await detachLocked;
      allowCreated();
      await blockedBackend(detachPid);
    } finally {
      allowCreated();
      allowDetach();
      await detach;
      await publishing.catch(() => null);
    }

    published = await publishing;
    expect(published).toBe('uprof_detached');
    expect(await organizationProfile(root.id)).toBe('uprof_detached');
  }, 15_000);
});
