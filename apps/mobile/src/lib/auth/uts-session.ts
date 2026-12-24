/* oxlint-disable max-lines -- the one UTS grant store keeps persistence, refresh, renewals, and revocation on the active owner */
import {
  audienceOfScope,
  resourceOfAudience,
  resourceOriginOf,
  UTS_GRANT_TYPES,
  type UtsTicketPurpose,
} from '@kilocode/uts-contracts';
import * as SecureStore from 'expo-secure-store';
import { z } from 'zod';

import { chainSave } from '@/lib/hooks/save-chain';

import { deleteAccountMetadata } from './account-metadata-write';
import { currentAuthEpoch, isCurrentAuthEpoch } from './auth-epoch';
import { isSignOutActive } from './sign-out-state';
import { readStoredValueWithRetry } from './secure-store-read';
import { deleteStoredValue, readStoredValue, writeStoredValue } from './secure-store-value';
import { ACTIVE_USER_ID_KEY } from '@/lib/storage-keys';
import {
  isProtectedDataAvailable,
  ProtectedDataUnavailableError,
  subscribeToProtectedDataChange,
  whenProtectedDataAvailable,
} from '@/lib/protected-data';
import { MOBILE_SCOPES, MOBILE_STARTUP_SCOPES, mobileUtsConfig, PROFILE_SCOPE } from './uts-config';
import { MobileUtsError } from './uts-error';
import {
  exchangeHomeWidgetGrant,
  nativeWidgetKeySchema,
  readScopedTokens,
  refreshGrantSchema,
  requestUtsTicket,
  requestUtsTokens,
  revokeMobileGrant,
  tokenSelection,
} from './uts-protocol';

/** Resolved per call: a test mock of expo-secure-store need not export the constant to import this. */
function storageOptions() {
  return { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
}
const recordSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('grant'),
    key: z.union([z.string().regex(/^(?:[a-f0-9]{64}|[a-f0-9]{96})$/), nativeWidgetKeySchema]),
    refreshToken: refreshGrantSchema,
    /* Written from the first verified exchange. A record from before this field restores its
       identity offline with an empty id and adopts the issuer's on the next verified refresh. */
    grantId: z.string().min(1).optional(),
  }),
  z.strictObject({
    kind: z.literal('revoking'),
    refreshToken: refreshGrantSchema,
    key: nativeWidgetKeySchema.optional(),
  }),
]);

