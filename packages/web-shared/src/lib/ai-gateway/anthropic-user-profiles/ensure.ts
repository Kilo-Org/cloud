import 'server-only';
import { and, eq, isNull, ne, or, sql } from 'drizzle-orm';
import { kilocode_users, organizations } from '@kilocode/db/schema';
import { isBlockedAccount, unblockedAccountSql } from '@kilocode/db';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { isClaudeOperatorConfigured } from '@kilocode/web-shared/lib/ai-gateway/claude-billing/operator';
import { createAnthropicUserProfile } from '@kilocode/web-shared/lib/ai-gateway/anthropic-user-profiles/api';
import { readAnthropicUserProfileHashKey } from '@kilocode/web-shared/lib/ai-gateway/anthropic-user-profiles/hash-key';
import type { AnthropicUserProfileSubject } from '@kilocode/web-shared/lib/ai-gateway/anthropic-user-profiles/decision';

// Everything here reads and writes the primary: it runs after the response
// through `after()`, and a lagging replica would hide a profile another request
// just stored and create a duplicate.

/** Creating a profile needs the hash key; without it the subject stays unattributed. */
async function canCreateProfile(): Promise<boolean> {
  return (await readAnthropicUserProfileHashKey()) !== null;
}

// The final writes recheck the account: a soft deletion or block during the
// remote create clears or forbids the slot, and must not be undone by a late write.
async function storeUserProfile(userId: string, userProfileId: string): Promise<string | null> {
  const active = and(eq(kilocode_users.id, userId), unblockedAccountSql());
  const [stored] = await db
    .update(kilocode_users)
    .set({ anthropic_user_profile_id: userProfileId })
    .where(and(active, isNull(kilocode_users.anthropic_user_profile_id)))
    .returning({ id: kilocode_users.anthropic_user_profile_id });
  if (stored) return stored.id;
  // Another request stored its profile first, or the account is gone. The
  // profile created here is left for the cleanup, since nothing references it.
  const [winner] = await db
    .select({ id: kilocode_users.anthropic_user_profile_id })
    .from(kilocode_users)
    .where(active);
  return winner?.id ?? null;
}

async function ensureUserProfile(userId: string, country: string | null): Promise<string | null> {
  const [user] = await db
    .select({
      profileId: kilocode_users.anthropic_user_profile_id,
      email: kilocode_users.google_user_email,
      normalizedEmail: kilocode_users.normalized_email,
      createdAt: kilocode_users.created_at,
      blockedAt: kilocode_users.blocked_at,
      blockedReason: kilocode_users.blocked_reason,
    })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, userId));
  if (!user || isBlockedAccount(user)) return null;
  if (user.profileId) return user.profileId;
  if (!(await canCreateProfile())) return null;
  const created = await createAnthropicUserProfile({
    kind: 'user',
    userId,
    email: user.normalizedEmail ?? user.email,
    createdAt: user.createdAt,
    country,
  });
  return await storeUserProfile(userId, created);
}

/** A live organization without a parent, which owns the profile its sub-organizations share. */
function liveRootOrganization(organizationId: string) {
  return and(
    eq(organizations.id, organizationId),
    isNull(organizations.parent_organization_id),
    isNull(organizations.deleted_at)
  );
}

/** The published profile or an eligible child changed the lock set, so the transaction has to restart. */
class HierarchyLockOrderChanged extends Error {}

const HIERARCHY_LOCK_ATTEMPTS = 5;

/** A deadlock victim or a restarted order both leave nothing written. */
function canRetryHierarchyLock(error: unknown): boolean {
  if (error instanceof HierarchyLockOrderChanged) return true;
  // Drizzle wraps the driver error in a `DrizzleQueryError`, so the SQLSTATE
  // can sit anywhere in the cause chain.
  let current: unknown = error;
  for (let depth = 0; depth < 5; depth++) {
    if (current === null || typeof current !== 'object') return false;
    const candidate = current as { code?: unknown; cause?: unknown };
    if (candidate.code === '40P01' || candidate.code === '40001') return true;
    current = candidate.cause;
  }
  return false;
}

