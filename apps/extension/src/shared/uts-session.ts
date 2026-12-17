/* eslint-disable max-lines -- one session module owns commit, refresh, per-scope mint and sign-out */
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
import { readSession, utsSessionStore, writeSession } from './uts-session-store';
import type { StoredUtsSession } from './uts-session-store';

/*
 * The product scopes an admitted grant must reach. Sign-in and the stored-grant check mint only
 * these, so an older opt-in grant that cannot reach the history hydration or Cloud Agent scope is
 * refused at admission and asks for a new grant instead of mounting a broken panel. One mint
 * carries at most eight scopes; every other receiver's token is minted on demand.
 */
export const UTS_CHECK_IN_SCOPES = [
  EXTENSION_UTS_SCOPES.cloudAgentHistoryHydrate,
  EXTENSION_UTS_SCOPES.cloudAgentRead,
  EXTENSION_UTS_SCOPES.profileRead,
] as const;

export type UtsSessionStatus =
  | { kind: 'signedOut'; reason?: UtsAuthFailure }
  | { email: string; grantId: string; kind: 'signedIn'; recheckAt: number; subject: string }
  | { kind: 'unavailable'; canSignOut: boolean; storage?: 'unreadable' }
  | { grantId: string | null; kind: 'revocationPending' };

/** The confirmed account a credential belongs to; a caller from another grant is stale. */
export interface UtsAccount {
  readonly grantId: string;
  readonly subject: string;
}

/*
 * One access token per scope, cached until shortly before its expiry. Tokens are bearer
 * credentials for one receiver each, so the cache is keyed by environment and scope; a sign-in,
 * sign-out or an `invalid_grant` refresh drops the whole environment.
 */
interface CachedToken extends AccessToken {
  readonly grantId: string;
  readonly subject: string;
}
const accessTokens = new Map<string, CachedToken>();
const invalidations = new Map<UtsTarget['environment'], number>();
const inFlightMints = new Map<string, Promise<string>>();
const cacheKey = (target: UtsTarget, scope: ExtensionUtsScope): string =>
  `${target.environment}\n${scope}`;
const invalidationEpoch = (environment: UtsTarget['environment']): number =>
  invalidations.get(environment) ?? 0;

function clearAccessTokens(environment: UtsTarget['environment']): void {
  invalidations.set(environment, invalidationEpoch(environment) + 1);
  for (const key of accessTokens.keys()) {
    if (key.startsWith(`${environment}\n`)) {
      accessTokens.delete(key);
    }
  }
}

/** The stored session, or the credential store's own refusal. */
type StoredSessionRead = { ok: true; record: StoredUtsSession | undefined } | { ok: false };

/**
 * The stored session, or `unreadable` when the credential store itself rejects the read. A
 * rejected or malformed store is recoverable: the panel retries, or resets it.
 */
async function readStoredSession(target: UtsTarget): Promise<StoredSessionRead> {
  try {
    return { ok: true, record: await readSession(target.environment) };
  } catch {
    return { ok: false };
  }
}

/**
 * The stored session is the source of truth for the grant a bearer belongs to. A cache write is
 * only valid while that same grant is still active and no sign-in or sign-out has intervened.
 */
// eslint-disable-next-line max-params -- the target, expected account, epoch, token batch and verification flag are distinct inputs.
async function cacheMintedTokens(
  target: UtsTarget,
  expected: UtsAccount,
  epoch: number,
  tokens: Iterable<readonly [ExtensionUtsScope, AccessToken]>,
  verified = false
): Promise<void> {
  if (invalidationEpoch(target.environment) !== epoch) {
    return;
  }
  if (!verified) {
    const read = await readStoredSession(target);
    if (
      invalidationEpoch(target.environment) !== epoch ||
      !read.ok ||
      read.record === undefined ||
      read.record.kind !== 'active' ||
      read.record.account.grantId !== expected.grantId ||
      read.record.account.subject !== expected.subject
    ) {
      return;
    }
  }
  for (const [scope, token] of tokens) {
    accessTokens.set(cacheKey(target, scope), {
      ...token,
      grantId: expected.grantId,
      subject: expected.subject,
    });
  }
}