const retiredStagingRecordSchema = z.object({
  key: z
    .string()
    .regex(/^native:staging:[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/),
});

type ScopedToken = { value: string; expiresAt: number };

export type MobileUtsSession = {
  key: string;
  refreshToken: string;
  subject: { userId: string; grantId: string };
  tokens: Map<string, ScopedToken>;
};

type Active = {
  session: MobileUtsSession;
  epoch: number;
  /* One renewal per scope key: a startup scope renewal registers every scope it mints, so a
     concurrent read of a sibling scope joins it instead of starting its own. */
  renewals: Map<string, Promise<Map<string, ScopedToken> | null>>;
  /* One teardown renewal per scope key, so concurrent token reads during an account boundary
     share one issuer exchange instead of racing each other. */
  teardownRenewals: Map<string, Promise<ScopedToken | null>>;
  /* Set once the issuer refuses a multi-scope startup batch `invalid_scope`: every later
     renewal for this grant is single-scope, so an older grant never pays a doomed batch
     attempt (and its retry) on each renewal. */
  startupBatchRefused: boolean;
};
let active: Active | undefined = undefined;
/* Bumped on every drop of the in-memory grant, so a restore that began before a lock or a
   retirement can tell its session is stale and cannot publish it over the clear. */
let activeGeneration = 0;
/* Bumped only when protected data locks, so an operation that started unlocked can tell a
   lock interrupted it (even after an unlock) apart from a sign-out or account switch. */
let lockGeneration = 0;
let headlessRestore: Promise<boolean> | undefined = undefined;
let onGrantRefused: ((epoch: number) => Promise<void>) | undefined = undefined;

function dropActiveMobileGrant(): void {
  active = undefined;
  activeGeneration += 1;
}

export function hasActiveMobileGrant(): boolean {
  return active !== undefined;
}

function lockedSince(lockEpoch: number): boolean {
  return !isProtectedDataAvailable() || lockEpoch !== lockGeneration;
}

function assertRestoreUnblocked(generation: number): void {
  if (!isProtectedDataAvailable() || generation !== activeGeneration) {
    throw new ProtectedDataUnavailableError();
  }
}

// A device lock drops the in-memory refresh grant and invalidates any headless restore in
// flight, so a post-unlock caller starts a fresh restore instead of joining the fenced one.
// Readers also gate on availability, and a restore that raced the lock observes the generation
// move in `restoreMobileGrant`.
subscribeToProtectedDataChange(available => {
  if (!available) {
    lockGeneration += 1;
    dropActiveMobileGrant();
    headlessRestore = undefined;
  }
});

export function setMobileGrantRefusedHandler(
  handler: (epoch: number) => Promise<void>
): () => void {
  onGrantRefused = handler;
  return () => {
    if (onGrantRefused === handler) {
      onGrantRefused = undefined;
    }
  };
}

const RETIRED_STAGING_STORE_KEY = 'mobile.uts.credentials.v1.staging';

function storeKey(): string {
  return `mobile.uts.credentials.v1.${mobileUtsConfig().environment}`;
}

/**
 * Purges any leftover grant stored under the retired staging namespace (and its native widget key)
 * without contacting the removed staging issuer. Safe across upgrades to production or local dev.
 */
async function purgeRetiredStagingGrant(): Promise<void> {
  const raw = await readStoredValueWithRetry(RETIRED_STAGING_STORE_KEY, storageOptions()).catch(
    () => null
  );
  if (raw === null) {
    return;
  }
  try {
    const parsed = retiredStagingRecordSchema.safeParse(JSON.parse(raw));
    if (parsed.success) {
      const { deleteUtsWidgetKey } = await import('./uts-widget-key');
      await deleteUtsWidgetKey(parsed.data.key)?.catch(() => undefined);
    }
  } catch {
    // Malformed JSON has no recoverable widget key; discard below.
  }
  await deleteStoredValue(RETIRED_STAGING_STORE_KEY, storageOptions()).catch(() => undefined);
}

/**
 * Whether this device holds a stored grant: `true`/`false`, or `undefined` when the store or the
 * record could not be read. The iOS launch restore uses it to tell a signed-out device from one that
 * is signed in but has not written its identity hint yet; a read that proves nothing must never end
 * a Live Activity.
 */
export async function hasStoredMobileGrant(): Promise<boolean | undefined> {
  let raw: string | null = null;
  try {
    raw = await readStoredValue(storeKey(), storageOptions());
  } catch {
    return undefined;
  }
  if (raw === null) {
    return false;
  }
  try {
    const parsed = recordSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data.kind === 'grant' : undefined;
  } catch {
    return undefined;
  }
}

async function readRecord() {
  const raw = await readStoredValueWithRetry(storeKey(), storageOptions());
  if (raw === null) {
    return null;
  }
  try {
    const value: unknown = JSON.parse(raw);
    const parsed = recordSchema.safeParse(value);
    if (parsed.success) {
      return parsed.data;
    }
  } catch {
    throw new MobileUtsError('stored_grant_invalid');
  }
  throw new MobileUtsError('stored_grant_invalid');
}

/** Revokes the retired credential and deletes its widget key; a failure keeps the durable record. */
async function revokeRetiredCredential(refreshToken: string, key?: string): Promise<void> {
  const nativeKey = nativeWidgetKeySchema.safeParse(key);
  const retireWidgetKey = async (): Promise<void> => {
    if (!nativeKey.success) {
      return;
    }
    // A software key must not load the native widget bindings at boot or teardown.
    const { deleteUtsWidgetKey } = await import('./uts-widget-key');
    await deleteUtsWidgetKey(nativeKey.data);
  };
  // Both parts settle before either is reported: a widget key that cannot be deleted
  // must never leave the parent grant live at the issuer.
  const [keyResult, revokeResult] = await Promise.allSettled([
    retireWidgetKey(),
    revokeMobileGrant(refreshToken),
  ]);
  // The durable `revoking` record stays until the next attempt settles both parts.
  for (const result of [keyResult, revokeResult]) {
    if (result.status === 'rejected') {
      throw result.reason;
    }
  }
}

/**
 * Clears the stored record; `false` when a replacement session owns the store now. Callers must
 * serialize it with sign-in writes: a sign-in that lands while a revocation runs keeps its record.
 */
async function deleteRetiredRecord(refreshToken: string): Promise<boolean> {
  let current: { refreshToken: string } | null = null;
  try {
    current = await readRecord();
  } catch (error) {
    if (!(error instanceof MobileUtsError) || error.code !== 'stored_grant_invalid') {
      throw error;
    }
    // A malformed record cannot belong to a replacement session and can never restore; remove it
    // so a retired credential does not leave the next launch stuck reading an invalid record.
    await deleteStoredValue(storeKey(), storageOptions());
    return true;
  }
  if (current === null || current.refreshToken !== refreshToken) {
    return false;
  }
  await deleteStoredValue(storeKey(), storageOptions());
  return true;
}

/** Revokes the retired credential, then removes its record; `false` when a replacement owns it. */
async function clearRevokedRecord(refreshToken: string, key?: string): Promise<boolean> {
  await revokeRetiredCredential(refreshToken, key);
  return deleteRetiredRecord(refreshToken);
}

async function refresh(input: { key: string; refreshToken: string; scopes: readonly string[] }) {
  const { key, refreshToken, scopes } = input;
  const params = tokenSelection(scopes);
  // The grant is personal: the issuer binds a token to an organization only for a
  // grant issued for that organization, never from an `org` refresh parameter.
  // Organization procedures admit the personal token and decide by membership.
  params.set('grant_type', UTS_GRANT_TYPES.refreshToken);
  params.set('refresh_token', refreshToken);
  const response = await requestUtsTokens(key, params);
  if (response.refresh_token !== undefined) {
    throw new MobileUtsError('invalid_response');
  }
  return readScopedTokens(response, scopes);
}

/**
 * One exchange for every named scope. A grant issued before one of the newer startup scopes
 * existed refuses the whole batch `invalid_scope`; that refusal retries `requested` alone, so an
 * older grant keeps working and is never retired for a scope it never consented to. Every other
 * refusal, including `invalid_scope` on the one requested scope, reaches the caller.
 */
async function refreshScopes(input: {
  key: string;
  refreshToken: string;
  scopes: readonly string[];
  requested: string;
}) {
  const { key, refreshToken, scopes, requested } = input;
  try {
    return await refresh({ key, refreshToken, scopes });
  } catch (error) {
    if (
      scopes.length === 1 ||
      !(error instanceof MobileUtsError) ||
      error.code !== 'invalid_scope'
    ) {
      throw error;
    }
    return refresh({ key, refreshToken, scopes: [requested] });
  }
}

/**
 * Refusals that mean this grant can no longer mint the requested scope, so only a fresh
 * interactive sign-in can recover: the grant itself ended, or it never included this scope (a
 * profile-only restore is still a valid grant for profile, but the issuer refuses it
 * `invalid_scope` when Session Sync is first exchanged).
 */
function isScopeRefusal(error: unknown): error is MobileUtsError {
  return (
    error instanceof MobileUtsError &&
    (error.code === 'invalid_grant' || error.code === 'invalid_scope')
  );
}

/** A restore failure the network alone explains: a stale or refused grant stays terminal. */
function isOfflineRestoreCandidate(error: unknown): boolean {
  if (!(error instanceof MobileUtsError)) {
    return true;
  }
  return (
    error.code === 'server_error' ||
    error.code === 'request_failed' ||
    error.code === 'temporarily_unavailable'
  );
}

/** The account hint written after an authoritative identity read, or undefined when unavailable. */
async function readIdentityHint(): Promise<string | undefined> {
  try {
    return (await readStoredValue(ACTIVE_USER_ID_KEY)) ?? undefined;
  } catch {
    return undefined;
  }
}

/** Removes the hint that would otherwise restore a refused account's identity offline. */
async function clearIdentityHint(): Promise<void> {
  await deleteAccountMetadata(ACTIVE_USER_ID_KEY).catch(() => undefined);
}

/**
 * Retires a grant the issuer definitively refused. Every caller holds the auth-transition queue,
 * so nothing can write the store between the restore's read and this write. The durable
 * `revoking` record makes a later offline launch read the device as signed out instead of
 * restoring the identity hint; that launch retries the remote revocation.
 */
async function retireRefusedGrant(record: {
  readonly key: string;
  readonly refreshToken: string;
}): Promise<void> {
  await writeStoredValue(
    storeKey(),
    JSON.stringify({
      kind: 'revoking',
      refreshToken: record.refreshToken,
      key: nativeWidgetKeySchema.safeParse(record.key).data,
    }),
    storageOptions()
  );
  await clearIdentityHint();
}

/**
 * Retires the grant a renewal proved the issuer no longer honours, even in a process with no React
 * provider to report the refusal to. The auth-transition queue serializes it with sign-in and
 * sign-out; the grant identity guard keeps a replacement record intact.
 */
async function retireRefusedRenewal(refreshToken: string, key: string): Promise<void> {
  await chainSave('auth-transition', async () => {
    const record = await readRecord().catch(() => null);
    if (record?.kind !== 'grant' || record.refreshToken !== refreshToken) {
      return;
    }
    await retireRefusedGrant({ key, refreshToken });
  });
}

/** Restores the stored grant. Every caller holds the auth-transition queue. */
export async function restoreMobileGrant(
  epoch: number,
  isRestoreCurrent: () => boolean
): Promise<MobileUtsSession | null> {
  const generation = activeGeneration;
  // Best-effort upgrade cleanup runs off the active restore path so a SecureStore read error
  // on the retired namespace never delays current-session startup.
  void purgeRetiredStagingGrant();
  const owner = active;
  const record = await readRecord();
  assertRestoreUnblocked(generation);
  if (record === null) {
    return null;
  }
  if (record.kind === 'revoking') {
    // A signed-out launch never waits on the issuer: a slow or offline network must not stall the
    // launch loader. The durable record and hint settle behind it; a failure keeps them for the
    // next launch or sign-in, and the device stays signed out either way.
    void (async () => {
      try {
        await revokeRetiredCredential(record.refreshToken, record.key);
        // The delete joins the auth-transition queue, so a sign-in that lands meanwhile keeps its
        // own record and hint.
        await chainSave('auth-transition', async () => {
          if (await deleteRetiredRecord(record.refreshToken)) {
            await clearIdentityHint();
          }
        });
      } catch {
        /* The durable record stays for the next attempt. */
      }
    })();
    return null;
  }
  const { key, refreshToken } = record;
  try {
    /* The profile token is what restore needs. A batch refused `invalid_scope` for a newer
       startup scope retries with profile alone inside `refreshScopes`, so only a refused profile
       scope reaches the retirement below. */
    const { subject, tokens } = await refreshScopes({
      key,
      refreshToken,
      scopes: MOBILE_STARTUP_SCOPES,
      requested: PROFILE_SCOPE,
    });
    assertRestoreUnblocked(generation);
    await rememberGrantIdLocked(refreshToken, subject.grantId);
    assertRestoreUnblocked(generation);
    return { key, refreshToken, subject, tokens };
  } catch (error) {
    assertRestoreUnblocked(generation);
    if (isScopeRefusal(error) && isCurrentAuthEpoch(epoch) && isRestoreCurrent()) {
      // A superseded restore must not overwrite a newer record: only the current auth transition
      // retires the grant. A storage failure must not mask the refusal this restore reports.
      if (
        owner?.epoch === epoch &&
        owner.session.refreshToken === refreshToken &&
        active === owner
      ) {
        dropActiveMobileGrant();
      }
      // The refusal is terminal: retire the record and hint before the provider reports the
      // session ended, so a later offline launch cannot restore signed-in UI.
      await retireRefusedGrant(record).catch(() => undefined);
    }
    if (!isScopeRefusal(error) && isOfflineRestoreCandidate(error) && isRestoreCurrent()) {
      // Offline launch: the grant cannot mint a token, but the stored report and the
      // identity hint still name the account the person signed in as. Restore that
      // identity so cached screens stay signed in; tokens are minted again on reconnect.
      const userId = await readIdentityHint();
      assertRestoreUnblocked(generation);
      if (userId !== undefined) {
        return {
          key,
          refreshToken,
          subject: { userId, grantId: record.grantId ?? '' },
          tokens: new Map(),
        };
      }
    }
    throw error;
  }
}

/**
 * Adopt the stored grant in a process with no React provider (a widget, a push, or a headless
 * approval action), so its UTS tokens can be minted after a cold start. Restores once, restores the
 * same owner every caller sees, and never rejects.
 */
export function ensureMobileGrantRestored(): Promise<boolean> {
  if (active !== undefined) {
    return Promise.resolve(true);
  }
  if (isSignOutActive() || !isProtectedDataAvailable()) {
    return Promise.resolve(false);
  }
  if (headlessRestore !== undefined) {
    return headlessRestore;
  }
  type HeadlessRestoreResult = { restored: boolean; refusedEpoch?: number };
  const restore: Promise<boolean> = (async () => {
    let result: HeadlessRestoreResult = { restored: false };
    try {
      // The restore writes the grant id it learns, so it holds the auth-transition queue like the
      // provider's restore and every sign-in, renewal and sign-out: a sign-out queued behind it
      // cannot be undone by that write, and one ordered before it wins.
      result = await chainSave('auth-transition', async () => {
        if (active !== undefined) {
          return { restored: true } satisfies HeadlessRestoreResult;
        }
        if (isSignOutActive() || !isProtectedDataAvailable()) {
          return { restored: false } satisfies HeadlessRestoreResult;
        }
        const epoch = currentAuthEpoch();
        let session: MobileUtsSession | null = null;
        try {
          session = await restoreMobileGrant(epoch, () => isCurrentAuthEpoch(epoch));
        } catch (error) {
          if (isScopeRefusal(error)) {
            return { restored: false, refusedEpoch: epoch } satisfies HeadlessRestoreResult;
          }
          throw error;
        }
        if (session === null) {
          return { restored: false } satisfies HeadlessRestoreResult;
        }
        publishMobileGrant(session, epoch);
        return { restored: hasActiveMobileGrant() } satisfies HeadlessRestoreResult;
      });
    } catch {
      return false;
    }
    const refusedEpoch = result.refusedEpoch;
    // Notify only after the auth-transition queue settles: the provider's sign-out joins that
    // queue and would deadlock if awaited from inside it.
    if (refusedEpoch !== undefined && isCurrentAuthEpoch(refusedEpoch) && !isSignOutActive()) {
      try {
        await onGrantRefused?.(refusedEpoch);
      } catch {
        /* A refused handler must not turn a failed restore into a rejection. */
      }
    }
    return result.restored;
  })();
  headlessRestore = restore;
  // Identity-guarded: a lock invalidates `headlessRestore`, so a settling stale restore must not
  // clear a fresh restore a post-unlock caller already started.
  void clearHeadlessRestore(restore);
  return restore;
}

async function clearHeadlessRestore(restore: Promise<boolean>): Promise<void> {
  try {
    await restore;
  } finally {
    if (headlessRestore === restore) {
      headlessRestore = undefined;
    }
  }
}

function assertSignInNotCancelled(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new MobileUtsError('superseded');
  }
}

