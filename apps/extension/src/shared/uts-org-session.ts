import type { UtsTarget } from './uts-target';
import { authorize, generateDeviceKey, mintTokens, UtsAuthError } from './uts-auth-wire';
import type { UtsAuthFailure } from './uts-auth-wire';
import type { ExtensionUtsScope } from './uts-scopes';
import { EXTENSION_ORG_AGENT_SCOPES } from './uts-scopes';
import { readOrgSession, utsOrgSessionStore, writeOrgSession } from './uts-org-session-store';
import type { UtsAccount } from './uts-session';

export type UtsOrgSessionStatus =
  | {
      grantId: string;
      kind: 'signedIn';
      organizationId: string;
      recheckAt: number;
      subject: string;
    }
  | { kind: 'signedOut'; reason?: UtsAuthFailure }
  | { kind: 'unavailable' };

interface CachedOrgToken {
  readonly expiresAt: number;
  readonly grantId: string;
  readonly token: string;
}

const orgTokens = new Map<string, CachedOrgToken>();
const cacheKey = (target: UtsTarget, organizationId: string, scope: string): string =>
  `${target.environment}\n${organizationId}\n${scope}`;

/**
 * The stored organization's grant, checked against the issuer: one refresh mints the pair of
 * scopes the grant carries and proves the token still names this organization and account.
 */
async function checkOrgGrant(
  target: UtsTarget,
  organizationId: string,
  signal: AbortSignal
): Promise<UtsOrgSessionStatus> {
  const current = await readOrgSession(target.environment, organizationId);
  if (current === undefined) {
    return { kind: 'signedOut' };
  }
  try {
    const minted = await mintTokens(target, current.keys, {
      fields: { grant_type: 'refresh_token', refresh_token: current.refreshToken },
      organizationId,
      scopes: EXTENSION_ORG_AGENT_SCOPES,
    });
    if (
      minted.account.grantId !== current.account.grantId ||
      minted.account.subject !== current.account.subject
    ) {
      throw new UtsAuthError('issuer');
    }
    for (const [scope, token] of minted.tokens) {
      orgTokens.set(cacheKey(target, organizationId, scope), {
        expiresAt: token.expiresAt,
        grantId: current.account.grantId,
        token: token.token,
      });
    }
    if (minted.refreshToken !== undefined) {
      await writeOrgSession(
        target.environment,
        organizationId,
        {
          account: current.account,
          keys: current.keys,
          kind: 'active',
          organizationId,
          refreshToken: minted.refreshToken,
        },
        signal
      );
    }
    return {
      grantId: current.account.grantId,
      kind: 'signedIn',
      organizationId,
      recheckAt: minted.account.expiresAt,
      subject: current.account.subject,
    };
  } catch (error) {
    if (error instanceof UtsAuthError && error.reason === 'expired') {
      await writeOrgSession(target.environment, organizationId);
      return { kind: 'signedOut', reason: 'expired' };
    }
    return { kind: 'unavailable' };
  }
}

export function checkUtsOrgSession(
  target: UtsTarget,
  organizationId: string,
  signal: AbortSignal
): Promise<UtsOrgSessionStatus> {
  return navigator.locks.request(utsOrgSessionStore(target.environment), { signal }, () =>
    checkOrgGrant(target, organizationId, signal)
  );
}

/**
 * One organization's authorization: the issuer receives the organization id and exactly the two
 * Cloud Agent scopes, so the resulting grant can act only in that organization.
 */
// eslint-disable-next-line max-params -- target, browser identity, organization and abort signal are separate boundary inputs
export function signInUtsOrg(
  target: UtsTarget,
  identity: Parameters<typeof authorize>[1],
  organizationId: string,
  signal: AbortSignal
): Promise<UtsOrgSessionStatus> {
  return navigator.locks.request(utsOrgSessionStore(target.environment), { signal }, async () => {
    if ((await readOrgSession(target.environment, organizationId)) !== undefined) {
      return checkOrgGrant(target, organizationId, signal);
    }
    try {
      const keys = await generateDeviceKey();
      const code = await authorize(target, identity, keys, signal, organizationId);
      signal.throwIfAborted();
      const minted = await mintTokens(target, keys, {
        fields: { grant_type: 'authorization_code', ...code },
        organizationId,
        scopes: EXTENSION_ORG_AGENT_SCOPES,
      });
      if (minted.refreshToken === undefined) {
        throw new UtsAuthError('issuer');
      }
      await writeOrgSession(
        target.environment,
        organizationId,
        {
          account: { grantId: minted.account.grantId, subject: minted.account.subject },
          keys,
          kind: 'active',
          organizationId,
          refreshToken: minted.refreshToken,
        },
        signal
      );
      for (const [scope, token] of minted.tokens) {
        orgTokens.set(cacheKey(target, organizationId, scope), {
          expiresAt: token.expiresAt,
          grantId: minted.account.grantId,
          token: token.token,
        });
      }
      return {
        grantId: minted.account.grantId,
        kind: 'signedIn',
        organizationId,
        recheckAt: minted.account.expiresAt,
        subject: minted.account.subject,
      };
    } catch (error) {
      return { kind: 'signedOut', reason: error instanceof UtsAuthError ? error.reason : 'issuer' };
    }
  });
}

/** One organization-scoped access token for one receiver, from the stored organization grant. */
// eslint-disable-next-line max-params -- target, organization, scope, expected account and abort signal are separate inputs
export function utsOrgAccessToken(
  target: UtsTarget,
  organizationId: string,
  scope: ExtensionUtsScope,
  expected: UtsAccount,
  signal: AbortSignal
): Promise<string> {
  return navigator.locks.request(utsOrgSessionStore(target.environment), { signal }, async () => {
    const current = await readOrgSession(target.environment, organizationId);
    if (
      current === undefined ||
      current.account.grantId !== expected.grantId ||
      current.account.subject !== expected.subject
    ) {
      throw new UtsAuthError('expired');
    }
    const cached = orgTokens.get(cacheKey(target, organizationId, scope));
    if (
      cached !== undefined &&
      cached.grantId === expected.grantId &&
      cached.expiresAt - Date.now() > 60_000
    ) {
      return cached.token;
    }
    const minted = await mintTokens(target, current.keys, {
      fields: { grant_type: 'refresh_token', refresh_token: current.refreshToken },
      organizationId,
      scopes: [scope],
    });
    if (
      minted.account.grantId !== expected.grantId ||
      minted.account.subject !== expected.subject
    ) {
      throw new UtsAuthError('issuer');
    }
    const token = minted.tokens.get(scope);
    if (token === undefined) {
      throw new UtsAuthError('issuer');
    }
    if (minted.refreshToken !== undefined && minted.refreshToken !== current.refreshToken) {
      await writeOrgSession(
        target.environment,
        organizationId,
        { ...current, refreshToken: minted.refreshToken },
        signal
      );
    }
    orgTokens.set(cacheKey(target, organizationId, scope), {
      expiresAt: token.expiresAt,
      grantId: expected.grantId,
      token: token.token,
    });
    return token.token;
  });
}