function matchesAccount(account: UtsAccount, expected: UtsAccount): boolean {
  return account.grantId === expected.grantId && account.subject === expected.subject;
}

function isActiveGrant(record: StoredUtsSession | undefined, expected: UtsAccount): boolean {
  return (
    record !== undefined && record.kind === 'active' && matchesAccount(record.account, expected)
  );
}

async function isStoredGrantActive(target: UtsTarget, expected: UtsAccount): Promise<boolean> {
  const read = await readStoredSession(target);
  return read.ok && isActiveGrant(read.record, expected);
}

function evictOtherGrants(environment: UtsTarget['environment'], account: UtsAccount): void {
  for (const [key, token] of accessTokens) {
    if (
      key.startsWith(`${environment}\n`) &&
      (token.grantId !== account.grantId || token.subject !== account.subject)
    ) {
      accessTokens.delete(key);
    }
  }
}

/**
 * Clears an expired grant only if it is still the active stored grant. Compare-and-delete under
 * the session lock keeps a stale refresh failure from deleting a newer grant or a revocation.
 */
async function clearExpiredSession(target: UtsTarget, expected: UtsAccount): Promise<void> {
  await navigator.locks.request(utsSessionStore(target.environment), async () => {
    const read = await readStoredSession(target);
    if (read.ok && isActiveGrant(read.record, expected)) {
      clearAccessTokens(target.environment);
      await writeSession(target.environment);
    }
  });
}

function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new Error('Aborted');
}

