/* oxlint-disable max-lines -- the one UTS grant store keeps persistence, refresh, renewals, and revocation on the active owner */
import { canonicalOrganizationIdSchema } from '@kilocode/app-shared/organizations';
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

const MOBILE_STARTUP_SCOPE_SET: ReadonlySet<string> = new Set(MOBILE_STARTUP_SCOPES);
type MobileUtsEnvironment = ReturnType<typeof mobileUtsConfig>['environment'];
const scopeOriginsByEnvironment = new Map<MobileUtsEnvironment, ReadonlyMap<string, string>>();

/** Valid `(scope, origin)` pairs for one environment, derived from MOBILE_SCOPES once. */
function mobileScopeOrigins(environment: MobileUtsEnvironment): ReadonlyMap<string, string> {
  const cached = scopeOriginsByEnvironment.get(environment);
  if (cached !== undefined) {
    return cached;
  }
  const origins = new Map<string, string>();
  for (const scope of MOBILE_SCOPES) {
    const origin = resourceOriginOf(environment, audienceOfScope(scope));
    if (origin !== null) {
      origins.set(scope, origin);
    }
  }
  scopeOriginsByEnvironment.set(environment, origins);
  return origins;
}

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
type StoredRecord = z.infer<typeof recordSchema>;

const MAX_STORED_RECORD_CACHE_ENTRIES = 4;
const STORED_RECORD_CACHE_TTL_MS = 30_000;
type StoredRecordCacheEntry = { readonly value: StoredRecord | null; readonly expiresAt: number };
const storedRecordCache = new Map<string, StoredRecordCacheEntry>();
/* Bumped on every invalidation so a read that started before a write, delete, or lock cannot
   repopulate the cache with the record it read. */
let storedRecordCacheGeneration = 0;

function invalidateStoredRecordCache(): void {
  storedRecordCacheGeneration += 1;
  storedRecordCache.clear();
}

function cachedStoredRecord(key: string) {
  const entry = storedRecordCache.get(key);
  if (entry === undefined) {
    return { hit: false, value: null };
  }
  if (entry.expiresAt <= Date.now()) {
    storedRecordCache.delete(key);
    return { hit: false, value: null };
  }
  return { hit: true, value: entry.value };
}

function cacheStoredRecord(key: string, value: StoredRecord | null, generation: number): void {
  if (generation !== storedRecordCacheGeneration) {
    return;
  }
  storedRecordCache.delete(key);
  while (storedRecordCache.size >= MAX_STORED_RECORD_CACHE_ENTRIES) {
    const oldest = storedRecordCache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    storedRecordCache.delete(oldest);
  }
  storedRecordCache.set(key, { value, expiresAt: Date.now() + STORED_RECORD_CACHE_TTL_MS });
}

/** Parsed stored record from one bounded, generation-guarded cache read. */
async function readStoredRecord(
  key: string,
  readRaw: (key: string) => Promise<string | null>
): Promise<{ readonly record: StoredRecord | null } | { readonly malformed: true }> {
  const cached = cachedStoredRecord(key);
  if (cached.hit) {
    return { record: cached.value };
  }
  const generation = storedRecordCacheGeneration;
  const raw = await readRaw(key);
  if (raw === null) {
    cacheStoredRecord(key, null, generation);
    return { record: null };
  }
  try {
    const parsed = recordSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) {
      return { malformed: true };
    }
    cacheStoredRecord(key, parsed.data, generation);
    return { record: parsed.data };
  } catch {
    return { malformed: true };
  }
}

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

function tokenSlotKey(scope: string, organizationId?: string): string {
  return organizationId === undefined ? scope : `${scope}\0${organizationId}`;
}

/** Options for one access-token read; the default refuses once sign-out starts. */
export type MobileAccessTokenOptions = {
  /** Lets the leaving grant mint a token for its own activity-token retirement during teardown. */
  readonly allowSignOutTeardown?: boolean;
  /** Canonical organization UUID for a silent organization-bound token mint. */
  readonly organizationId?: string;
};

type Renewal = {
  readonly promise: Promise<Map<string, ScopedToken> | null>;
  readonly allowSignOutTeardown: boolean;
};

type StartupScopeState = {
  supportedStartupScopes: Set<string>;
  unsupportedStartupScopes: Set<string>;
};

type StartupScopeCapabilities = StartupScopeState & {
  startupBatchRefused: boolean;
  expiresAt: number;
};

