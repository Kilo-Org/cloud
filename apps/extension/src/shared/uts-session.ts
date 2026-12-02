import type { UtsTarget } from './uts-target';
import {
  authorize,
  generateDeviceKey,
  mintProfileToken,
  readProfile,
  revokeGrant,
  UtsAuthError,
} from './uts-auth-wire';
import type { UtsAuthFailure } from './uts-auth-wire';
import { readSession, utsSessionStore, writeSession } from './uts-session-store';

export type UtsSessionStatus =
  | { kind: 'signedOut'; reason?: UtsAuthFailure }
  | { kind: 'signedIn'; email: string; recheckAt: number }
  | { kind: 'unavailable'; canSignOut: boolean }
  | { kind: 'revocationPending' };

async function checkStoredSession(target: UtsTarget): Promise<UtsSessionStatus> {
  const current = await readSession(target.environment);
  if (current === undefined) {
    return { kind: 'signedOut' };
  }
  if (current.kind === 'revoking') {
    return { kind: 'revocationPending' };
  }
  if (current.keys === undefined) {
    return { canSignOut: true, kind: 'unavailable' };
  }
  try {
    const token = await mintProfileToken(target, current.keys, {
      grant_type: 'refresh_token',
      refresh_token: current.refreshToken,
    });
    if (
      token.account.grantId !== current.account.grantId ||
      token.account.subject !== current.account.subject
    ) {
      throw new UtsAuthError('issuer');
    }
    return {
      email: await readProfile(target, token.accessToken, current.account),
      kind: 'signedIn',
      recheckAt: token.expiresAt,
    };
  } catch (error) {
    if (error instanceof UtsAuthError && error.reason === 'expired') {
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
    if ((await readSession(target.environment)) !== undefined) {
      return checkStoredSession(target);
    }
    signal.throwIfAborted();
    try {
      const keys = await generateDeviceKey();
      const code = await authorize(target, identity, keys, signal);
      signal.throwIfAborted();
      // Let the bounded exchange finish so we can revoke a grant the issuer already created.
      const { account, accessToken, refreshToken, expiresAt } = await mintProfileToken(
        target,
        keys,
        { grant_type: 'authorization_code', ...code }
      );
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
          await writeSession(target.environment, { kind: 'revoking', refreshToken });
          return { kind: 'revocationPending' };
        }
        if (signal.aborted) {
          return { kind: 'signedOut' };
        }
        throw new UtsAuthError('issuer');
      }
      try {
        return {
          email: await readProfile(target, accessToken, account),
          kind: 'signedIn',
          recheckAt: expiresAt,
        };
      } catch {
        return { canSignOut: true, kind: 'unavailable' };
      }
    } catch (error) {
      return { kind: 'signedOut', reason: error instanceof UtsAuthError ? error.reason : 'issuer' };
    }
  });
}

export function signOutUts(target: UtsTarget): Promise<UtsSessionStatus> {
  return navigator.locks.request(utsSessionStore(target.environment), async () => {
    const current = await readSession(target.environment);
    if (current === undefined) {
      return { kind: 'signedOut' };
    }
    if (current.kind === 'active') {
      // Stop local use before contacting UTS. Keep only the data needed for an idempotent retry.
      await writeSession(target.environment, {
        kind: 'revoking',
        refreshToken: current.refreshToken,
      });
    }
    try {
      await revokeGrant(target, current.refreshToken);
      await writeSession(target.environment);
      return { kind: 'signedOut' };
    } catch {
      return { kind: 'revocationPending' };
    }
  });
}