export async function persistMobileGrant(
  session: MobileUtsSession,
  signal: AbortSignal,
  prepareAccount?: () => Promise<void>
): Promise<void> {
  assertSignInNotCancelled(signal);
  if (active && isCurrentAuthEpoch(active.epoch)) {
    throw new MobileUtsError('superseded');
  }
  await prepareAccount?.();
  assertSignInNotCancelled(signal);
  const previous = await readRecord();
  if (previous !== null) {
    assertSignInNotCancelled(signal);
    await clearRevokedRecord(previous.refreshToken, previous.key);
    assertSignInNotCancelled(signal);
  }
  const { key, refreshToken } = session;
  // An abandoned staged record only carries a revocation obligation.
  await writeStoredValue(
    storeKey(),
    JSON.stringify({
      kind: 'revoking',
      refreshToken,
      key: nativeWidgetKeySchema.safeParse(key).data,
    }),
    storageOptions()
  );
  assertSignInNotCancelled(signal);
  // The final native write cannot be interrupted. Once it starts, the auth
  // transition owns completion even if the form unmounts. A remount waits
  // for that transition before restoring the account.
  const grantId = session.subject.grantId;
  await writeStoredValue(
    storeKey(),
    JSON.stringify({
      kind: 'grant',
      key,
      refreshToken,
      ...(grantId === '' ? {} : { grantId }),
    }),
    storageOptions()
  );
}