type Active = StartupScopeState & {
  session: MobileUtsSession;
  epoch: number;
  /* One renewal per scope key: a startup scope renewal registers every scope it mints, so a
     concurrent read of a sibling scope joins it instead of starting its own. */
  renewals: Map<string, Renewal>;
  /* Set once the issuer refuses a multi-scope startup batch `invalid_scope`: later renewals
     only batch scopes this grant is known to support so an older grant never repeats a doomed
     batch attempt. */
  startupBatchRefused: boolean;
};

const MAX_STARTUP_CAPABILITY_CACHE_ENTRIES = 8;
const STARTUP_CAPABILITY_CACHE_TTL_MS = 30 * 60_000;
const startupCapabilityCache = new Map<string, StartupScopeCapabilities>();

function evictStartupCapabilities(): void {
  const now = Date.now();
  for (const [refreshToken, capabilities] of startupCapabilityCache) {
    if (capabilities.expiresAt <= now) {
      startupCapabilityCache.delete(refreshToken);
    }
  }
  while (startupCapabilityCache.size > MAX_STARTUP_CAPABILITY_CACHE_ENTRIES) {
    const oldest = startupCapabilityCache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    startupCapabilityCache.delete(oldest);
  }
}

function startupCapabilitiesFor(refreshToken: string): StartupScopeCapabilities {
  const cached = startupCapabilityCache.get(refreshToken);
  if (cached !== undefined && cached.expiresAt > Date.now()) {
    return cached;
  }
  startupCapabilityCache.delete(refreshToken);
  const capabilities: StartupScopeCapabilities = {
    startupBatchRefused: false,
    supportedStartupScopes: new Set(),
    unsupportedStartupScopes: new Set(),
    expiresAt: Date.now() + STARTUP_CAPABILITY_CACHE_TTL_MS,
  };
  startupCapabilityCache.set(refreshToken, capabilities);
  evictStartupCapabilities();
  return capabilities;
}

function rememberStartupCapabilities(owner: Active): void {
  const cached = startupCapabilityCache.get(owner.session.refreshToken);
  if (cached === undefined || cached.expiresAt <= Date.now()) {
    startupCapabilityCache.set(owner.session.refreshToken, {
      startupBatchRefused: owner.startupBatchRefused,
      supportedStartupScopes: new Set(owner.supportedStartupScopes),
      unsupportedStartupScopes: new Set(owner.unsupportedStartupScopes),
      expiresAt: Date.now() + STARTUP_CAPABILITY_CACHE_TTL_MS,
    });
    evictStartupCapabilities();
    return;
  }
  cached.startupBatchRefused = owner.startupBatchRefused;
  cached.supportedStartupScopes = new Set(owner.supportedStartupScopes);
  cached.unsupportedStartupScopes = new Set(owner.unsupportedStartupScopes);
  cached.expiresAt = Date.now() + STARTUP_CAPABILITY_CACHE_TTL_MS;
  evictStartupCapabilities();
}

function markStartupScopeSupported(state: StartupScopeState, scope: string): void {
  if (!MOBILE_STARTUP_SCOPE_SET.has(scope)) {
    return;
  }
  state.supportedStartupScopes.add(scope);
  state.unsupportedStartupScopes.delete(scope);
}

function markStartupScopeUnsupported(state: StartupScopeState, scope: string): void {
  if (!MOBILE_STARTUP_SCOPE_SET.has(scope)) {
    return;
  }
  state.unsupportedStartupScopes.add(scope);
  state.supportedStartupScopes.delete(scope);
}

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
  invalidateStoredRecordCache();
  startupCapabilityCache.clear();
}

