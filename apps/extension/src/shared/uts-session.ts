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
import {
  onSessionChange,
  readSession,
  sessionChanges,
  utsSessionStore,
  writeSession,
} from './uts-session-store';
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
const cacheKey = (target: UtsTarget, scope: ExtensionUtsScope): string =>
  `${target.environment}\n${scope}`;

function clearAccessTokens(environment: UtsTarget['environment']): void {
  for (const key of accessTokens.keys()) {
    if (key.startsWith(`${environment}\n`)) {
      accessTokens.delete(key);
    }
  }
}

/*
 * The verified active grant per environment: `readSession` opens IndexedDB and validates the record
 * with Zod and CryptoKey checks, so a live grant is kept briefly in memory. Cross-document writes
 * arrive through the BroadcastChannel, same-document writes through `onSessionChange`, and local
 * transitions invalidate explicitly. Entries are bounded, expire, and are isolated per environment.
 */
interface CachedGrant {
  readonly grantId: string;
  readonly keys: CryptoKeyPair;
  readonly refreshToken: string;
  readonly subject: string;
  readonly verifiedUntil: number;
}
const GRANT_CACHE_MAX = 4;
const GRANT_CACHE_TTL_MS = 30_000;
const grants = new Map<UtsTarget['environment'], CachedGrant>();
const invalidationVersions = new Map<UtsTarget['environment'], number>();
const subscribedEnvironments = new Set<UtsTarget['environment']>();

function invalidateEnvironment(environment: UtsTarget['environment']): void {
  invalidationVersions.set(environment, (invalidationVersions.get(environment) ?? 0) + 1);
  grants.delete(environment);
  clearAccessTokens(environment);
}

function subscribeToSessionChanges(environment: UtsTarget['environment']): void {
  if (subscribedEnvironments.has(environment)) {
    return;
  }
  subscribedEnvironments.add(environment);
  sessionChanges(environment).addEventListener('message', () => {
    invalidateEnvironment(environment);
  });
  onSessionChange(environment, () => {
    invalidateEnvironment(environment);
  });
}

function cacheGrant(environment: UtsTarget['environment'], grant: CachedGrant): void {
  subscribeToSessionChanges(environment);
  grants.delete(environment);
  grants.set(environment, grant);
  if (grants.size > GRANT_CACHE_MAX) {
    const oldest = grants.keys().next().value;
    if (oldest !== undefined) {
      grants.delete(oldest);
    }
  }
}

function liveGrant(target: UtsTarget, expected: UtsAccount): CachedGrant | undefined {
  const cached = grants.get(target.environment);
  if (cached === undefined) {
    return undefined;
  }
  if (
    cached.verifiedUntil > Date.now() &&
    cached.grantId === expected.grantId &&
    cached.subject === expected.subject
  ) {
    return cached;
  }
  grants.delete(target.environment);
  return undefined;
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
 * The check-in decision for the session no other transition may change: the caller already holds
 * the session lock, so the record read under it is handed in instead of read again.
 */
async function checkStoredSession(
  target: UtsTarget,
  stored?: StoredSessionRead
): Promise<UtsSessionStatus> {
  const read = stored ?? (await readStoredSession(target));
  if (!read.ok) {
    return { canSignOut: false, kind: 'unavailable', storage: 'unreadable' };
  }
  const current = read.record;
  if (current === undefined) {
    invalidateEnvironment(target.environment);
    return { kind: 'signedOut' };
  }
  if (current.kind === 'revoking') {
    invalidateEnvironment(target.environment);
    return { grantId: current.grantId ?? null, kind: 'revocationPending' };
  }
  const { keys } = current;
  if (keys === undefined) {
    invalidateEnvironment(target.environment);
    return { canSignOut: true, kind: 'unavailable' };
  }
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
    for (const [scope, token] of minted.tokens) {
      accessTokens.set(cacheKey(target, scope), {
        ...token,
        grantId: current.account.grantId,
        subject: current.account.subject,
      });
    }
    const profile = minted.tokens.get('kilo-api:profile.read');
    if (profile === undefined) {
      throw new UtsAuthError('issuer');
    }
    return {
      email: await readProfile(target, profile.token, current.account),
      grantId: current.account.grantId,
      kind: 'signedIn',
      recheckAt: profile.expiresAt,
      subject: current.account.subject,
    };
  } catch (error) {
    if (error instanceof UtsAuthError && error.reason === 'expired') {
      invalidateEnvironment(target.environment);
      await writeSession(target.environment);
      return { kind: 'signedOut', reason: 'expired' };
    }
    return { canSignOut: true, kind: 'unavailable' };
  }
}

