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
import { readSession, utsSessionStore, writeSession } from './uts-session-store';
import type { StoredUtsSession } from './uts-session-store';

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
    return { kind: 'signedOut' };
  }
  if (current.kind === 'revoking') {
    return { grantId: current.grantId ?? null, kind: 'revocationPending' };
  }
  const { keys } = current;
  if (keys === undefined) {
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
      clearAccessTokens(target.environment);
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

interface BatchWaiter {
  reject(error: unknown): void;
  resolve(token: string): void;
  readonly scope: ExtensionUtsScope;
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
const batchKey = (target: UtsTarget, account: UtsAccount): string =>
  `${target.environment}\n${target.issuer}\n${account.grantId}\n${account.subject}`;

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

async function runBatch(batch: PendingBatch): Promise<void> {
  const { expected, target } = batch;
  batch.claimed = true;
  if (pendingBatches.get(batch.key) === batch) {
    pendingBatches.delete(batch.key);
  }
  try {
    const current = await readSession(target.environment);
    const keys = current === undefined || current.kind !== 'active' ? undefined : current.keys;
    if (
      current === undefined ||
      current.kind !== 'active' ||
      keys === undefined ||
      current.account.grantId !== expected.grantId ||
      current.account.subject !== expected.subject
    ) {
      clearAccessTokens(target.environment);
      const expired = new UtsAuthError('expired');
      for (const waiter of batch.waiters) {
        waiter.reject(expired);
      }
      return;
    }
    /*
     * The stored record is read before the cache answers: another document can end the grant, so
     * a cached bearer is only returned while the grant it belongs to is still the active one.
     */
    const missing = new Map<ExtensionUtsScope, BatchWaiter[]>();
    for (const waiter of batch.waiters) {
      const cached = liveAccessToken(target, expected, waiter.scope);
      if (cached === undefined) {
        const waiters = missing.get(waiter.scope) ?? [];
        waiters.push(waiter);
        missing.set(waiter.scope, waiters);
      } else {
        waiter.resolve(cached);
      }
    }
    const scopes = [...missing.keys()];
    for (let start = 0; start < scopes.length; start += UTS_MAX_TOKENS_PER_CALL) {
      if (batch.waiters.size === 0) {
        return;
      }
      const chunk = scopes.slice(start, start + UTS_MAX_TOKENS_PER_CALL);
      // eslint-disable-next-line no-await-in-loop -- chunks run in order so a failure only rejects the remaining waiters.
      const minted = await mintTokens(target, keys, {
        fields: { grant_type: 'refresh_token', refresh_token: current.refreshToken },
        scopes: chunk,
      });
      if (
        minted.account.grantId !== expected.grantId ||
        minted.account.subject !== expected.subject
      ) {
        throw new UtsAuthError('issuer');
      }
      for (const scope of chunk) {
        const token = minted.tokens.get(scope);
        if (token === undefined) {
          throw new UtsAuthError('issuer');
        }
        accessTokens.set(cacheKey(target, scope), {
          ...token,
          grantId: expected.grantId,
          subject: expected.subject,
        });
        for (const waiter of missing.get(scope) ?? []) {
          waiter.resolve(token.token);
        }
      }
    }
  } catch (error) {
    if (error instanceof UtsAuthError && error.reason === 'expired') {
      clearAccessTokens(target.environment);
      try {
        await writeSession(target.environment);
      } catch {
        // The stored grant is already refused; its caller still gets the expiry answer.
      }
    }
    for (const waiter of batch.waiters) {
      waiter.reject(error);
    }
  }
}

async function startBatch(batch: PendingBatch): Promise<void> {
  try {
    await navigator.locks.request(
      utsSessionStore(batch.target.environment),
      { signal: batch.controller.signal },
      () => runBatch(batch)
    );
  } catch (error) {
    if (pendingBatches.get(batch.key) === batch) {
      pendingBatches.delete(batch.key);
    }
    for (const waiter of batch.waiters) {
      waiter.reject(error);
    }
  }
}

/**
 * A live access token for one scope: the cached one while it has more than a minute left,
 * otherwise a fresh mint from the stored grant. Concurrent callers for the same account share one
 * session lock acquisition and one stored-session read, and their uncached scopes are deduplicated
 * into mint requests of at most `UTS_MAX_TOKENS_PER_CALL`.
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