function hasActiveMobileGrant(): boolean {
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
    invalidateStoredRecordCache();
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

async function writeStoredRecord(raw: string): Promise<void> {
  invalidateStoredRecordCache();
  try {
    await writeStoredValue(storeKey(), raw, storageOptions());
  } finally {
    // A read that started while the write was in flight may have cached the old record.
    invalidateStoredRecordCache();
  }
}

async function deleteStoredRecord(): Promise<void> {
  invalidateStoredRecordCache();
  try {
    await deleteStoredValue(storeKey(), storageOptions());
  } finally {
    // A read that started while the delete was in flight may have cached the deleted record.
    invalidateStoredRecordCache();
  }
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
  invalidateStoredRecordCache();
  await deleteStoredValue(RETIRED_STAGING_STORE_KEY, storageOptions()).catch(() => undefined);
}

/**
 * Whether this device holds a stored grant: `true`/`false`, or `undefined` when the store or the
 * record could not be read. The iOS launch restore uses it to tell a signed-out device from one that
 * is signed in but has not written its identity hint yet; a read that proves nothing must never end
 * a Live Activity.
 */
export async function hasStoredMobileGrant(): Promise<boolean | undefined> {
  try {
    const result = await readStoredRecord(storeKey(), key =>
      readStoredValue(key, storageOptions())
    );
    if ('malformed' in result) {
      return undefined;
    }
    return result.record === null ? false : result.record.kind === 'grant';
  } catch {
    return undefined;
  }
}

async function readRecord(): Promise<StoredRecord | null> {
  const result = await readStoredRecord(storeKey(), key =>
    readStoredValueWithRetry(key, storageOptions())
  );
  if ('malformed' in result) {
    throw new MobileUtsError('stored_grant_invalid');
  }
  return result.record;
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
    await deleteStoredRecord();
    return true;
  }
  if (current === null || current.refreshToken !== refreshToken) {
    return false;
  }
  await deleteStoredRecord();
  return true;
}

/** Revokes the retired credential, then removes its record; `false` when a replacement owns it. */
async function clearRevokedRecord(refreshToken: string, key?: string): Promise<boolean> {
  await revokeRetiredCredential(refreshToken, key);
  return deleteRetiredRecord(refreshToken);
}

/**
 * Revokes a credential that is already durably staged for retirement without holding up local
 * teardown. The record deletion runs on the auth-transition queue so a replacement sign-in is
 * never removed.
 */
function scheduleRetiredCredentialCleanup(refreshToken: string, key?: string): void {
  void (async () => {
    try {
      await revokeRetiredCredential(refreshToken, key);
      await chainSave('auth-transition', () => deleteRetiredRecord(refreshToken));
    } catch {
      // The durable `revoking` record stays so a later launch or sign-in retries the cleanup.
    }
  })();
}

async function refresh(input: {
  key: string;
  refreshToken: string;
  scopes: readonly string[];
  organizationId?: string;
}) {
  const { key, refreshToken, scopes, organizationId } = input;
  const params = tokenSelection(scopes);
  params.set('grant_type', UTS_GRANT_TYPES.refreshToken);
  params.set('refresh_token', refreshToken);
  if (organizationId !== undefined) {
    params.set('org', organizationId);
  }
  const response = await requestUtsTokens(key, params);
  if (response.refresh_token !== undefined) {
    throw new MobileUtsError('invalid_response');
  }
  return readScopedTokens(response, scopes, organizationId ?? null);
}

function startupRestoreScopes(capabilities: StartupScopeCapabilities): string[] {
  const { supportedStartupScopes, unsupportedStartupScopes } = capabilities;
  if (unsupportedStartupScopes.has(PROFILE_SCOPE)) {
    return [PROFILE_SCOPE];
  }
  if (capabilities.startupBatchRefused) {
    return MOBILE_STARTUP_SCOPES.filter(
      candidate =>
        candidate === PROFILE_SCOPE ||
        (supportedStartupScopes.has(candidate) && !unsupportedStartupScopes.has(candidate))
    );
  }
  return MOBILE_STARTUP_SCOPES.filter(candidate => !unsupportedStartupScopes.has(candidate));
}

/**
 * Exchanges the startup scopes this grant is known to support. A multi-scope refusal
 * `invalid_scope` means an older grant lacks at least one newer startup scope: that refusal
 * retries profile alone, so the grant keeps working and is never retired for a scope it never
 * consented to. Supported/refused capabilities are remembered per grant so later renewals do not
 * repeat a doomed batch.
 */