/**
 * Writes the issuer's grant id into the stored record when it is missing or has moved. Every
 * caller holds the auth-transition queue: the provider's restore and the headless restore both run
 * inside it, so a sign-out ordered behind that step cannot be overwritten by this write.
 */
async function rememberGrantIdLocked(refreshToken: string, grantId: string): Promise<void> {
  if (grantId === '') {
    return;
  }
  const record = await readRecord().catch(() => null);
  if (record?.kind !== 'grant') {
    return;
  }
  if (record.refreshToken !== refreshToken) {
    return;
  }
  if (record.grantId === grantId) {
    return;
  }
  await writeStoredValue(
    storeKey(),
    JSON.stringify({ ...record, grantId }),
    storageOptions()
  ).catch(() => undefined);
}

/** The same backfill from a renewal, which runs outside the auth-transition queue. */
function rememberGrantId(refreshToken: string, grantId: string): Promise<void> {
  return chainSave('auth-transition', () => rememberGrantIdLocked(refreshToken, grantId));
}

export function publishMobileGrant(session: MobileUtsSession, epoch: number): void {
  if (!isProtectedDataAvailable()) {
    dropActiveMobileGrant();
    return;
  }
  active = {
    session,
    epoch,
    renewals: new Map(),
    teardownRenewals: new Map(),
    startupBatchRefused: false,
  };
}

