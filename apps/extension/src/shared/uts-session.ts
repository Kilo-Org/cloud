/* eslint-disable max-lines, promise/avoid-new, promise/no-multiple-resolved -- one session module owns commit, refresh, batched per-scope mint and sign-out; each token caller needs a guard-settled promise for its own abort signal */
import { UTS_MAX_TOKENS_PER_CALL } from '@kilocode/uts-contracts';
import type { UtsTarget } from './uts-target';
import {
  authorize,
  generateDeviceKey,
  mintTokens,
  readProfile,
  revokeGrant,
  UtsAuthError,
} from './uts-auth-wire';
import type { AccessToken, UtsAuthFailure } from './uts-auth-wire';
import type { ExtensionUtsScope } from './uts-scopes';
import { EXTENSION_UTS_SCOPES } from './uts-scopes';
import { readSession, sessionChanges, utsSessionStore, writeSession } from './uts-session-store';
import type { StoredUtsSession } from './uts-session-store';
import type { AccountGrant } from './uts-session-store-shared';

/*
 * The product scopes an admitted grant must reach, including every scope the sidepanel reads on
 * mount. Sign-in and the stored-grant check mint only these, so an older opt-in grant that cannot
 * reach them is refused at admission and asks for a new grant instead of mounting a broken panel.
 * One mint carries at most eight scopes; every other receiver's token is minted on demand.
 */
export const UTS_CHECK_IN_SCOPES = [
  EXTENSION_UTS_SCOPES.cloudAgentHistoryHydrate,
  EXTENSION_UTS_SCOPES.cloudAgentRead,
  EXTENSION_UTS_SCOPES.gatewayInference,
  EXTENSION_UTS_SCOPES.modelPreferencesRead,
  EXTENSION_UTS_SCOPES.organizationsRead,
  EXTENSION_UTS_SCOPES.profileRead,
] as const;

export type UtsSessionStatus =
  | { kind: 'signedOut'; reason?: UtsAuthFailure }
  | { email: string; grantId: string; kind: 'signedIn'; recheckAt: number; subject: string }
  | { kind: 'unavailable'; canSignOut: boolean; storage?: 'unreadable' }
  | { grantId: string | null; kind: 'revocationPending' };

/** The confirmed account a credential belongs to; a caller from another grant is stale. */
export type UtsAccount = AccountGrant;

/*
 * One access token per scope, cached until shortly before its expiry. Tokens are bearer
 * credentials for one receiver each, so the cache is keyed by environment and scope; a sign-in,
 * sign-out or an `invalid_grant` refresh drops the whole environment.
 */
interface CachedToken extends AccessToken {
  readonly grantId: string;
  readonly subject: string;
}

interface BatchWaiter {
  isPending(): boolean;
  reject(error: unknown): void;
  resolve(token: string): void;
  readonly scope: ExtensionUtsScope;
}

interface ScopeMint {
  readonly epoch: string;
  readonly epochKey: string;
  readonly key: string;
  readonly scope: ExtensionUtsScope;
  readonly waiters: Set<BatchWaiter>;
}

const VERIFIED_SESSION_TTL_MS = 30_000;
const VERIFIED_SESSION_MAX_ENTRIES = 4;

interface VerifiedSession {
  readonly account: UtsAccount;
  readonly keys: CryptoKeyPair;
  readonly refreshToken: string;
  readonly verifiedAt: number;
}

const accessTokens = new Map<string, CachedToken>();
const verifiedSessions = new Map<string, VerifiedSession>();
const verifiedSessionSubscriptions = new Set<string>();
const cacheEpochs = new Map<string, number>();
const grantCacheEpochs = new Map<string, number>();
const activeGrantChecks = new Map<string, number>();
const activeScopeMints = new Set<ScopeMint>();
const cacheKey = (target: UtsTarget, scope: ExtensionUtsScope): string =>
  `${target.environment}\n${scope}`;
const grantCacheEpochKey = (environment: UtsTarget['environment'], expected: UtsAccount): string =>
  `${environment}\n${expected.grantId}\n${expected.subject}`;

function cacheEpoch(environment: UtsTarget['environment'], expected: UtsAccount): string {
  const environmentEpoch = cacheEpochs.get(environment) ?? 0;
  const expectedEpoch = grantCacheEpochs.get(grantCacheEpochKey(environment, expected)) ?? 0;
  return `${environmentEpoch}:${expectedEpoch}`;
}

