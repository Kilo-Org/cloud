import { eq, sql } from 'drizzle-orm';
import { ACCOUNT_ERASURE_LOCK_KEY } from '@kilocode/db/account-erasure-lock';
import { kilocode_users } from '@kilocode/db/schema';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import {
  clearBlockedByUserIdPage,
  OWNED_BY_USER_DELETE_PAGE_SIZE,
} from '@/lib/user/owned-by-user-batch-delete';

const ACCOUNT_ERASURE_GLOBAL_LOCK_KEY = 'account_erasure_global';

type TransactionLockState = {
  sharedGlobal: boolean;
  exclusiveGlobal: boolean;
  fallbackGlobal: boolean;
};

const lockStatesByTransaction = new WeakMap<DrizzleTransaction, TransactionLockState>();
const lockedUsersByTransaction = new WeakMap<DrizzleTransaction, Set<string>>();
const clearedBlockedByUsersByTransaction = new WeakMap<DrizzleTransaction, Set<string>>();

function stateFor(tx: DrizzleTransaction): TransactionLockState {
  let state = lockStatesByTransaction.get(tx);
  if (!state) {
    state = { sharedGlobal: false, exclusiveGlobal: false, fallbackGlobal: false };
    lockStatesByTransaction.set(tx, state);
  }
  return state;
}

async function acquireExclusiveGlobalLock(tx: DrizzleTransaction, state: TransactionLockState) {
  if (state.exclusiveGlobal) return;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${ACCOUNT_ERASURE_LOCK_KEY}))`);
  state.exclusiveGlobal = true;
}

async function acquireSharedGlobalLock(tx: DrizzleTransaction, state: TransactionLockState) {
  if (state.sharedGlobal || state.exclusiveGlobal) return;
  await tx.execute(sql`
    SELECT pg_advisory_xact_lock_shared(hashtext(${ACCOUNT_ERASURE_LOCK_KEY}))
  `);
  state.sharedGlobal = true;
}

async function acquireFallbackGlobalLock(tx: DrizzleTransaction, state: TransactionLockState) {
  if (state.exclusiveGlobal || state.fallbackGlobal) return;
  // The shared 1-arg lock cannot be upgraded to exclusive inside one transaction.
  // Use a two-key lock in the same namespace as the per-user locks, so mutually
  // blocking erasures serialize without conflicting with the shared 1-arg lock.
  await tx.execute(sql`
    SELECT pg_advisory_xact_lock(
      hashtext(${ACCOUNT_ERASURE_LOCK_KEY}),
      hashtext(${ACCOUNT_ERASURE_GLOBAL_LOCK_KEY})
    )
  `);
  state.fallbackGlobal = true;
}

/**
 * Serializes account erasures with each other. Every erasure path takes it
 * before any user-row lock: erasure clears other users' `blocked_by` links, so
 * two erasures that each held their own row first could otherwise deadlock on
 * each other's rows.
 *
 * Every erasure takes the 1-arg erasure key in shared mode so external writers
 * holding the same key exclusively cannot run alongside an erasure. Erasures of
 * distinct users without `blocked_by` references then only contend on their own
 * two-key per-user lock. When any reference to the user remains, the global
 * exclusive fallback lock is taken first to keep mutually blocking erasures
 * deadlock-free. Repeated calls for the same user within one transaction are
 * no-ops.
 */
export async function lockAccountErasure(tx: DrizzleTransaction, userId: string) {
  if (lockedUsersByTransaction.get(tx)?.has(userId)) return;

  const state = stateFor(tx);
  const [blocked] = await tx
    .select({ id: kilocode_users.id })
    .from(kilocode_users)
    .where(eq(kilocode_users.blocked_by_kilo_user_id, userId))
    .limit(1);
  if (blocked) {
    if (state.sharedGlobal) await acquireFallbackGlobalLock(tx, state);
    else await acquireExclusiveGlobalLock(tx, state);
  } else {
    await acquireSharedGlobalLock(tx, state);
  }
  await tx.execute(sql`
    SELECT pg_advisory_xact_lock(hashtext(${ACCOUNT_ERASURE_LOCK_KEY}), hashtext(${userId}))
  `);

  let lockedUsers = lockedUsersByTransaction.get(tx);
  if (!lockedUsers) {
    lockedUsers = new Set();
    lockedUsersByTransaction.set(tx, lockedUsers);
  }
  lockedUsers.add(userId);
}

/**
 * Ensures another erasure cannot concurrently clear or observe cross-user
 * `blocked_by` references while this transaction clears them. Must be called
 * before locking any `kilocode_users` row.
 */
export async function lockAccountErasureGlobalFallback(tx: DrizzleTransaction) {
  const state = stateFor(tx);
  if (state.exclusiveGlobal || state.fallbackGlobal) return;
  if (state.sharedGlobal) {
    await acquireFallbackGlobalLock(tx, state);
    return;
  }
  await acquireExclusiveGlobalLock(tx, state);
}

/**
 * Clears other users' `blocked_by` links to the erased user one bounded page at
 * a time. Must be called before locking any `kilocode_users` row so any global
 * fallback lock is acquired ahead of row locks and `lockGitHubIdentityWrites`.
 * Idempotent per transaction so nested erasure calls cannot re-enter the
 * fallback lock path after a row lock has already been taken.
 */
export async function clearBlockedByReferencesInTransaction(
  tx: DrizzleTransaction,
  userId: string
): Promise<void> {
  let cleared = clearedBlockedByUsersByTransaction.get(tx);
  if (cleared?.has(userId)) return;

  const [blocked] = await tx
    .select({ id: kilocode_users.id })
    .from(kilocode_users)
    .where(eq(kilocode_users.blocked_by_kilo_user_id, userId))
    .limit(1);
  if (blocked) {
    await lockAccountErasureGlobalFallback(tx);
    while ((await clearBlockedByUserIdPage(tx, userId, OWNED_BY_USER_DELETE_PAGE_SIZE)) > 0) {
      // Drain remaining links one bounded page at a time before locking our row.
    }
  }

  if (!cleared) {
    cleared = new Set();
    clearedBlockedByUsersByTransaction.set(tx, cleared);
  }
  cleared.add(userId);
}