/** Drops the in-memory grant without touching the durable record (for example, locked keychain). */
export function clearActiveMobileGrant(): void {
  dropActiveMobileGrant();
}

/** Local-retire steps a caller can run while the held grant can still authorize cleanup. */
type LocalRetireOptions = {
  /**
   * Runs after local retirement is staged and before the held grant is dropped. Failures are
   * best effort so cleanup can never stop the local retirement from settling.
   */
  beforeLocalRetire?: () => Promise<void> | void;
};

async function runBeforeLocalRetire(hook?: () => Promise<void> | void): Promise<void> {
  if (hook === undefined) {
    return;
  }
  try {
    await hook();
  } catch {
    // Best effort: the grant is still retired even if the pre-retire hook fails.
  }
}

/**
 * Stages a durable `revoking` record for a grant still held in memory and attempts its
 * revocation. A failed revocation keeps the record so a later launch or sign-in retries it.
 */
async function retireHeldGrant(
  held: Active,
  onLocallyRetired?: () => void,
  options?: LocalRetireOptions
): Promise<void> {
  const { refreshToken, key } = held.session;
  const nativeKey = nativeWidgetKeySchema.safeParse(key).data;
  let staged = false;
  let superseded = false;

  /**
   * Stages the `revoking` record unless a replacement session owns the store now. A deferred
   * retirement runs after sign-out settled, so it must not overwrite a newer sign-in's record.
   */
  async function stageRevokingRecordIfCurrent(): Promise<'staged' | 'superseded'> {
    let current: { refreshToken: string } | null = null;
    try {
      current = await readRecord();
    } catch (error) {
      if (!(error instanceof MobileUtsError) || error.code !== 'stored_grant_invalid') {
        throw error;
      }
      // A malformed record can never restore and cannot belong to a replacement session;
      // replace it with this durable obligation.
      current = null;
    }
    if (active !== undefined && active.session.refreshToken !== refreshToken) {
      return 'superseded';
    }
    if (current !== null && current.refreshToken !== refreshToken) {
      return 'superseded';
    }
    await writeStoredValue(
      storeKey(),
      JSON.stringify({
        kind: 'revoking',
        refreshToken,
        key: nativeKey,
      }),
      storageOptions()
    );
    return 'staged';
  }
  try {
    const outcome = await stageRevokingRecordIfCurrent();
    staged = outcome === 'staged';
    superseded = outcome === 'superseded';
  } catch {
    // Staging can fail (for example the keychain locks during the write). The held grant may be
    // the only copy of the refresh token, so still drop it and attempt the revocation below.
  }
  await runBeforeLocalRetire(options?.beforeLocalRetire);
  dropActiveMobileGrant();
  onLocallyRetired?.();
  const RESTAGE_BACKOFF_MS = [250, 500, 1000, 2000, 5000] as const;

  async function attemptRestage(): Promise<'staged' | 'superseded' | 'retry'> {
    if (!isProtectedDataAvailable()) {
      return 'retry';
    }
    try {
      return await stageRevokingRecordIfCurrent();
    } catch {
      // A write can fail because the device locked mid-write or because the store refused
      // transiently; the caller decides how long to wait before trying again.
      return 'retry';
    }
  }

  async function continueRestage(initialMisses: number): Promise<void> {
    let misses = initialMisses;
    for (;;) {
      if (!isProtectedDataAvailable()) {
        // eslint-disable-next-line no-await-in-loop -- a locked keychain pauses retries until unlock
        await whenProtectedDataAvailable();
      } else {
        // Serialize the deferred write with sign-in/sign-out so the ownership check still holds
        // when it runs. The inline retry is skipped here because sign-out already owns the
        // auth-transition slot while that call runs.
        // eslint-disable-next-line no-await-in-loop -- each attempt settles before the next backoff
        const outcome = await chainSave('auth-transition', () => attemptRestage());
        if (outcome !== 'retry') {
          return;
        }
        // Keep retrying while the device stays unlocked: subscribing only to the unlock
        // transition would never fire again once protected data is already available and would
        // drop the only copy of the refresh token at app exit.
        const delayMs = RESTAGE_BACKOFF_MS[Math.min(misses, RESTAGE_BACKOFF_MS.length - 1)] ?? 0;
        // eslint-disable-next-line no-await-in-loop -- backoff between retries
        await new Promise<void>(resolve => {
          setTimeout(resolve, delayMs);
        });
        misses += 1;
      }
    }
  }
  try {
    await clearRevokedRecord(refreshToken, key);
  } catch {
    // Staging failed and revocation was not attempted either: keep the revocation obligation by
    // trying again now that the failed request has settled.
    if (!staged && !superseded) {
      const outcome = await attemptRestage();
      if (outcome === 'retry') {
        // The first retry runs inline so a transient failure settles before sign-out returns;
        // later retries continue in the background rather than holding the caller indefinitely.
        void continueRestage(0);
      }
    }
  }
}