function subscribeSessionChanges(environment: UtsTarget['environment']): void {
  if (verifiedSessionSubscriptions.has(environment)) {
    return;
  }
  verifiedSessionSubscriptions.add(environment);
  sessionChanges(environment).addEventListener('message', () => {
    clearAccessTokens(environment);
  });
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- a service worker has no document to observe visibility.
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      clearVerifiedSession(environment);
    });
  }
}

function clearVerifiedSession(environment: UtsTarget['environment'], expected?: UtsAccount): void {
  const cached = verifiedSessions.get(environment);
  if (cached === undefined) {
    return;
  }
  if (
    expected !== undefined &&
    (cached.account.grantId !== expected.grantId || cached.account.subject !== expected.subject)
  ) {
    return;
  }
  verifiedSessions.delete(environment);
}

function cacheVerifiedSession(
  environment: UtsTarget['environment'],
  record: Extract<StoredUtsSession, { kind: 'active' }>
): void {
  if (record.keys === undefined) {
    clearVerifiedSession(environment);
    return;
  }
  subscribeSessionChanges(environment);
  verifiedSessions.delete(environment);
  verifiedSessions.set(environment, {
    account: { grantId: record.account.grantId, subject: record.account.subject },
    keys: record.keys,
    refreshToken: record.refreshToken,
    verifiedAt: Date.now(),
  });
  while (verifiedSessions.size > VERIFIED_SESSION_MAX_ENTRIES) {
    const oldest = verifiedSessions.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    verifiedSessions.delete(oldest);
  }
}

function liveVerifiedSession(
  environment: UtsTarget['environment'],
  expected: UtsAccount
): VerifiedSession | undefined {
  const cached = verifiedSessions.get(environment);
  if (cached === undefined) {
    return undefined;
  }
  if (Date.now() - cached.verifiedAt >= VERIFIED_SESSION_TTL_MS) {
    verifiedSessions.delete(environment);
    return undefined;
  }
  if (cached.account.grantId !== expected.grantId || cached.account.subject !== expected.subject) {
    return undefined;
  }
  return cached;
}

function rememberStoredSession(
  environment: UtsTarget['environment'],
  record: StoredUtsSession | undefined,
  environmentEpochUnchanged: boolean
): void {
  if (!environmentEpochUnchanged) {
    return;
  }
  if (record !== undefined && record.kind === 'active') {
    cacheVerifiedSession(environment, record);
  } else {
    clearVerifiedSession(environment);
  }
}

function clearAccessTokens(environment: UtsTarget['environment']): void {
  const prefix = `${environment}\n`;
  cacheEpochs.set(environment, (cacheEpochs.get(environment) ?? 0) + 1);
  verifiedSessions.delete(environment);
  for (const key of grantCacheEpochs.keys()) {
    if (key.startsWith(prefix)) {
      grantCacheEpochs.delete(key);
    }
  }
  for (const key of accessTokens.keys()) {
    if (key.startsWith(prefix)) {
      accessTokens.delete(key);
    }
  }
}

function pruneGrantCacheEpoch(epochKey: string): void {
  if (!grantCacheEpochs.has(epochKey)) {
    return;
  }
  if (activeGrantChecks.has(epochKey)) {
    return;
  }
  for (const entry of activeScopeMints) {
    if (entry.epochKey === epochKey) {
      return;
    }
  }
  for (const [tokenKey, cached] of accessTokens) {
    const environment = tokenKey.slice(0, tokenKey.indexOf('\n'));
    if (`${environment}\n${cached.grantId}\n${cached.subject}` === epochKey) {
      return;
    }
  }
  grantCacheEpochs.delete(epochKey);
}