export function checkUtsSession(target: UtsTarget, signal: AbortSignal): Promise<UtsSessionStatus> {
  return navigator.locks.request(utsSessionStore(target.environment), { signal }, () =>
    checkStoredSession(target)
  );
}

export function signInUts(
  target: UtsTarget,
  identity: Parameters<typeof authorize>[1],
  signal: AbortSignal
): Promise<UtsSessionStatus> {
  const store = utsSessionStore(target.environment);
  return navigator.locks.request(store, { signal }, async () => {
    invalidateEnvironment(target.environment);
    const read = await readStoredSession(target);
    if (!read.ok) {
      return {
        canSignOut: false,
        kind: 'unavailable',
        storage: 'unreadable',
      } satisfies UtsSessionStatus;
    }
    if (read.record !== undefined) {
      return checkStoredSession(target, read);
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

/**
 * A live access token for one scope: the cached one while it has more than a minute left,
 * otherwise a fresh mint from the stored grant. Concurrent callers share the session lock, so at
 * most one mint runs per account.
 */
export function utsAccessToken(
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
  return navigator.locks.request(utsSessionStore(target.environment), { signal }, async () => {
    const environment = target.environment;
    /*
     * Subscribe before reading so a write on a cold cache cannot land between the read starting
     * and cacheGrant registering the listeners.
     */
    subscribeToSessionChanges(environment);
    let grant = liveGrant(target, expected);
    if (grant === undefined) {
      const version = invalidationVersions.get(environment) ?? 0;
      const current = await readSession(environment);
      const keys = current === undefined || current.kind !== 'active' ? undefined : current.keys;
      if (
        current === undefined ||
        current.kind !== 'active' ||
        keys === undefined ||
        current.account.grantId !== expected.grantId ||
        current.account.subject !== expected.subject
      ) {
        invalidateEnvironment(environment);
        throw new UtsAuthError('expired');
      }
      grant = {
        grantId: current.account.grantId,
        keys,
        refreshToken: current.refreshToken,
        subject: current.account.subject,
        verifiedUntil: Date.now() + GRANT_CACHE_TTL_MS,
      };
      /*
       * A write that raced with the read bumps the version; caching this grant would resurrect
       * the replaced session, so the read result serves only this call.
       */
      if ((invalidationVersions.get(environment) ?? 0) === version) {
        cacheGrant(environment, grant);
      }
    }
    const cached = live();
    if (cached !== undefined) {
      return cached;
    }
    const minted = await mintTokens(target, grant.keys, {
      fields: { grant_type: 'refresh_token', refresh_token: grant.refreshToken },
      scopes: [scope],
    }).catch(async (error: unknown) => {
      if (error instanceof UtsAuthError && error.reason === 'expired') {
        invalidateEnvironment(environment);
        await writeSession(environment);
      }
      throw error;
    });
    if (
      minted.account.grantId !== expected.grantId ||
      minted.account.subject !== expected.subject
    ) {
      invalidateEnvironment(environment);
      throw new UtsAuthError('issuer');
    }
    const token = minted.tokens.get(scope);
    if (token === undefined) {
      throw new UtsAuthError('issuer');
    }
    accessTokens.set(cacheKey(target, scope), {
      ...token,
      grantId: expected.grantId,
      subject: expected.subject,
    });
    return token.token;
  });
}

/* Revokes only the grant this transition signed out; `null` never touches an active grant. */
export function signOutUts(
  target: UtsTarget,
  expectedGrantId: string | null
): Promise<UtsSessionStatus> {
  return navigator.locks.request(utsSessionStore(target.environment), async () => {
    invalidateEnvironment(target.environment);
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