/**
 * Retires the grant for a sign-out. `onLocallyRetired` runs exactly once, when this device can no
 * longer use the grant and before the remote revocation starts: everything the leaving account
 * shows outside the app goes blank there, so a slow network or a killed process cannot keep it.
 * `beforeLocalRetire` runs while the held grant can still authorize activity-token cleanup,
 * after the durable retirement is staged so a staging failure leaves the signed-in surface intact.
 */
export async function retireMobileGrant(
  onLocallyRetired?: () => void,
  options?: LocalRetireOptions
): Promise<void> {
  await purgeRetiredStagingGrant();
  let record: z.infer<typeof recordSchema> | null = null;
  try {
    record = await readRecord();
  } catch (error) {
    if (!(error instanceof MobileUtsError) || error.code !== 'stored_grant_invalid') {
      throw error;
    }
    // Clean up any local retired staging widget key before discarding the unreadable record.
    const raw = await readStoredValueWithRetry(storeKey(), storageOptions()).catch(() => null);
    if (raw !== null) {
      try {
        const parsed = retiredStagingRecordSchema.safeParse(JSON.parse(raw));
        if (parsed.success) {
          const { deleteUtsWidgetKey } = await import('./uts-widget-key');
          await deleteUtsWidgetKey(parsed.data.key)?.catch(() => undefined);
        }
      } catch {
        // Malformed JSON has no recoverable widget key; discard below.
      }
    }
    const held = active;
    if (held !== undefined) {
      await retireHeldGrant(held, onLocallyRetired, options);
    } else {
      await deleteStoredValue(storeKey(), storageOptions());
      await runBeforeLocalRetire(options?.beforeLocalRetire);
      clearActiveMobileGrant();
      onLocallyRetired?.();
    }
    return;
  }
  const refreshToken = record?.refreshToken;
  if (!refreshToken) {
    const held = active;
    if (held !== undefined) {
      await retireHeldGrant(held, onLocallyRetired, options);
    } else {
      await runBeforeLocalRetire(options?.beforeLocalRetire);
      clearActiveMobileGrant();
      onLocallyRetired?.();
    }
    return;
  }
  await writeStoredValue(
    storeKey(),
    JSON.stringify({
      kind: 'revoking',
      refreshToken,
      key: nativeWidgetKeySchema.safeParse(record?.key).data,
    }),
    storageOptions()
  );
  await runBeforeLocalRetire(options?.beforeLocalRetire);
  clearActiveMobileGrant();
  onLocallyRetired?.();
  // If the network is down, the durable retirement cannot restore the account.
  // The next sign-in retries revocation before it can replace this record.
  await clearRevokedRecord(refreshToken, record?.key).catch(() => undefined);
}

export function widgetGrantOwner(userId: string, epoch: number): string {
  const owner = active;
  if (
    !owner ||
    owner.epoch !== epoch ||
    owner.session.subject.userId !== userId ||
    !isCurrentAuthEpoch(epoch) ||
    isSignOutActive()
  ) {
    throw new MobileUtsError('superseded');
  }
  if (!nativeWidgetKeySchema.safeParse(owner.session.key).success) {
    throw new MobileUtsError('widget_scope_not_consented');
  }
  return owner.session.key;
}

export function issueMobileWidgetGrant(
  context: { userId: string; organizationId: string | null },
  epoch: number,
  key: string
) {
  const owner = active;
  if (!owner || widgetGrantOwner(context.userId, epoch) !== key) {
    throw new MobileUtsError('superseded');
  }
  return exchangeHomeWidgetGrant({
    ...context,
    key,
    parentRefresh: owner.session.refreshToken,
    parentGrantId: owner.session.subject.grantId,
  });
}

/** A held token is served until it has less than the 30 s renewal margin left. */
function isTokenFresh(token: ScopedToken | undefined): token is ScopedToken {
  return token !== undefined && Date.now() < token.expiresAt - 30_000;
}

/**
 * The scopes one renewal should mint together: the requested scope, plus every other startup
 * scope without a fresh token and without a renewal already in flight. A cold launch mints the
 * startup scopes in one call, so their tokens lapse together; renewing one after the access TTL
 * would otherwise fire one `POST /token` and DPoP proof per scope.
 */
function renewalScopes(owner: Active, scope: string): string[] {
  if (owner.startupBatchRefused || !MOBILE_STARTUP_SCOPES.includes(scope)) {
    return [scope];
  }
  return MOBILE_STARTUP_SCOPES.filter(
    candidate =>
      candidate === scope ||
      (!owner.renewals.has(candidate) && !isTokenFresh(owner.session.tokens.get(candidate)))
  );
}

/** The token one caller asked for out of a renewed batch. */
function requestedToken(tokens: Map<string, ScopedToken>, scope: string): string {
  const token = tokens.get(scope);
  if (token === undefined) {
    /* Defensive guard: readScopedTokens requires every renewed scope in the response. */
    throw new MobileUtsError('invalid_scope');
  }
  return token.value;
}