function holdGrantEpoch(epochKey: string): () => void {
  activeGrantChecks.set(epochKey, (activeGrantChecks.get(epochKey) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    const remaining = (activeGrantChecks.get(epochKey) ?? 0) - 1;
    if (remaining > 0) {
      activeGrantChecks.set(epochKey, remaining);
    } else {
      activeGrantChecks.delete(epochKey);
    }
    pruneGrantCacheEpoch(epochKey);
  };
}

function clearGrantAccessTokens(environment: UtsTarget['environment'], expected: UtsAccount): void {
  const key = grantCacheEpochKey(environment, expected);
  grantCacheEpochs.set(key, (grantCacheEpochs.get(key) ?? 0) + 1);
  clearVerifiedSession(environment, expected);
  for (const [tokenKey, cached] of accessTokens) {
    if (
      tokenKey.startsWith(`${environment}\n`) &&
      cached.grantId === expected.grantId &&
      cached.subject === expected.subject
    ) {
      accessTokens.delete(tokenKey);
    }
  }
  pruneGrantCacheEpoch(key);
}

/** The stored session, or the credential store's own refusal. */
type StoredSessionRead =
  | {
      ok: true;
      record: StoredUtsSession | undefined;
      epoch: string;
      release?: () => void;
    }
  | { ok: false };

/**
 * The stored session, or `unreadable` when the credential store itself rejects the read. A
 * rejected or malformed store is recoverable: the panel retries, or resets it. The cache epoch
 * is captured in the same locked read so a later clear cannot race the snapshot.
 */
async function readStoredSession(target: UtsTarget): Promise<StoredSessionRead> {
  const { environment } = target;
  const environmentEpoch = cacheEpochs.get(environment) ?? 0;
  try {
    const record = await readSession(environment);
    rememberStoredSession(
      environment,
      record,
      (cacheEpochs.get(environment) ?? 0) === environmentEpoch
    );
    if (record !== undefined && record.kind === 'active') {
      const epoch = cacheEpoch(environment, record.account);
      // Register the epoch holder before the locked read returns so a clear cannot prune the
      // Incremented epoch before this snapshot is compared or committed.
      const release = holdGrantEpoch(grantCacheEpochKey(environment, record.account));
      return { epoch, ok: true, record, release };
    }
    return { epoch: '', ok: true, record };
  } catch {
    clearVerifiedSession(environment);
    return { ok: false };
  }
}

function readCurrentStoredSession(target: UtsTarget): Promise<StoredSessionRead> {
  return navigator.locks.request(utsSessionStore(target.environment), { mode: 'shared' }, () =>
    readStoredSession(target)
  );
}

function isActiveAccount(record: StoredUtsSession | undefined, expected: UtsAccount): boolean {
  return (
    record !== undefined &&
    record.kind === 'active' &&
    record.account.grantId === expected.grantId &&
    record.account.subject === expected.subject
  );
}

type ExpireStoredGrantResult =
  | { kind: 'expired' }
  | { kind: 'changed'; read: Extract<StoredSessionRead, { ok: true }> };

function expireStoredGrant(
  target: UtsTarget,
  expected: UtsAccount
): Promise<ExpireStoredGrantResult> {
  return navigator.locks.request(utsSessionStore(target.environment), async () => {
    const latest = await readStoredSession(target);
    if (!latest.ok) {
      clearGrantAccessTokens(target.environment, expected);
      return { kind: 'expired' as const };
    }
    if (!isActiveAccount(latest.record, expected)) {
      return { kind: 'changed' as const, read: latest };
    }
    latest.release?.();
    clearAccessTokens(target.environment);
    try {
      await writeSession(target.environment);
    } catch {
      // The stored grant is already refused; its caller still gets the expiry answer.
    }
    return { kind: 'expired' as const };
  });
}

/**
 * The check-in decision for a stored-record snapshot: network work runs outside the session lock,
 * and the stored grant is re-validated under the lock before `signedIn` is returned, so a
 * concurrent sign-out or replacement cannot leave a stale signed-in answer.
 */
async function checkStoredSession(
  target: UtsTarget,
  read: StoredSessionRead
): Promise<UtsSessionStatus> {
  if (!read.ok) {
    return { canSignOut: false, kind: 'unavailable', storage: 'unreadable' };
  }
  const current = read.record;
  if (current === undefined) {
    return { kind: 'signedOut' };
  }
  if (current.kind === 'revoking') {
    return { grantId: current.grantId ?? null, kind: 'revocationPending' };
  }
  const { keys } = current;
  if (keys === undefined) {
    read.release?.();
    return { canSignOut: true, kind: 'unavailable' };
  }
  const expected = { grantId: current.account.grantId, subject: current.account.subject };
  const { epoch } = read;
  try {
    const minted = await mintTokens(target, keys, {
      fields: { grant_type: 'refresh_token', refresh_token: current.refreshToken },
      scopes: UTS_CHECK_IN_SCOPES,
    });
    if (
      minted.account.grantId !== expected.grantId ||
      minted.account.subject !== expected.subject
    ) {
      throw new UtsAuthError('issuer');
    }
    const profile = minted.tokens.get(EXTENSION_UTS_SCOPES.profileRead);
    if (profile === undefined) {
      throw new UtsAuthError('issuer');
    }
    const email = await readProfile(target, profile.token, expected, {
      keys,
      tokenType: profile.tokenType,
    });
    const recheckAt = profile.expiresAt;
    const latest = await readCurrentStoredSession(target);
    if (!latest.ok) {
      return { canSignOut: false, kind: 'unavailable', storage: 'unreadable' };
    }
    if (!isActiveAccount(latest.record, expected)) {
      return await checkStoredSession(target, latest);
    }
    latest.release?.();
    if (cacheEpoch(target.environment, expected) === epoch) {
      for (const [scope, token] of minted.tokens) {
        accessTokens.set(cacheKey(target, scope), {
          ...token,
          grantId: expected.grantId,
          subject: expected.subject,
        });
      }
    }
    return {
      email,
      grantId: expected.grantId,
      kind: 'signedIn',
      recheckAt,
      subject: expected.subject,
    };
  } catch (error) {
    const expired = error instanceof UtsAuthError && error.reason === 'expired';
    const latest = await readCurrentStoredSession(target);
    if (!latest.ok) {
      if (expired) {
        const expiredRead = await expireStoredGrant(target, expected);
        if (expiredRead.kind === 'changed') {
          return await checkStoredSession(target, expiredRead.read);
        }
        return { kind: 'signedOut', reason: 'expired' };
      }
      return { canSignOut: false, kind: 'unavailable', storage: 'unreadable' };
    }
    if (!isActiveAccount(latest.record, expected)) {
      return await checkStoredSession(target, latest);
    }
    latest.release?.();
    if (expired) {
      const expiredRead = await expireStoredGrant(target, expected);
      if (expiredRead.kind === 'changed') {
        return await checkStoredSession(target, expiredRead.read);
      }
      return { kind: 'signedOut', reason: 'expired' };
    }
    return { canSignOut: true, kind: 'unavailable' };
  } finally {
    if (read.ok) {
      read.release?.();
    }
  }
}

export async function checkUtsSession(
  target: UtsTarget,
  signal: AbortSignal
): Promise<UtsSessionStatus> {
  const read = await navigator.locks.request(
    utsSessionStore(target.environment),
    { mode: 'shared', signal },
    () => readStoredSession(target)
  );
  return checkStoredSession(target, read);
}

export async function signInUts(
  target: UtsTarget,
  identity: Parameters<typeof authorize>[1],
  signal: AbortSignal
): Promise<UtsSessionStatus> {
  const store = utsSessionStore(target.environment);
  const initial = await navigator.locks.request(store, { signal }, async () => {
    clearAccessTokens(target.environment);
    const read = await readStoredSession(target);
    if (!read.ok) {
      return { kind: 'unreadable' as const };
    }
    if (read.record !== undefined) {
      return { kind: 'stored' as const, read };
    }
    return { kind: 'empty' as const };
  });
  if (initial.kind === 'unreadable') {
    return {
      canSignOut: false,
      kind: 'unavailable',
      storage: 'unreadable',
    } satisfies UtsSessionStatus;
  }
  if (initial.kind === 'stored') {
    return checkStoredSession(target, initial.read);
  }
  signal.throwIfAborted();
  try {
    const keys = await generateDeviceKey();
    const code = await authorize(target, identity, keys, signal);
    signal.throwIfAborted();
    // Let the bounded exchange finish so we can revoke a grant the issuer already created.
    const minted = await mintTokens(target, keys, {
      fields: { grant_type: 'authorization_code', ...code },
      scopes: UTS_CHECK_IN_SCOPES,
    });
    const { account, refreshToken } = minted;
    if (refreshToken === undefined) {
      throw new UtsAuthError('issuer');
    }
    const commit = await navigator.locks.request(store, async () => {
      const read = await readStoredSession(target);
      if (!read.ok) {
        return { kind: 'unreadable' as const };
      }
      if (read.record !== undefined) {
        read.release?.();
        return { kind: 'existing' as const };
      }
      if (signal.aborted) {
        return { kind: 'aborted' as const };
      }
      try {
        await writeSession(
          target.environment,
          { account, keys, kind: 'active', refreshToken },
          signal
        );
      } catch {
        return { kind: 'writeFailed' as const };
      }
      // Invalidate any in-flight mint that started before this grant won, then warm its cache.
      clearAccessTokens(target.environment);
      cacheVerifiedSession(target.environment, { account, keys, kind: 'active', refreshToken });
      for (const [scope, token] of minted.tokens) {
        accessTokens.set(cacheKey(target, scope), {
          ...token,
          grantId: account.grantId,
          subject: account.subject,
        });
      }
      return { kind: 'committed' as const };
    });
    if (commit.kind === 'existing') {
      try {
        await revokeGrant(target, refreshToken);
      } catch {
        // Best effort: the record that already landed remains the winner.
      }
      const read = await navigator.locks.request(store, { mode: 'shared' }, () =>
        readStoredSession(target)
      );
      return await checkStoredSession(target, read);
    }
    if (commit.kind === 'unreadable') {
      try {
        await revokeGrant(target, refreshToken);
      } catch {
        // Nothing durable can be written to an unreadable store.
      }
      return { canSignOut: false, kind: 'unavailable', storage: 'unreadable' };
    }
    if (commit.kind === 'aborted' || commit.kind === 'writeFailed') {
      try {
        await revokeGrant(target, refreshToken);
      } catch {
        const persisted = await navigator.locks.request(store, async () => {
          const read = await readStoredSession(target);
          if (!read.ok || read.record !== undefined) {
            if (read.ok) {
              read.release?.();
            }
            return false;
          }
          try {
            await writeSession(target.environment, {
              grantId: null,
              kind: 'revoking',
              refreshToken,
            });
            return true;
          } catch {
            return false;
          }
        });
        if (persisted) {
          return { grantId: null, kind: 'revocationPending' };
        }
        if (signal.aborted) {
          return { kind: 'signedOut' };
        }
        throw new UtsAuthError('issuer');
      }
      if (signal.aborted) {
        return { kind: 'signedOut' };
      }
      throw new UtsAuthError('issuer');
    }
    const profile = minted.tokens.get(EXTENSION_UTS_SCOPES.profileRead);
    if (profile === undefined) {
      throw new UtsAuthError('issuer');
    }
    try {
      const email = await readProfile(target, profile.token, account, {
        keys,
        tokenType: profile.tokenType,
      });
      const latest = await readCurrentStoredSession(target);
      if (!latest.ok) {
        return { canSignOut: false, kind: 'unavailable', storage: 'unreadable' };
      }
      const expected = { grantId: account.grantId, subject: account.subject };
      if (!isActiveAccount(latest.record, expected)) {
        return await checkStoredSession(target, latest);
      }
      latest.release?.();
      return {
        email,
        grantId: account.grantId,
        kind: 'signedIn',
        recheckAt: profile.expiresAt,
        subject: account.subject,
      };
    } catch {
      const latest = await readCurrentStoredSession(target);
      if (!latest.ok) {
        return { canSignOut: false, kind: 'unavailable', storage: 'unreadable' };
      }
      const expected = { grantId: account.grantId, subject: account.subject };
      if (!isActiveAccount(latest.record, expected)) {
        return await checkStoredSession(target, latest);
      }
      latest.release?.();
      return { canSignOut: true, kind: 'unavailable' };
    }
  } catch (error) {
    return { kind: 'signedOut', reason: error instanceof UtsAuthError ? error.reason : 'issuer' };
  }
}

interface PendingBatch {
  claimed: boolean;
  readonly controller: AbortController;
  readonly expected: UtsAccount;
  readonly key: string;
  readonly target: UtsTarget;
  readonly waiters: Set<BatchWaiter>;
}

const pendingBatches = new Map<string, PendingBatch>();
const inFlightScopeMints = new Map<string, ScopeMint>();
const batchKey = (target: UtsTarget, account: UtsAccount): string =>
  `${target.environment}\n${target.issuer}\n${account.grantId}\n${account.subject}`;
const scopeMintKey = (target: UtsTarget, account: UtsAccount, scope: ExtensionUtsScope): string =>
  `${batchKey(target, account)}\n${scope}`;

function liveAccessToken(
  target: UtsTarget,
  expected: UtsAccount,
  scope: ExtensionUtsScope
): string | undefined {
  const cached = accessTokens.get(cacheKey(target, scope));
  return cached !== undefined &&
    cached.grantId === expected.grantId &&
    cached.subject === expected.subject &&
    cached.expiresAt - Date.now() > 60_000
    ? cached.token
    : undefined;
}

interface BatchPlan {
  readonly epoch: string;
  readonly expected: UtsAccount;
  readonly keys: CryptoKeyPair;
  readonly missing: ScopeMint[];
  readonly refreshToken: string;
  readonly target: UtsTarget;
}

async function readClaimSession(target: UtsTarget): Promise<StoredUtsSession | undefined> {
  const { environment } = target;
  const environmentEpoch = cacheEpochs.get(environment) ?? 0;
  try {
    const record = await readSession(environment);
    rememberStoredSession(
      environment,
      record,
      (cacheEpochs.get(environment) ?? 0) === environmentEpoch
    );
    return record;
  } catch (error) {
    clearVerifiedSession(environment);
    throw error;
  }
}

async function readClaimCredentials(
  target: UtsTarget,
  batch: PendingBatch
): Promise<Pick<VerifiedSession, 'keys' | 'refreshToken'> | undefined> {
  const { expected } = batch;
  const current = await readClaimSession(target);
  if (
    current === undefined ||
    current.kind !== 'active' ||
    current.keys === undefined ||
    current.account.grantId !== expected.grantId ||
    current.account.subject !== expected.subject
  ) {
    clearGrantAccessTokens(target.environment, expected);
    const expired = new UtsAuthError('expired');
    for (const waiter of batch.waiters) {
      waiter.reject(expired);
    }
    return undefined;
  }
  const { keys, refreshToken } = current;
  return { keys, refreshToken };
}

async function claimBatch(batch: PendingBatch): Promise<BatchPlan | undefined> {
  const { expected, target } = batch;
  batch.claimed = true;
  if (pendingBatches.get(batch.key) === batch) {
    pendingBatches.delete(batch.key);
  }
  const verified = liveVerifiedSession(target.environment, expected);
  const credentials = verified ?? (await readClaimCredentials(target, batch));
  if (credentials === undefined) {
    return undefined;
  }
  const { keys, refreshToken } = credentials;
  const epoch = cacheEpoch(target.environment, expected);
  const epochKey = grantCacheEpochKey(target.environment, expected);
  const missing: ScopeMint[] = [];
  for (const waiter of batch.waiters) {
    const cached = liveAccessToken(target, expected, waiter.scope);
    if (cached === undefined) {
      const key = scopeMintKey(target, expected, waiter.scope);
      const inFlight = inFlightScopeMints.get(key);
      if (inFlight === undefined || inFlight.epoch !== epoch) {
        const entry: ScopeMint = {
          epoch,
          epochKey,
          key,
          scope: waiter.scope,
          waiters: new Set([waiter]),
        };
        activeScopeMints.add(entry);
        inFlightScopeMints.set(key, entry);
        missing.push(entry);
      } else {
        inFlight.waiters.add(waiter);
      }
    } else {
      waiter.resolve(cached);
    }
  }
  return {
    epoch,
    expected,
    keys,
    missing,
    refreshToken,
    target,
  };
}

function releaseScopeMint(entry: ScopeMint): void {
  if (!activeScopeMints.delete(entry)) {
    return;
  }
  if (inFlightScopeMints.get(entry.key) === entry) {
    inFlightScopeMints.delete(entry.key);
  }
  pruneGrantCacheEpoch(entry.epochKey);
}

function releaseScopeMints(entries: readonly ScopeMint[]): void {
  for (const entry of entries) {
    releaseScopeMint(entry);
  }
}

function rejectScopeMints(entries: readonly ScopeMint[], error: unknown): void {
  for (const entry of entries) {
    for (const waiter of entry.waiters) {
      waiter.reject(error);
    }
  }
}

function failScopeMints(entries: readonly ScopeMint[], error: unknown): void {
  releaseScopeMints(entries);
  rejectScopeMints(entries, error);
}

async function mintBatch(plan: BatchPlan): Promise<void> {
  const { epoch, expected, keys, missing, refreshToken, target } = plan;
  for (let start = 0; start < missing.length; start += UTS_MAX_TOKENS_PER_CALL) {
    const remaining = missing.slice(start);
    const chunk = remaining.slice(0, UTS_MAX_TOKENS_PER_CALL);
    if (!remaining.some(entry => [...entry.waiters].some(waiter => waiter.isPending()))) {
      releaseScopeMints(remaining);
      return;
    }
    if (cacheEpoch(target.environment, expected) !== epoch) {
      failScopeMints(remaining, new UtsAuthError('expired'));
      return;
    }
    // eslint-disable-next-line no-await-in-loop -- chunks run in order so a failure only rejects the remaining waiters.
    const minted = await mintTokens(target, keys, {
      fields: { grant_type: 'refresh_token', refresh_token: refreshToken },
      scopes: chunk.map(entry => entry.scope),
    });
    if (
      minted.account.grantId !== expected.grantId ||
      minted.account.subject !== expected.subject
    ) {
      throw new UtsAuthError('issuer');
    }
    // eslint-disable-next-line no-await-in-loop -- each chunk commits before the next mint request.
    const issued = await navigator.locks.request(
      utsSessionStore(target.environment),
      { mode: 'shared' },
      async () => {
        const latest = await readStoredSession(target);
        try {
          if (!latest.ok) {
            throw new UtsAuthError('issuer');
          }
          if (
            !isActiveAccount(latest.record, expected) ||
            cacheEpoch(target.environment, expected) !== epoch
          ) {
            return;
          }
          const tokens: { entry: ScopeMint; token: AccessToken }[] = [];
          for (const entry of chunk) {
            const token = minted.tokens.get(entry.scope);
            if (token === undefined) {
              throw new UtsAuthError('issuer');
            }
            accessTokens.set(cacheKey(target, entry.scope), {
              ...token,
              grantId: expected.grantId,
              subject: expected.subject,
            });
            tokens.push({ entry, token });
          }
          return tokens;
        } finally {
          if (latest.ok) {
            latest.release?.();
          }
        }
      }
    );
    if (issued === undefined) {
      failScopeMints(remaining, new UtsAuthError('expired'));
      return;
    }
    for (const { entry, token } of issued) {
      for (const waiter of entry.waiters) {
        waiter.resolve(token.token);
      }
      releaseScopeMint(entry);
    }
  }
}

async function startBatch(batch: PendingBatch): Promise<void> {
  let plan: BatchPlan | null = null;
  try {
    plan =
      (await navigator.locks.request(
        utsSessionStore(batch.target.environment),
        { mode: 'shared', signal: batch.controller.signal },
        () => claimBatch(batch)
      )) ?? null;
    if (plan !== null) {
      await mintBatch(plan);
    }
  } catch (error) {
    if (pendingBatches.get(batch.key) === batch) {
      pendingBatches.delete(batch.key);
    }
    if (plan !== null) {
      releaseScopeMints(plan.missing);
    }
    if (error instanceof UtsAuthError && error.reason === 'expired') {
      try {
        const expired = await expireStoredGrant(batch.target, batch.expected);
        if (expired.kind === 'changed') {
          expired.read.release?.();
        }
      } catch {
        // The stored grant is already refused; its caller still gets the expiry answer.
      }
    }
    if (plan === null) {
      for (const waiter of batch.waiters) {
        waiter.reject(error);
      }
    } else {
      rejectScopeMints(plan.missing, error);
    }
  }
}

/**
 * A live access token for one scope: the cached one while it has more than a minute left,
 * otherwise a fresh mint from the stored grant. Concurrent callers share queued session reads,
 * in-flight per-scope mints, and mint requests of at most `UTS_MAX_TOKENS_PER_CALL` scopes.
 */
export function utsAccessToken(
  target: UtsTarget,
  scope: ExtensionUtsScope,
  { account: expected, signal }: { account: UtsAccount; signal: AbortSignal }
): Promise<string> {
  if (signal.aborted) {
    // eslint-disable-next-line typescript/prefer-promise-reject-errors -- propagate the AbortSignal's exact abort reason.
    return Promise.reject(signal.reason);
  }
  if (liveVerifiedSession(target.environment, expected) !== undefined) {
    const cached = liveAccessToken(target, expected, scope);
    if (cached !== undefined) {
      return Promise.resolve(cached);
    }
  }
  return new Promise<string>((resolve, reject) => {
    const key = batchKey(target, expected);
    let batch = pendingBatches.get(key);
    let created = false;
    if (batch === undefined) {
      batch = {
        claimed: false,
        controller: new AbortController(),
        expected,
        key,
        target,
        waiters: new Set(),
      };
      pendingBatches.set(key, batch);
      created = true;
    }
    const activeBatch = batch;
    let settled = false;
    const waiter: BatchWaiter = {
      isPending() {
        return !settled;
      },
      reject(error) {
        if (settled) {
          return;
        }
        settled = true;
        signal.removeEventListener('abort', onAbort);
        activeBatch.waiters.delete(waiter);
        // eslint-disable-next-line typescript/prefer-promise-reject-errors -- propagate the caller's exact abort reason or auth error.
        reject(error);
      },
      resolve(token) {
        if (settled) {
          return;
        }
        settled = true;
        signal.removeEventListener('abort', onAbort);
        activeBatch.waiters.delete(waiter);
        resolve(token);
      },
      scope,
    };
    function onAbort(): void {
      if (settled) {
        return;
      }
      // eslint-disable-next-line typescript/prefer-promise-reject-errors -- propagate the AbortSignal's exact abort reason.
      waiter.reject(signal.reason);
      if (!activeBatch.claimed && activeBatch.waiters.size === 0) {
        if (pendingBatches.get(key) === activeBatch) {
          pendingBatches.delete(key);
        }
        activeBatch.controller.abort(signal.reason);
      }
    }
    signal.addEventListener('abort', onAbort, { once: true });
    activeBatch.waiters.add(waiter);
    if (created) {
      void startBatch(activeBatch);
    }
  });
}

const signOutLockName = (environment: string): string =>
  `kilo-uts-sign-out-revocation-${environment}`;

/* Revokes only the grant this transition signed out; `null` never touches an active grant. */
export async function signOutUts(
  target: UtsTarget,
  expectedGrantId: string | null
): Promise<UtsSessionStatus> {
  const store = utsSessionStore(target.environment);
  const transition = await navigator.locks.request(store, async () => {
    const current = await readSession(target.environment);
    if (current === undefined) {
      clearAccessTokens(target.environment);
      return { kind: 'done' as const, status: { kind: 'signedOut' } as const };
    }
    if (current.kind === 'active' && current.account.grantId !== expectedGrantId) {
      // Unspecified or replaced: only this grant's own transition may revoke it.
      return { kind: 'done' as const, status: { kind: 'signedOut' } as const };
    }
    clearAccessTokens(target.environment);
    const grantId = current.kind === 'active' ? current.account.grantId : (current.grantId ?? null);
    if (current.kind === 'active') {
      // Stop local use before contacting UTS. Keep only the data needed for an idempotent retry.
      await writeSession(target.environment, {
        grantId,
        kind: 'revoking',
        refreshToken: current.refreshToken,
      });
    }
    return {
      grantId,
      kind: 'revoke' as const,
      refreshToken: current.refreshToken,
    };
  });
  if (transition.kind === 'done') {
    return transition.status;
  }
  /*
   * One remote sign-out per environment is serialized across documents by its own Web Lock. The
   * session is re-read inside that lock: a completed revocation left no matching record and sends
   * no second `/revoke`, while a failed revocation leaves its revoking record for one retry.
   */
  return navigator.locks.request(signOutLockName(target.environment), async () => {
    const stillRevoking = await navigator.locks.request(store, async () => {
      const current = await readSession(target.environment);
      return (
        current !== undefined &&
        current.kind === 'revoking' &&
        current.refreshToken === transition.refreshToken
      );
    });
    if (!stillRevoking) {
      return { kind: 'signedOut' } as const;
    }
    try {
      await revokeGrant(target, transition.refreshToken);
      await navigator.locks.request(store, async () => {
        const current = await readSession(target.environment);
        if (
          current !== undefined &&
          current.kind === 'revoking' &&
          current.refreshToken === transition.refreshToken
        ) {
          await writeSession(target.environment);
        }
      });
      return { kind: 'signedOut' } as const;
    } catch {
      return { grantId: transition.grantId, kind: 'revocationPending' } as const;
    }
  });
}