async function awaitMint(mint: Promise<string>, signal: AbortSignal): Promise<string> {
  if (signal.aborted) {
    throw abortReason(signal);
  }
  const aborted = Promise.withResolvers<never>();
  const abort = () => {
    aborted.reject(abortReason(signal));
  };
  signal.addEventListener('abort', abort, { once: true });
  try {
    return await Promise.race([mint, aborted.promise]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

function startMint(key: string, create: () => Promise<string>): Promise<string> {
  const existing = inFlightMints.get(key);
  if (existing !== undefined) {
    return existing;
  }
  const mint = create();
  inFlightMints.set(key, mint);
  const clear = () => {
    if (inFlightMints.get(key) === mint) {
      inFlightMints.delete(key);
    }
  };
  void (async () => {
    try {
      await mint;
    } catch {
      // Callers observe the mint's own rejection; this branch only clears the single-flight entry.
    } finally {
      clear();
    }
  })();
  return mint;
}

/**
 * Re-derives the status from the store after a concurrent transition invalidated an in-flight
 * check: an ended or replaced grant must not be reported as the signed-in grant that started it.
 */
async function currentStoredStatus(
  target: UtsTarget,
  lockHeld: boolean
): Promise<UtsSessionStatus> {
  const read = await readStoredSession(target);
  if (!read.ok) {
    return { canSignOut: false, kind: 'unavailable', storage: 'unreadable' };
  }
  const { record } = read;
  if (record === undefined) {
    return { kind: 'signedOut' };
  }
  if (record.kind === 'revoking') {
    return { grantId: record.grantId ?? null, kind: 'revocationPending' };
  }
  return checkStoredSession(target, read, lockHeld);
}

/**
 * The check-in decision for the session no other transition may change: the caller already holds
 * the session lock, so the record read under it is handed in instead of read again.
 */
async function checkStoredSession(
  target: UtsTarget,
  stored?: StoredSessionRead,
  lockHeld = false
): Promise<UtsSessionStatus> {
  const read = stored ?? (await readStoredSession(target));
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
    return { canSignOut: true, kind: 'unavailable' };
  }
  const epoch = invalidationEpoch(target.environment);
  try {
    const minted = await mintTokens(target, keys, {
      fields: { grant_type: 'refresh_token', refresh_token: current.refreshToken },
      scopes: UTS_CHECK_IN_SCOPES,
    });
    if (
      minted.account.grantId !== current.account.grantId ||
      minted.account.subject !== current.account.subject
    ) {
      throw new UtsAuthError('issuer');
    }
    await cacheMintedTokens(target, current.account, epoch, minted.tokens, lockHeld);
    const currentGrant = async () =>
      lockHeld ||
      (invalidationEpoch(target.environment) === epoch &&
        (await isStoredGrantActive(target, current.account)));
    if (!(await currentGrant())) {
      return await currentStoredStatus(target, lockHeld);
    }
    const profile = minted.tokens.get('kilo-api:profile.read');
    if (profile === undefined) {
      throw new UtsAuthError('issuer');
    }
    const email = await readProfile(target, profile.token, current.account);
    if (!(await currentGrant())) {
      return await currentStoredStatus(target, lockHeld);
    }
    return {
      email,
      grantId: current.account.grantId,
      kind: 'signedIn',
      recheckAt: profile.expiresAt,
      subject: current.account.subject,
    };
  } catch (error) {
    if (error instanceof UtsAuthError && error.reason === 'expired') {
      if (lockHeld) {
        clearAccessTokens(target.environment);
        await writeSession(target.environment);
        return { kind: 'signedOut', reason: 'expired' };
      }
      await clearExpiredSession(target, current.account);
      const after = await readStoredSession(target);
      if (
        after.ok &&
        after.record !== undefined &&
        after.record.kind === 'active' &&
        !matchesAccount(after.record.account, current.account)
      ) {
        return checkStoredSession(target, after);
      }
      if (after.ok && after.record?.kind === 'revoking') {
        return { grantId: after.record.grantId ?? null, kind: 'revocationPending' };
      }
      return { kind: 'signedOut', reason: 'expired' };
    }
    return { canSignOut: true, kind: 'unavailable' };
  }
}

export function checkUtsSession(target: UtsTarget, signal: AbortSignal): Promise<UtsSessionStatus> {
  if (signal.aborted) {
    return Promise.reject(abortReason(signal));
  }
  return checkStoredSession(target);
}

export function signInUts(
  target: UtsTarget,
  identity: Parameters<typeof authorize>[1],
  signal: AbortSignal
): Promise<UtsSessionStatus> {
  const store = utsSessionStore(target.environment);
  return navigator.locks.request(store, { signal }, async () => {
    clearAccessTokens(target.environment);
    const read = await readStoredSession(target);
    if (!read.ok) {
      return {
        canSignOut: false,
        kind: 'unavailable',
        storage: 'unreadable',
      } satisfies UtsSessionStatus;
    }
    if (read.record !== undefined) {
      return checkStoredSession(target, read, true);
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
      try {
        signal.throwIfAborted();
        await writeSession(
          target.environment,
          { account, keys, kind: 'active', refreshToken },
          signal
        );
      } catch {
        // We still hold the same lock and started with an empty slot. Nothing newer can be here.
        try {
          await revokeGrant(target, refreshToken);
        } catch {
          await writeSession(target.environment, { grantId: null, kind: 'revoking', refreshToken });
          return { grantId: null, kind: 'revocationPending' };
        }
        if (signal.aborted) {
          return { kind: 'signedOut' };
        }
        throw new UtsAuthError('issuer');
      }
      for (const [scope, token] of minted.tokens) {
        accessTokens.set(cacheKey(target, scope), {
          ...token,
          grantId: account.grantId,
          subject: account.subject,
        });
      }
      const profile = minted.tokens.get('kilo-api:profile.read');
      if (profile === undefined) {
        throw new UtsAuthError('issuer');
      }
      try {
        return {
          email: await readProfile(target, profile.token, account),
          grantId: account.grantId,
          kind: 'signedIn',
          recheckAt: profile.expiresAt,
          subject: account.subject,
        };
      } catch {
        return { canSignOut: true, kind: 'unavailable' };
      }
    } catch (error) {
      return { kind: 'signedOut', reason: error instanceof UtsAuthError ? error.reason : 'issuer' };
    }
  });
}

// eslint-disable-next-line max-params -- the target, scope, expected account, keys, refresh token and epoch are distinct inputs.
async function mintAccessToken(
  target: UtsTarget,
  scope: ExtensionUtsScope,
  expected: UtsAccount,
  keys: CryptoKeyPair,
  refreshToken: string,
  epoch: number
): Promise<string> {
  const minted = await mintTokens(target, keys, {
    fields: { grant_type: 'refresh_token', refresh_token: refreshToken },
    scopes: [scope],
  }).catch(async (error: unknown) => {
    if (error instanceof UtsAuthError && error.reason === 'expired') {
      await clearExpiredSession(target, expected);
    }
    throw error;
  });
  if (minted.account.grantId !== expected.grantId || minted.account.subject !== expected.subject) {
    throw new UtsAuthError('issuer');
  }
  const token = minted.tokens.get(scope);
  if (token === undefined) {
    throw new UtsAuthError('issuer');
  }
  await cacheMintedTokens(target, expected, epoch, [[scope, token] as const]);
  return token.token;
}

/**
 * A live access token for one scope: the cached one while it has more than a minute left,
 * otherwise a fresh mint from the stored grant. Concurrent callers share an in-flight mint for
 * the same account and scope, while each caller's abort signal only ends its own wait.
 */
export async function utsAccessToken(
  target: UtsTarget,
  scope: ExtensionUtsScope,
  { account: expected, signal }: { account: UtsAccount; signal: AbortSignal }
): Promise<string> {
  const live = (): string | undefined => {
    const cached = accessTokens.get(cacheKey(target, scope));
    return cached !== undefined &&
      cached.grantId === expected.grantId &&
      cached.subject === expected.subject &&
      cached.expiresAt - Date.now() > 60_000
      ? cached.token
      : undefined;
  };
  signal.throwIfAborted();
  const current = await readSession(target.environment);
  signal.throwIfAborted();
  if (current === undefined || current.kind !== 'active' || current.keys === undefined) {
    clearAccessTokens(target.environment);
    throw new UtsAuthError('expired');
  }
  const { keys } = current;
  if (!matchesAccount(current.account, expected)) {
    evictOtherGrants(target.environment, current.account);
    throw new UtsAuthError('expired');
  }
  /*
   * The stored record is read before the cache answers: another document can end the grant, so
   * a cached bearer is only returned while the grant it belongs to is still the active one.
   */
  const cached = live();
  if (cached !== undefined) {
    return cached;
  }
  const epoch = invalidationEpoch(target.environment);
  const key = `${cacheKey(target, scope)}\n${expected.grantId}\n${expected.subject}`;
  const mint = startMint(key, () =>
    mintAccessToken(target, scope, expected, keys, current.refreshToken, epoch)
  );
  return awaitMint(mint, signal);
}

/* Revokes only the grant this transition signed out; `null` never touches an active grant. */
export function signOutUts(
  target: UtsTarget,
  expectedGrantId: string | null
): Promise<UtsSessionStatus> {
  return navigator.locks.request(utsSessionStore(target.environment), async () => {
    clearAccessTokens(target.environment);
    const current = await readSession(target.environment);
    if (current === undefined) {
      return { kind: 'signedOut' };
    }
    if (current.kind === 'active' && current.account.grantId !== expectedGrantId) {
      // Unspecified or replaced: only this grant's own transition may revoke it.
      return { kind: 'signedOut' };
    }
    const grantId = current.kind === 'active' ? current.account.grantId : (current.grantId ?? null);
    if (current.kind === 'active') {
      // Stop local use before contacting UTS. Keep only the data needed for an idempotent retry.
      await writeSession(target.environment, {
        grantId,
        kind: 'revoking',
        refreshToken: current.refreshToken,
      });
    }
    try {
      await revokeGrant(target, current.refreshToken);
      await writeSession(target.environment);
      return { kind: 'signedOut' };
    } catch {
      return { grantId, kind: 'revocationPending' };
    }
  });
}