async function ensureRootOrganizationProfile(rootOrganizationId: string): Promise<string | null> {
  const [root] = await db
    .select({
      profileId: organizations.anthropic_user_profile_id,
      name: organizations.name,
      createdAt: organizations.created_at,
    })
    .from(organizations)
    .where(liveRootOrganization(rootOrganizationId));
  if (!root) return null;
  // An existing root profile can still be shared with its children without the key.
  if (!root.profileId && !(await canCreateProfile())) return null;
  const created = root.profileId
    ? null
    : await createAnthropicUserProfile({
        kind: 'organization',
        organizationId: rootOrganizationId,
        name: root.name,
        createdAt: root.createdAt,
      });

  const misalignedChild = (profileId: string) =>
    and(
      eq(organizations.parent_organization_id, rootOrganizationId),
      or(
        isNull(organizations.anthropic_user_profile_id),
        ne(organizations.anthropic_user_profile_id, profileId)
      ),
      isNull(organizations.deleted_at)
    );

  const initialCandidateProfileId = root.profileId ?? created;
  if (initialCandidateProfileId === null) return null;
  let expectedProfileId: string = initialCandidateProfileId;

  for (let attempt = 1; ; attempt++) {
    try {
      return await db.transaction(async tx => {
        const initialProfileId = expectedProfileId;
        // Lock only this hierarchy's rows, in the UUID order directory
        // disconnect, reparenting and the model allow-list writer share. An
        // unrelated tenant never waits on this one, and a child that sorts
        // before its root is still taken first. Read the candidate ids without
        // locking, then lock exactly those ids: a locking predicate that reads
        // mutable columns can keep the lock on a row a concurrent update made
        // ineligible, since READ COMMITTED follows the update chain and
        // rechecks the predicate. The root is named by identity alone, not by
        // its current parent or deletion state, so it is locked even when this
        // snapshot sees it reparented and a detach to live-root commits while
        // the lock waits. Eligibility and profile come only from that locked
        // row, never from a second unlocked read. The ceiling comes from the
        // ids this transaction asks to lock, not the rows the lock returns: a
        // candidate deleted before the lock lands is not returned, but its id
        // still bounds the append order.
        const candidateIds = await tx
          .select({ id: organizations.id })
          .from(organizations)
          .where(or(eq(organizations.id, rootOrganizationId), misalignedChild(initialProfileId)))
          .orderBy(organizations.id);
        const heldIds = new Set(candidateIds.map(row => row.id));
        let highestHeldId = candidateIds[candidateIds.length - 1]?.id ?? rootOrganizationId;
        const acquired = await tx
          .select({
            id: organizations.id,
            profileId: organizations.anthropic_user_profile_id,
            parentId: organizations.parent_organization_id,
            deletedAt: organizations.deleted_at,
          })
          .from(organizations)
          .where(sql`${organizations.id} = ANY(${sql.param([...heldIds])}::uuid[])`)
          .orderBy(organizations.id)
          .for('update');

        const lockedRoot = acquired.find(row => row.id === rootOrganizationId);
        if (!lockedRoot || lockedRoot.parentId !== null || lockedRoot.deletedAt !== null) {
          return null;
        }
        const profileId = lockedRoot.profileId ?? created;
        if (profileId === null) return null;
        if (profileId !== initialProfileId) {
          // Another request stored a different profile on the root while this
          // transaction waited. Restart with the locked profile so the lock
          // set covers every child that now differs from it.
          expectedProfileId = profileId;
          throw new HierarchyLockOrderChanged();
        }

        // A child created while this statement waited for the root is not in
        // its snapshot. `createChildOrganization` commits only after waiting
        // for the root share, so it copies the profile published below; a
        // direct insert can commit first and copy the old or missing one. Read
        // the eligible children again once the root is held and take the new
        // ones in the same ascending order, restarting if one sorts below a
        // row this transaction already holds.
        for (;;) {
          const eligible = await tx
            .select({ id: organizations.id })
            .from(organizations)
            .where(misalignedChild(profileId))
            .orderBy(organizations.id);
          const unseen = eligible.filter(row => !heldIds.has(row.id));
          if (unseen.length === 0) break;
          if (unseen[0].id <= highestHeldId) throw new HierarchyLockOrderChanged();
          const appended = await tx
            .select({ id: organizations.id })
            .from(organizations)
            .where(sql`${organizations.id} = ANY(${sql.param(unseen.map(row => row.id))}::uuid[])`)
            .orderBy(organizations.id)
            .for('update');
          for (const row of appended) heldIds.add(row.id);
          // A row deleted before the lock lands is not returned, but the
          // ceiling must still cover it: an id this transaction was asked to
          // lock is not free for anyone else to take later.
          highestHeldId = unseen[unseen.length - 1].id;
        }

        const targets = [...heldIds];
        if (targets.length > 0) {
          await tx
            .update(organizations)
            .set({ anthropic_user_profile_id: profileId })
            .where(
              and(
                sql`${organizations.id} = ANY(${sql.param(targets)}::uuid[])`,
                or(liveRootOrganization(rootOrganizationId), misalignedChild(profileId)),
                or(
                  isNull(organizations.anthropic_user_profile_id),
                  ne(organizations.anthropic_user_profile_id, profileId)
                )
              )
            );
        }
        return profileId;
      });
    } catch (error) {
      if (attempt < HIERARCHY_LOCK_ATTEMPTS && canRetryHierarchyLock(error)) continue;
      throw error;
    }
  }
}

async function ensureOrganizationProfile(organizationId: string): Promise<string | null> {
  const [organization] = await db
    .select({
      profileId: organizations.anthropic_user_profile_id,
      parentOrganizationId: organizations.parent_organization_id,
      deletedAt: organizations.deleted_at,
    })
    .from(organizations)
    .where(eq(organizations.id, organizationId));
  if (!organization || organization.deletedAt !== null) return null;
  const rootOrganizationId = organization.parentOrganizationId ?? organizationId;
  if (rootOrganizationId === organizationId && organization.profileId) {
    return organization.profileId;
  }

  const rootProfileId = await ensureRootOrganizationProfile(rootOrganizationId);
  if (!rootProfileId || rootOrganizationId === organizationId) return rootProfileId;
  const [current] = await db
    .select({ id: organizations.anthropic_user_profile_id })
    .from(organizations)
    .where(and(eq(organizations.id, organizationId), isNull(organizations.deleted_at)));
  return current?.id ?? null;
}

const inFlight = new Map<string, Promise<string | null>>();

/**
 * Returns the subject's profile, creating and storing one when it has none. A
 * concurrent creation elsewhere can win the store; the stored profile is
 * returned either way and the losing one is left for the cleanup.
 */
export async function ensureAnthropicUserProfile(
  subject: AnthropicUserProfileSubject,
  /** The request's IP country; used only for user profiles. */
  country: string | null = null
): Promise<string | null> {
  if (!isClaudeOperatorConfigured()) return null;
  const id = subject.kind === 'user' ? subject.userId : subject.organizationId.toLowerCase();
  const key = `${subject.kind}:${id}`;
  const pending = inFlight.get(key);
  if (pending) return await pending;
  const promise = (
    subject.kind === 'user' ? ensureUserProfile(id, country) : ensureOrganizationProfile(id)
  ).finally(() => inFlight.delete(key));
  inFlight.set(key, promise);
  return await promise;
}
