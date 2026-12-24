// The one auth epoch for the whole app. A bump invalidates every deferred
// write that captured an earlier epoch: the auth-context credential fence,
// the account-metadata persistence helper, and later cache/draft publication
// all skip work scheduled before a sign-out or sign-in.

export type SubscribedAccount = { userId: string; epoch: number };

export type AccountTransitionCoverage = { readCache: boolean; translations: boolean };

export type AccountBoundaryCleanup = {
  epoch: number;
  /** The outgoing account whose read-cache scope was cleared, or null for any account. */
  fromUserId: string | null;
  /** The incoming account the boundary published, or null for any account. */
  toUserId: string | null;
  readCacheCleared: boolean;
  translationsCleared: boolean;
};

let refreshSessionVersion = 0;
// The epoch whose auth-boundary cleanup ran for a specific leaving account.
// `bumpAuthEpoch` drops the marker so a later boundary must clear again.
let clearedAccountBoundary: AccountBoundaryCleanup | null = null;
// The last authenticated account the cache mount subscribed a persister for.
// Kept here so the auth boundary can fall back to it when `user.getMe` is gone.
let lastSubscribedAccount: SubscribedAccount | null = null;

export function currentAuthEpoch(): number {
  return refreshSessionVersion;
}

export function bumpAuthEpoch(): void {
  refreshSessionVersion += 1;
  clearedAccountBoundary = null;
}

export function isCurrentAuthEpoch(epoch: number): boolean {
  return epoch === refreshSessionVersion;
}

export function markAccountBoundaryCleared(
  epoch: number,
  cleanup?: {
    fromUserId?: string | null;
    toUserId?: string | null;
    readCacheCleared?: boolean;
    translationsCleared?: boolean;
  }
): void {
  clearedAccountBoundary = {
    epoch,
    // A marker recorded without an explicit transition follows the account
    // the mount had subscribed before this boundary.
    fromUserId:
      cleanup?.fromUserId === undefined
        ? (lastSubscribedAccount?.userId ?? null)
        : cleanup.fromUserId,
    toUserId: cleanup?.toUserId ?? null,
    readCacheCleared: cleanup?.readCacheCleared ?? true,
    translationsCleared: cleanup?.translationsCleared ?? true,
  };
}

export function isAccountBoundaryCleared(epoch: number): boolean {
  return clearedAccountBoundary?.epoch === epoch;
}

/** The boundary marker for this epoch and destination, when one was recorded. */
export function accountBoundaryFor(
  epoch: number,
  nextUserId: string
): AccountBoundaryCleanup | null {
  const boundary = clearedAccountBoundary;
  if (boundary === null || boundary.epoch !== epoch) {
    return null;
  }
  if (boundary.toUserId !== null && boundary.toUserId !== nextUserId) {
    return null;
  }
  return boundary;
}

const NO_TRANSITION_COVERAGE: AccountTransitionCoverage = {
  readCache: false,
  translations: false,
};

/**
 * What an auth-boundary cleanup actually covered for one specific account
 * transition. A marker only covers the transition it cleared: an account
 * subscribed at or after the boundary (including a same-epoch direct switch)
 * still owns its own read cache, and a different destination does not inherit
 * the boundary's translation reset.
 */
export function accountTransitionCoverage(input: {
  epoch: number;
  previousUserId: string;
  previousEpoch: number;
  nextUserId: string;
}): AccountTransitionCoverage {
  const boundary = accountBoundaryFor(input.epoch, input.nextUserId);
  if (boundary === null) {
    return NO_TRANSITION_COVERAGE;
  }
  // The leaving account subscribed at or after the boundary ran, so whatever
  // it cached was written after that cleanup and still needs dropping.
  if (input.previousEpoch >= boundary.epoch) {
    return NO_TRANSITION_COVERAGE;
  }
  const fromMatches = boundary.fromUserId === null || boundary.fromUserId === input.previousUserId;
  return {
    readCache: boundary.readCacheCleared && fromMatches,
    translations: boundary.translationsCleared,
  };
}

export function getLastSubscribedAccount(): SubscribedAccount | null {
  return lastSubscribedAccount;
}

export function setLastSubscribedAccount(account: SubscribedAccount): void {
  lastSubscribedAccount = account;
}

export function resetLastSubscribedAccountForTests(): void {
  lastSubscribedAccount = null;
}