/**
 * Renews the owner for one requested scope and every startup scope batched with it. Every waiter
 * shares this exchange, so the refusal and retirement handling runs once, never once per caller.
 */
async function renewOwner(input: {
  owner: Active;
  scope: string;
  scopes: readonly string[];
}): Promise<Map<string, ScopedToken> | null> {
  const { owner, scope, scopes } = input;
  const { session, epoch } = owner;
  const lockEpoch = lockGeneration;
  try {
    const { subject, tokens } = await refresh({
      key: session.key,
      refreshToken: session.refreshToken,
      scopes,
    });
    if (lockedSince(lockEpoch)) {
      throw new ProtectedDataUnavailableError();
    }
    if (active !== owner || !isCurrentAuthEpoch(epoch) || isSignOutActive()) {
      throw new MobileUtsError('superseded');
    }
    const token = tokens.get(scope);
    /* A record written before the grant id was persisted, or an offline restore without one,
       learns the issuer's id from this first verified exchange; every later renewal must agree. */
    const adopting = session.subject.grantId === '';
    if (
      token === undefined ||
      subject.userId !== session.subject.userId ||
      (!adopting && subject.grantId !== session.subject.grantId)
    ) {
      throw new MobileUtsError('invalid_response');
    }
    if (adopting) {
      await rememberGrantId(session.refreshToken, subject.grantId);
      if (lockedSince(lockEpoch)) {
        throw new ProtectedDataUnavailableError();
      }
      if (active !== owner || !isCurrentAuthEpoch(epoch) || isSignOutActive()) {
        throw new MobileUtsError('superseded');
      }
      session.subject = subject;
    }
    for (const [renewedScope, renewed] of tokens) {
      session.tokens.set(renewedScope, renewed);
    }
    return tokens;
  } catch (error) {
    if (scopes.length > 1 && error instanceof MobileUtsError && error.code === 'invalid_scope') {
      owner.startupBatchRefused = true;
      return null;
    }
    /* A scope the grant cannot mint is refused for that call alone — a batch refusal already
      returned null so every waiter retries its own scope — and clearing the session would sign
      the account out over an optional permission. Only a grant the issuer no longer honours
      (`invalid_grant`) ends it. */
    await retireOnGrantRefusal(owner, error);
    throw error;
  }
}

/** Ends the owner when the issuer refused its grant (`invalid_grant`) and it is still current. */
async function retireOnGrantRefusal(owner: Active, error: unknown): Promise<void> {
  if (
    !(error instanceof MobileUtsError) ||
    error.code !== 'invalid_grant' ||
    active !== owner ||
    !isCurrentAuthEpoch(owner.epoch) ||
    isSignOutActive()
  ) {
    return;
  }
  dropActiveMobileGrant();
  /* No provider may be mounted (a widget, a push, an approval action): retire the refused
     grant durably before the refusal is reported, so a later launch reads signed out. */
  await retireRefusedRenewal(owner.session.refreshToken, owner.session.key).catch(() => undefined);
  await onGrantRefused?.(owner.epoch);
}

async function renewAccess(input: {
  owner: Active;
  scope: string;
}): Promise<Map<string, ScopedToken> | null> {
  const { owner, scope } = input;
  const scopes = renewalScopes(owner, scope);
  const renewal = renewOwner({ owner, scope, scopes });
  /* Registered before the first await: a concurrent read of any scope in the batch — the
     requested one included — joins this exchange instead of starting a second one. Every waiter
     holds the same promise. */
  for (const renewedScope of scopes) {
    owner.renewals.set(renewedScope, renewal);
  }
  try {
    return await renewal;
  } finally {
    /* Identity-guarded: a finishing batch must not delete a sibling's single-scope renewal
       that replaced its entry while the batch was settling. */
    for (const renewedScope of scopes) {
      if (owner.renewals.get(renewedScope) === renewal) {
        owner.renewals.delete(renewedScope);
      }
    }
  }
}

async function awaitScopeToken(owner: Active, scope: string, lockEpoch: number): Promise<string> {
  const cached = owner.session.tokens.get(scope);
  if (isTokenFresh(cached)) {
    return cached.value;
  }
  const existing = owner.renewals.get(scope);
  const tokens = await (existing ?? renewAccess({ owner, scope }));
  if (lockedSince(lockEpoch)) {
    throw new ProtectedDataUnavailableError();
  }
  if (active !== owner || !isCurrentAuthEpoch(owner.epoch) || isSignOutActive()) {
    throw new MobileUtsError('resource_not_available');
  }
  if (tokens !== null) {
    return requestedToken(tokens, scope);
  }
  /* A multi-scope startup batch was refused `invalid_scope` and latched `startupBatchRefused`:
     every waiter (originator and joined siblings alike) exits the batch cleanly and runs or
     joins an independent single-scope renewal for its own scope (or returns an already-fresh
     token if another caller just renewed it). */
  if (existing !== undefined && owner.renewals.get(scope) === existing) {
    owner.renewals.delete(scope);
  }
  return awaitScopeToken(owner, scope, lockEpoch);
}

/**
 * A one-time ticket the personal grant mints at UTS `POST /tickets` for one object of
 * `audience`, proven with the grant's DPoP key like a refresh. `organizationId` names the
 * organization the object belongs to; the issuer checks the membership at mint and redemption.
 */
