import {
  type GatedReadStore,
  readGatedValueForUpdate,
  widgetSecureStore,
  widgetStoreClassApplied,
} from '@/lib/auth/secure-store-gated';
import { readGatedOrganizationSelection } from '@/lib/organization-selection-storage';
import { isProtectedDataAvailable } from '@/lib/protected-data';
import { ACTIVE_USER_ID_KEY } from '@/lib/storage-keys';

/**
 * Scope reads shared by the push handler (`@/lib/notifications`) and the
 * glanceable front-approval orchestrator: the selected organization id and the
 * active-user id, both from SecureStore, and the signed-in scope they form.
 *
 * The two hints are written with the widget store's class
 * (`lib/auth/account-metadata-write`), so they are read through the widget store
 * as well: a push or a background refresh must resolve the account it acts for
 * with the screen locked, which the default `WHEN_UNLOCKED` class refuses. Only
 * the read is shared — no token and no other account item is reachable here.
 *
 * They live here rather than beside either call site so both paths resolve the
 * same scope the glanceable snapshot is fenced on; a copy per caller would let
 * the approving surface and the sink disagree about which account is current.
 *
 * Two outcomes are available on purpose. The hint reads below fold "nothing
 * stored" and "could not read" into `null`, which is what their callers need: a
 * push handler that cannot read a hint drops the push either way.
 * {@link readSignedInScope} keeps them apart, because a snapshot fence must not
 * read a keychain that is merely locked as a different account.
 */

/**
 * One identity hint. `null` covers an absent value and a keychain that could not
 * answer, which is the answer both push paths act on the same way.
 */
async function readHint(key: string): Promise<string | null> {
  const read = await readGatedValueForUpdate(readStore, key);
  return read.status === 'value' ? read.value : null;
}

// The store the hints are read through. A pure suite injects its own: the widget
// store loads the native module lazily, which those suites cannot import.
let storeForTests: GatedReadStore | null = null;

function readStore(): GatedReadStore {
  return storeForTests ?? widgetSecureStore();
}

export function _setScopeStoreForTests(next: GatedReadStore | null): void {
  storeForTests = next;
}

/**
 * Read the selected organization id for scope validation and token registration.
 * A missing hint only matches a personal scope; it cannot revive an org scope.
 */
export async function getSelectedOrganizationId(): Promise<string | null> {
  const read = await readGatedOrganizationSelection(readStore);
  return read.status === 'value' && read.selection.kind === 'organization'
    ? read.selection.organizationId
    : null;
}

/**
 * Read the active-user id for scope validation and logout reconciliation.
 * An unavailable hint drops the push rather than reviving a persisted scope.
 * The raw id never enters the snapshot.
 */
export async function getActiveUserId(): Promise<string | null> {
  const userId = await readHint(ACTIVE_USER_ID_KEY);
  return userId;
}

/**
 * The keychain entry point the scope read needs. A parameter so a caller that
 * already holds one — the glanceable mirror's injectable store — passes it in
 * instead of loading a second entry point beside it.
 */
export type ScopeKeychain = GatedReadStore;

/**
 * The account and organization a followed session card belongs to. One shape
 * shared by restores, follow contexts, and the persisted card-scope records.
 */
export type FollowScope = { userId: string; organizationId: string | null };

/**
 * The signed-in scope as the snapshot fence needs it. Three outcomes, not two:
 * `absent` is a device with no account signed in, `unavailable` is a read that
 * did not complete (a keychain that has not been unlocked since boot, a failed
 * read). Only `known` can confirm that a persisted record belongs to the
 * account holding the device, and an incomplete read is never a mismatch
 * either.
 */
export type SignedInScope =
  | ({ readonly status: 'known' } & FollowScope)
  | { readonly status: 'absent' }
  | { readonly status: 'unavailable' };

/**
 * What a session-card restore knows about the stored account: the scope it
 * read, a keychain that answered with no account, or a keychain that could not
 * answer at all. Only the first keeps a card, and only the last leaves the
 * cards as they are.
 */
export type SessionRestoreScope =
  | { kind: 'account'; ctx: FollowScope }
  | { kind: 'signedOut' }
  | { kind: 'unreadable' };

/**
 * Read both identity hints and report which of the three outcomes they are.
 *
 * The user id decides signed-in from signed-out: a `null` it cannot vouch for —
 * the keychain is closed, or the class upgrade has not run — is `unavailable`,
 * never `absent`, so a locked device is not read as a signed-out one. The
 * organization id is proven the same way before it may mean the personal scope:
 * an item still on the old class answers `null` on a locked device, which would
 * otherwise derive a personal scope for an organization account.
 */
export async function readSignedInScope(
  keychain: ScopeKeychain = readStore()
): Promise<SignedInScope> {
  // Both hint reads verify a `null` through the class marker. Memoize the
  // marker check for this call so two absent hints share one keychain read even
  // when the first settles before the second read returns.
  const readKeychain = () => keychain;
  let markerCheck: Promise<boolean> | undefined = undefined;
  const classApplied = (): Promise<boolean> => {
    markerCheck ??= widgetStoreClassApplied(readKeychain);
    return markerCheck;
  };
  const [userId, organizationRead] = await Promise.all([
    readGatedValueForUpdate(readKeychain, ACTIVE_USER_ID_KEY, classApplied),
    readGatedOrganizationSelection(readKeychain, classApplied),
  ]);
  if (userId.status === 'unreadable') {
    return { status: 'unavailable' };
  }
  if (userId.value === null) {
    return { status: 'absent' };
  }
  if (organizationRead.status === 'unreadable') {
    return { status: 'unavailable' };
  }
  return {
    status: 'known',
    userId: userId.value,
    organizationId:
      organizationRead.selection.kind === 'organization'
        ? organizationRead.selection.organizationId
        : null,
  };
}

/**
 * Classify a stored signed-in scope for session-card restore using the stored
 * grant and protected-data state. An absent hint is only a sign-out when the
 * grant is gone; a readable hint is a sign-out when the grant is gone, and a
 * locked device may hold it as an account even when the grant cannot be read.
 */
export function classifySessionRestoreScope(
  scope: SignedInScope,
  grant: boolean | undefined
): SessionRestoreScope {
  if (scope.status === 'unavailable') {
    return { kind: 'unreadable' };
  }
  if (scope.status === 'absent') {
    return grant === false ? { kind: 'signedOut' } : { kind: 'unreadable' };
  }
  if (grant === false) {
    return { kind: 'signedOut' };
  }
  if (grant === undefined && isProtectedDataAvailable()) {
    return { kind: 'unreadable' };
  }
  return {
    kind: 'account',
    ctx: { userId: scope.userId, organizationId: scope.organizationId },
  };
}

function readStoreForRestore(): ScopeKeychain | undefined {
  try {
    return readStore();
  } catch {
    return undefined;
  }
}

/**
 * Read the stored identity hints and grant concurrently, then classify them for
 * session-card restore. Both iOS and Android restores use this single path.
 */
export async function readStoredSessionRestoreScope(): Promise<SessionRestoreScope> {
  const keychain = readStoreForRestore();
  if (keychain === undefined) {
    return { kind: 'unreadable' };
  }
  try {
    const [scope, grant] = await Promise.all([
      readSignedInScope(keychain),
      // Lazy: the grant store loads `expo-secure-store`, which widget suites must not import.
      import('@/lib/auth/uts-session').then(({ hasStoredMobileGrant }) => hasStoredMobileGrant()),
    ]);
    return classifySessionRestoreScope(scope, grant);
  } catch {
    return { kind: 'unreadable' };
  }
}