async function refreshRestoreScopes(input: {
  key: string;
  refreshToken: string;
  capabilities: StartupScopeCapabilities;
}) {
  const { key, refreshToken, capabilities } = input;
  const scopes = startupRestoreScopes(capabilities);
  try {
    const result = await refresh({ key, refreshToken, scopes });
    for (const scope of scopes) {
      markStartupScopeSupported(capabilities, scope);
    }
    return result;
  } catch (error) {
    if (scopes.length > 1 && error instanceof MobileUtsError && error.code === 'invalid_scope') {
      capabilities.startupBatchRefused = true;
      capabilities.supportedStartupScopes.clear();
      capabilities.unsupportedStartupScopes.clear();
      try {
        const fallback = await refresh({ key, refreshToken, scopes: [PROFILE_SCOPE] });
        markStartupScopeSupported(capabilities, PROFILE_SCOPE);
        return fallback;
      } catch (fallbackError) {
        if (fallbackError instanceof MobileUtsError && fallbackError.code === 'invalid_scope') {
          markStartupScopeUnsupported(capabilities, PROFILE_SCOPE);
        }
        throw fallbackError;
      }
    }
    const onlyScope = scopes[0];
    if (
      onlyScope !== undefined &&
      error instanceof MobileUtsError &&
      error.code === 'invalid_scope'
    ) {
      markStartupScopeUnsupported(capabilities, onlyScope);
    }
    throw error;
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
  startupCapabilityCache.delete(record.refreshToken);
  await writeStoredRecord(
    JSON.stringify({
      kind: 'revoking',
      refreshToken: record.refreshToken,
      key: nativeWidgetKeySchema.safeParse(record.key).data,
    })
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

export type RestoreMobileGrantOptions = {
  /**
   * When a stored grant and the cached local identity hint are both present, publish the hint
   * immediately and let `warmMobileGrantTokens` refresh in the background instead of blocking
   * cold-start UI on a token-endpoint round trip.
   */
  readonly allowCachedIdentityHint?: boolean;
};

/** Restores the stored grant. Every caller holds the auth-transition queue. */
export async function restoreMobileGrant(
  epoch: number,
  isRestoreCurrent: () => boolean,
  options?: RestoreMobileGrantOptions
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
  if (options?.allowCachedIdentityHint === true) {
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
  const capabilities = startupCapabilitiesFor(refreshToken);
  try {
    /* The profile token is what restore needs. A batch refused `invalid_scope` for a newer
       startup scope retries with profile alone inside `refreshRestoreScopes`, so only a refused
       profile scope reaches the retirement below. */
    const { subject, tokens } = await refreshRestoreScopes({
      key,
      refreshToken,
      capabilities,
    });
    assertRestoreUnblocked(generation);
    await rememberGrantIdLocked(refreshToken, subject.grantId, record);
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
 * Refreshes the restored grant's startup tokens in the background. The provider publishes the
 * cached identity first and calls this so concurrent token reads join one exchange through
 * `awaitScopeToken`; a terminal grant refusal or a refused profile scope still retires the grant
 * and notifies the refusal handler. Background warming never rejects.
 */
export function warmMobileGrantTokens(epoch: number): Promise<void> {
  const owner = active;
  if (
    owner === undefined ||
    owner.epoch !== epoch ||
    !isCurrentAuthEpoch(epoch) ||
    isSignOutActive() ||
    !isProtectedDataAvailable()
  ) {
    return Promise.resolve();
  }
  const lockEpoch = lockGeneration;
  return (async () => {
    try {
      await awaitScopeToken(owner, PROFILE_SCOPE, {
        lockEpoch,
        allowSignOutTeardown: false,
      });
    } catch (error) {
      if (
        error instanceof MobileUtsError &&
        error.code === 'invalid_scope' &&
        active === owner &&
        isCurrentAuthEpoch(epoch) &&
        !isSignOutActive()
      ) {
        dropActiveMobileGrant();
        await retireRefusedRenewal(owner.session.refreshToken, owner.session.key).catch(
          () => undefined
        );
        try {
          await onGrantRefused?.(epoch);
        } catch {
          /* A failing refusal handler must not make background warming reject. */
        }
      }
      /* invalid_grant was already retired and reported by renewOwner; transient errors leave the
         grant for the next read. */
    }
  })();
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
    // A failed restore may have cached capabilities under the replaced grant's refresh token.
    if (previous.refreshToken !== session.refreshToken) {
      startupCapabilityCache.delete(previous.refreshToken);
    }
    await clearRevokedRecord(previous.refreshToken, previous.key);
  }
  const { key, refreshToken } = session;
  // An abandoned staged record only carries a revocation obligation.
  await writeStoredRecord(
    JSON.stringify({
      kind: 'revoking',
      refreshToken,
      key: nativeWidgetKeySchema.safeParse(key).data,
    })
  );
  assertSignInNotCancelled(signal);
  // The final native write cannot be interrupted. Once it starts, the auth
  // transition owns completion even if the form unmounts. A remount waits
  // for that transition before restoring the account.
  const grantId = session.subject.grantId;
  await writeStoredRecord(
    JSON.stringify({
      kind: 'grant',
      key,
      refreshToken,
      ...(grantId === '' ? {} : { grantId }),
    })
  );
}

/**
 * Writes the issuer's grant id into the stored record when it is missing or has moved. Every
 * caller holds the auth-transition queue: the provider's restore and the headless restore both run
 * inside it, so a sign-out ordered behind that step cannot be overwritten by this write.
 */
async function rememberGrantIdLocked(
  refreshToken: string,
  grantId: string,
  knownRecord?: Extract<z.infer<typeof recordSchema>, { kind: 'grant' }>
): Promise<void> {
  if (grantId === '') {
    return;
  }
  const record = knownRecord ?? (await readRecord().catch(() => null));
  if (record?.kind !== 'grant') {
    return;
  }
  if (record.refreshToken !== refreshToken) {
    return;
  }
  if (record.grantId === grantId) {
    return;
  }
  await writeStoredRecord(JSON.stringify({ ...record, grantId })).catch(() => undefined);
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
  const capabilities = startupCapabilitiesFor(session.refreshToken);
  for (const refreshToken of startupCapabilityCache.keys()) {
    if (refreshToken !== session.refreshToken) {
      startupCapabilityCache.delete(refreshToken);
    }
  }
  active = {
    session,
    epoch,
    renewals: new Map(),
    startupBatchRefused: capabilities.startupBatchRefused,
    supportedStartupScopes: new Set(capabilities.supportedStartupScopes),
    unsupportedStartupScopes: new Set(capabilities.unsupportedStartupScopes),
  };
}

/** Drops the in-memory grant without touching the durable record (for example, locked keychain). */
export function clearActiveMobileGrant(): void {
  dropActiveMobileGrant();
}

export type RetireMobileGrantOptions = {
  /**
   * Runs after local retirement is staged, while the held grant can still mint its cleanup
   * token, and before the grant is dropped and `onLocallyRetired` blanks the surfaces.
   */
  readonly onLocalRetireReady?: () => Promise<void>;
};

async function awaitLocalRetireReady(options: RetireMobileGrantOptions | undefined): Promise<void> {
  try {
    await options?.onLocalRetireReady?.();
  } catch {
    // Local retirement is already staged; optional teardown must not undo it.
  }
}

/**
 * Stages a durable `revoking` record for a grant still held in memory and attempts its
 * revocation. A failed revocation keeps the record so a later launch or sign-in retries it.
 */
async function retireHeldGrant(
  held: Active,
  onLocallyRetired?: () => void,
  options?: RetireMobileGrantOptions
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
    await writeStoredRecord(
      JSON.stringify({
        kind: 'revoking',
        refreshToken,
        key: nativeKey,
      })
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
  await awaitLocalRetireReady(options);
  dropActiveMobileGrant();
  onLocallyRetired?.();
  if (staged || superseded) {
    scheduleRetiredCredentialCleanup(refreshToken, key);
    return;
  }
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
    const outcome = await attemptRestage();
    if (outcome === 'retry') {
      // The first retry runs inline so a transient failure settles before sign-out returns;
      // later retries continue in the background rather than holding the caller indefinitely.
      void continueRestage(0);
    }
  }
}

/**
 * Retires the grant for a sign-out. `onLocallyRetired` runs exactly once, when this device can no
 * longer use the grant and before the remote revocation starts: everything the leaving account
 * shows outside the app goes blank there, so a slow network or a killed process cannot keep it.
 */
export async function retireMobileGrant(
  onLocallyRetired?: () => void,
  options?: RetireMobileGrantOptions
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
      await deleteStoredRecord();
      await awaitLocalRetireReady(options);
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
      await awaitLocalRetireReady(options);
      clearActiveMobileGrant();
      onLocallyRetired?.();
    }
    return;
  }
  await writeStoredRecord(
    JSON.stringify({
      kind: 'revoking',
      refreshToken,
      key: nativeWidgetKeySchema.safeParse(record?.key).data,
    })
  );
  await awaitLocalRetireReady(options);
  clearActiveMobileGrant();
  onLocallyRetired?.();
  // If the network is down, the durable retirement cannot restore the account.
  // The next sign-in retries revocation before it can replace this record.
  scheduleRetiredCredentialCleanup(refreshToken, record?.key);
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
 * startup scopes in one call, so their tokens lapse together; after a multi-scope refusal
 * `invalid_scope`, only scopes this grant is known to support are batched so an older grant does
 * not repeat a doomed batch or downgrade to N+1 per-scope renewals.
 */
function renewalScopes(owner: Active, scope: string, organizationId?: string): string[] {
  if (organizationId !== undefined || !MOBILE_STARTUP_SCOPE_SET.has(scope)) {
    return [scope];
  }
  if (!owner.startupBatchRefused) {
    return MOBILE_STARTUP_SCOPES.filter(
      candidate =>
        candidate === scope ||
        (!owner.unsupportedStartupScopes.has(candidate) &&
          !owner.renewals.has(candidate) &&
          !isTokenFresh(owner.session.tokens.get(candidate)))
    );
  }
  if (!owner.supportedStartupScopes.has(scope)) {
    return [scope];
  }
  return MOBILE_STARTUP_SCOPES.filter(
    candidate =>
      candidate === scope ||
      (owner.supportedStartupScopes.has(candidate) &&
        !owner.unsupportedStartupScopes.has(candidate) &&
        !owner.renewals.has(candidate) &&
        !isTokenFresh(owner.session.tokens.get(candidate)))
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
  allowSignOutTeardown: boolean;
  organizationId?: string;
}): Promise<Map<string, ScopedToken> | null> {
  const { owner, scope, scopes, allowSignOutTeardown, organizationId } = input;
  const { session, epoch } = owner;
  const lockEpoch = lockGeneration;
  try {
    const { subject, tokens } = await refresh({
      key: session.key,
      refreshToken: session.refreshToken,
      scopes,
      organizationId,
    });
    if (lockedSince(lockEpoch)) {
      throw new ProtectedDataUnavailableError();
    }
    if (
      active !== owner ||
      !isCurrentAuthEpoch(epoch) ||
      (isSignOutActive() && !allowSignOutTeardown)
    ) {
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
      if (!(allowSignOutTeardown && isSignOutActive())) {
        await rememberGrantId(session.refreshToken, subject.grantId);
        if (lockedSince(lockEpoch)) {
          throw new ProtectedDataUnavailableError();
        }
        if (active !== owner || !isCurrentAuthEpoch(epoch) || isSignOutActive()) {
          throw new MobileUtsError('superseded');
        }
      }
      session.subject = subject;
    }
    for (const [renewedScope, renewed] of tokens) {
      session.tokens.set(tokenSlotKey(renewedScope, organizationId), renewed);
    }
    if (organizationId === undefined) {
      for (const renewedScope of scopes) {
        markStartupScopeSupported(owner, renewedScope);
      }
      rememberStartupCapabilities(owner);
    }
    return tokens;
  } catch (error) {
    if (lockedSince(lockEpoch)) {
      throw new ProtectedDataUnavailableError();
    }
    const ownerStillCurrent =
      active === owner &&
      isCurrentAuthEpoch(epoch) &&
      !(isSignOutActive() && !allowSignOutTeardown);
    if (scopes.length > 1 && error instanceof MobileUtsError && error.code === 'invalid_scope') {
      if (ownerStillCurrent) {
        owner.startupBatchRefused = true;
        owner.supportedStartupScopes.clear();
        owner.unsupportedStartupScopes.clear();
        rememberStartupCapabilities(owner);
      }
      return null;
    }
    if (
      scopes.length === 1 &&
      organizationId === undefined &&
      error instanceof MobileUtsError &&
      error.code === 'invalid_scope'
    ) {
      const refusedScope = scopes[0];
      if (refusedScope !== undefined && ownerStillCurrent) {
        markStartupScopeUnsupported(owner, refusedScope);
        rememberStartupCapabilities(owner);
      }
    }
    /* A scope or organization refusal (`invalid_scope`, `access_denied`, `interaction_required`)
      applies to that call alone — a batch refusal already returned null so every waiter retries
      its own scope — and clearing the session would sign the account out over an optional
      permission or one organization's policy. Only a grant the issuer no longer honours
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
  allowSignOutTeardown: boolean;
  organizationId?: string;
}): Promise<Map<string, ScopedToken> | null> {
  const { owner, scope, allowSignOutTeardown, organizationId } = input;
  const scopes = renewalScopes(owner, scope, organizationId);
  const renewal: Renewal = {
    promise: renewOwner({ owner, scope, scopes, allowSignOutTeardown, organizationId }),
    allowSignOutTeardown,
  };
  /* Registered before the first await: a concurrent read of any scope in the batch — the
     requested one included — joins this exchange instead of starting a second one. Every waiter
     holds the same promise. */
  for (const renewedScope of scopes) {
    owner.renewals.set(tokenSlotKey(renewedScope, organizationId), renewal);
  }
  try {
    return await renewal.promise;
  } finally {
    /* Identity-guarded: a finishing batch must not delete a sibling's single-scope renewal
       that replaced its entry while the batch was settling. */
    for (const renewedScope of scopes) {
      const slot = tokenSlotKey(renewedScope, organizationId);
      if (owner.renewals.get(slot) === renewal) {
        owner.renewals.delete(slot);
      }
    }
  }
}

async function awaitScopeToken(
  owner: Active,
  scope: string,
  options: {
    readonly lockEpoch: number;
    readonly allowSignOutTeardown: boolean;
    readonly organizationId?: string;
  }
): Promise<string> {
  const { lockEpoch, allowSignOutTeardown, organizationId } = options;
  const slot = tokenSlotKey(scope, organizationId);
  const cached = owner.session.tokens.get(slot);
  if (isTokenFresh(cached)) {
    return cached.value;
  }
  const existing = owner.renewals.get(slot);
  /* A renewal started before the sign-out fence captured no teardown allowance and will reject
     when it lands; a teardown read starts its own exchange instead of joining that failure. */
  const teardownRead = allowSignOutTeardown && isSignOutActive();
  const usableExisting =
    existing !== undefined && (!teardownRead || existing.allowSignOutTeardown) ? existing : null;
  const tokens = await (usableExisting !== null
    ? usableExisting.promise
    : renewAccess({ owner, scope, allowSignOutTeardown, organizationId }));
  if (lockedSince(lockEpoch)) {
    throw new ProtectedDataUnavailableError();
  }
  if (
    active !== owner ||
    !isCurrentAuthEpoch(owner.epoch) ||
    (isSignOutActive() && !allowSignOutTeardown)
  ) {
    throw new MobileUtsError('resource_not_available');
  }
  if (tokens !== null) {
    return requestedToken(tokens, scope);
  }
  /* A multi-scope startup batch was refused `invalid_scope` and latched `startupBatchRefused`:
     every waiter (originator and joined siblings alike) exits the batch cleanly and runs or
     joins an independent single-scope renewal for its own scope (or returns an already-fresh
     token if another caller just renewed it). */
  if (existing !== undefined && owner.renewals.get(slot) === existing) {
    owner.renewals.delete(slot);
  }
  return awaitScopeToken(owner, scope, options);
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

/** A token for one scope from the primary grant, optionally bound to one organization. */
// eslint-disable-next-line max-params -- keeps the existing (scope, origin, epoch) signature and extends it with options
export async function mobileAccessToken(
  scope: string,
  origin: string,
  epoch: number,
  options?: MobileAccessTokenOptions
): Promise<string> {
  const { environment } = mobileUtsConfig();
  if (!isProtectedDataAvailable()) {
    throw new ProtectedDataUnavailableError();
  }
  const lockEpoch = lockGeneration;
  const allowSignOutTeardown = options?.allowSignOutTeardown === true;
  let organizationId: string | undefined = undefined;
  if (options?.organizationId !== undefined) {
    if (allowSignOutTeardown) {
      throw new MobileUtsError('invalid_request');
    }
    const parsedOrg = canonicalOrganizationIdSchema.safeParse(options.organizationId);
    if (!parsedOrg.success) {
      throw new MobileUtsError('invalid_request');
    }
    organizationId = parsedOrg.data;
  }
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
    (isSignOutActive() && !allowSignOutTeardown) ||
    mobileScopeOrigins(environment).get(scope) !== origin
  ) {
    throw new MobileUtsError('resource_not_available');
  }
  const cached = owner.session.tokens.get(tokenSlotKey(scope, organizationId));
  if (isTokenFresh(cached)) {
    return cached.value;
  }
  return awaitScopeToken(owner, scope, { lockEpoch, allowSignOutTeardown, organizationId });
}