export async function mobileUtsTicket(input: {
  purpose: UtsTicketPurpose;
  audience: string;
  resourceId: string;
  organizationId?: string;
  epoch: number;
}): Promise<{ ticket: string; expiresAt: number }> {
  if (!isProtectedDataAvailable()) {
    throw new ProtectedDataUnavailableError();
  }
  const lockEpoch = lockGeneration;
  if (active === undefined && !isSignOutActive()) {
    await ensureMobileGrantRestored();
  }
  if (lockedSince(lockEpoch)) {
    throw new ProtectedDataUnavailableError();
  }
  const owner = active;
  if (
    !owner ||
    owner.epoch !== input.epoch ||
    !isCurrentAuthEpoch(input.epoch) ||
    isSignOutActive()
  ) {
    throw new MobileUtsError('resource_not_available');
  }
  const params = new URLSearchParams({
    refresh_token: owner.session.refreshToken,
    purpose: input.purpose,
    resource: resourceOfAudience(input.audience),
    resource_id: input.resourceId,
  });
  if (input.organizationId !== undefined) {
    params.set('org', input.organizationId);
  }
  const issued = await requestUtsTicket(owner.session.key, params).catch(async (error: unknown) => {
    await retireOnGrantRefusal(owner, error);
    throw error;
  });
  if (lockedSince(lockEpoch)) {
    throw new ProtectedDataUnavailableError();
  }
  if (active !== owner || !isCurrentAuthEpoch(input.epoch) || isSignOutActive()) {
    throw new MobileUtsError('superseded');
  }
  if (issued.purpose !== input.purpose || issued.audience !== input.audience) {
    throw new MobileUtsError('invalid_response');
  }
  return { ticket: issued.ticket, expiresAt: Date.now() + issued.expires_in * 1000 };
}

/** A token for one scope from the personal grant. */
export async function mobileAccessToken(
  scope: string,
  origin: string,
  epoch: number
): Promise<string> {
  const { environment } = mobileUtsConfig();
  if (!isProtectedDataAvailable()) {
    throw new ProtectedDataUnavailableError();
  }
  const lockEpoch = lockGeneration;
  if (active === undefined && !isSignOutActive()) {
    // A headless caller (widget, push, approval action) has no provider to adopt the stored grant.
    await ensureMobileGrantRestored();
  }
  if (lockedSince(lockEpoch)) {
    throw new ProtectedDataUnavailableError();
  }
  const owner = active;
  if (
    !owner ||
    owner.epoch !== epoch ||
    !isCurrentAuthEpoch(epoch) ||
    isSignOutActive() ||
    !MOBILE_SCOPES.includes(scope) ||
    resourceOriginOf(environment, audienceOfScope(scope)) !== origin
  ) {
    throw new MobileUtsError('resource_not_available');
  }
  const cached = owner.session.tokens.get(scope);
  if (isTokenFresh(cached)) {
    return cached.value;
  }
  return awaitScopeToken(owner, scope, lockEpoch);
}

/**
 * A token for one scope of the leaving account's activity-token teardown while an auth boundary
 * has closed admission and the active grant is still held. It never writes the stored record or
 * re-enters the auth-transition queue, because the caller runs inside that queue before retiring
 * the grant. Returns null when no current active grant can authorize the cleanup.
 */
export async function retiringActivityAccessToken(
  scope: string,
  epoch: number
): Promise<string | null> {
  if (
    !isSignOutActive() ||
    !isCurrentAuthEpoch(epoch) ||
    !isProtectedDataAvailable() ||
    !MOBILE_SCOPES.includes(scope)
  ) {
    return null;
  }
  const owner = active;
  if (!owner || owner.epoch !== epoch) {
    return null;
  }
  const cached = owner.session.tokens.get(scope);
  if (isTokenFresh(cached)) {
    return cached.value;
  }
  let renewal = owner.teardownRenewals.get(scope);
  if (renewal === undefined) {
    const created = (async (): Promise<ScopedToken | null> => {
      try {
        const { subject: refreshedSubject, tokens } = await refresh({
          key: owner.session.key,
          refreshToken: owner.session.refreshToken,
          scopes: [scope],
        });
        const expectedGrantId = owner.session.subject.grantId;
        if (
          refreshedSubject.userId !== owner.session.subject.userId ||
          (expectedGrantId !== '' && refreshedSubject.grantId !== expectedGrantId) ||
          !isProtectedDataAvailable() ||
          active !== owner ||
          owner.epoch !== epoch ||
          !isCurrentAuthEpoch(epoch) ||
          !isSignOutActive()
        ) {
          return null;
        }
        const refreshed = tokens.get(scope);
        if (refreshed === undefined) {
          return null;
        }
        owner.session.tokens.set(scope, refreshed);
        return refreshed;
      } catch {
        return null;
      }
    })();
    let tracked: Promise<ScopedToken | null> | undefined = undefined;
    const track = async (): Promise<ScopedToken | null> => {
      try {
        return await created;
      } finally {
        if (tracked !== undefined && owner.teardownRenewals.get(scope) === tracked) {
          owner.teardownRenewals.delete(scope);
        }
      }
    };
    tracked = track();
    owner.teardownRenewals.set(scope, tracked);
    renewal = tracked;
  }
  const refreshed = await renewal;
  if (
    refreshed === null ||
    !isProtectedDataAvailable() ||
    active !== owner ||
    owner.epoch !== epoch ||
    !isCurrentAuthEpoch(epoch) ||
    !isSignOutActive()
  ) {
    return null;
  }
  return refreshed.value;
}
