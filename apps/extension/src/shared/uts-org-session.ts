/* eslint-disable max-lines -- one module owns the organization grant's store/state machine */
import type { UtsTarget } from './uts-target';
import {
  authorize,
  generateDeviceKey,
  mintTokens,
  revokeGrant,
  UtsAuthError,
} from './uts-auth-wire';
import type { UtsAuthFailure } from './uts-auth-wire';
import type { ExtensionUtsScope } from './uts-scopes';
import { EXTENSION_ORG_AGENT_SCOPES } from './uts-scopes';
import {
  clearOrgSessions,
  listOrgSessions,
  readOrgSession,
  utsOrgSessionStore,
  writeOrgSession,
} from './uts-org-session-store';
import type { UtsAccount } from './uts-session';
import { ACCOUNT_STORES_LOCK } from './account-lifecycle';
import { readSession } from './uts-session-store';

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
// eslint-disable-next-line max-params -- the four parts of the cache identity are separate keys
const cacheKey = (target: UtsTarget, accountId: string, organizationId: string, scope: string) =>
  `${target.environment}\n${accountId}\n${organizationId}\n${scope}`;

async function clearOrgGrant(
  target: UtsTarget,
  accountId: string,
  organizationId: string
): Promise<void> {
  await writeOrgSession(target.environment, { accountId, organizationId });
}

/**
 * The stored organization's grant, checked against the issuer: a refresh mints the pair of
 * scopes the grant carries and proves the token still names this account and organization.
 * A record whose exchange failed is revoked here, so it cannot block the next authorization.
 */
// eslint-disable-next-line max-params -- target, account, organization and abort signal are separate inputs
async function checkOrgGrant(
  target: UtsTarget,
  accountId: string,
  organizationId: string,
  signal: AbortSignal
): Promise<UtsOrgSessionStatus> {
  const current = await readOrgSession(target.environment, accountId, organizationId);
  if (current === undefined) {
    return { kind: 'signedOut' };
  }
  if (current.kind === 'revoking') {
    try {
      await revokeGrant(target, current.refreshToken);
      await clearOrgGrant(target, accountId, organizationId);
      return { kind: 'signedOut' };
    } catch {
      return { kind: 'unavailable' };
    }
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
      orgTokens.set(cacheKey(target, accountId, organizationId, scope), {
        expiresAt: token.expiresAt,
        grantId: current.account.grantId,
        token: token.token,
      });
    }
    if (minted.refreshToken !== undefined) {
      await writeOrgSession(
        target.environment,
        { accountId, organizationId },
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
      await clearOrgGrant(target, accountId, organizationId);
      return { kind: 'signedOut', reason: 'expired' };
    }
    return { kind: 'unavailable' };
  }
}

// eslint-disable-next-line max-params -- target, account, organization and abort signal are separate inputs
export function checkUtsOrgSession(
  target: UtsTarget,
  accountId: string,
  organizationId: string,
  signal: AbortSignal
): Promise<UtsOrgSessionStatus> {
  return navigator.locks.request(utsOrgSessionStore(target.environment), { signal }, () =>
    checkOrgGrant(target, accountId, organizationId, signal)
  );
}

/**
 * One organization's authorization: the issuer receives the organization id and exactly the two
 * Cloud Agent scopes, so the resulting grant can act only in that organization. A grant that
 * cannot be persisted is compensated with a revoke, or kept for a retry.
 */
// eslint-disable-next-line max-params -- target, browser identity, account grant, organization and abort signal are boundary inputs
export async function signInUtsOrg(
  target: UtsTarget,
  identity: Parameters<typeof authorize>[1],
  accountId: string,
  personalGrantId: string,
  organizationId: string,
  signal: AbortSignal
): Promise<UtsOrgSessionStatus> {
  if ((await readOrgSession(target.environment, accountId, organizationId)) !== undefined) {
    return checkUtsOrgSession(target, accountId, organizationId, signal);
  }

  /*
   * The interactive authorization runs outside the store lock: holding it would block sign-out
   * until the user closes the OAuth window.
   */
  // eslint-disable-next-line init-declarations -- both are assigned by the interactive flow
  let keys: Awaited<ReturnType<typeof generateDeviceKey>>;
  // eslint-disable-next-line init-declarations -- both are assigned by the interactive flow
  let minted: Awaited<ReturnType<typeof mintTokens>>;
  try {
    keys = await generateDeviceKey();
    const code = await authorize(target, identity, keys, signal, organizationId);
    signal.throwIfAborted();
    minted = await mintTokens(target, keys, {
      fields: { grant_type: 'authorization_code', ...code },
      organizationId,
      scopes: EXTENSION_ORG_AGENT_SCOPES,
    });
    if (minted.refreshToken === undefined || minted.account.subject !== accountId) {
      if (minted.refreshToken !== undefined) {
        await revokeGrant(target, minted.refreshToken).catch(() => {});
      }
      throw new UtsAuthError('issuer');
    }
  } catch (error) {
    return { kind: 'signedOut', reason: error instanceof UtsAuthError ? error.reason : 'issuer' };
  }
  const { refreshToken } = minted;

  return navigator.locks.request(ACCOUNT_STORES_LOCK, async () => {
    if (signal.aborted) {
      /* The window closed after the exchange: never drop the minted credential unredeemed. */
      await revokeGrant(target, refreshToken).catch(() => {});
      return { kind: 'signedOut', reason: 'expired' };
    }
    return navigator.locks.request(utsOrgSessionStore(target.environment), async () => {
      const personal = await readSession(target.environment).catch(() => null);
      if (
        personal?.kind !== 'active' ||
        personal.account.grantId !== personalGrantId ||
        personal.account.subject !== accountId
      ) {
        /* The account ended or changed while the authorization window was open. */
        await revokeGrant(target, refreshToken).catch(() => {});
        return { kind: 'signedOut', reason: 'expired' };
      }
      const existing = await readOrgSession(target.environment, accountId, organizationId);
      if (existing !== undefined && existing.kind === 'active') {
        /* Another exchange won while this window was open: keep the winner. */
        await revokeGrant(target, refreshToken).catch(() => {});
        return checkOrgGrant(target, accountId, organizationId, signal);
      }
      try {
        await writeOrgSession(
          target.environment,
          { accountId, organizationId },
          {
            account: { grantId: minted.account.grantId, subject: minted.account.subject },
            keys,
            kind: 'active',
            organizationId,
            refreshToken,
          },
          signal
        );
      } catch {
        try {
          await revokeGrant(target, refreshToken);
          await clearOrgGrant(target, accountId, organizationId);
        } catch {
          await writeOrgSession(target.environment, { accountId, organizationId }, {
            accountId,
            grantId: minted.account.grantId,
            kind: 'revoking',
            organizationId,
            refreshToken,
          });
        }
        return { kind: 'signedOut' };
      }
      for (const [scope, token] of minted.tokens) {
        orgTokens.set(cacheKey(target, accountId, organizationId, scope), {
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
    });
  });
}

/** One organization-scoped access token for one receiver, from the stored organization grant. */
// eslint-disable-next-line max-params -- target, account, organization, scope, expected grant and abort signal are separate inputs
export function utsOrgAccessToken(
  target: UtsTarget,
  accountId: string,
  organizationId: string,
  scope: ExtensionUtsScope,
  expected: UtsAccount,
  signal: AbortSignal
): Promise<string> {
  return navigator.locks.request(utsOrgSessionStore(target.environment), { signal }, async () => {
    const current = await readOrgSession(target.environment, accountId, organizationId);
    if (
      current === undefined ||
      current.kind !== 'active' ||
      current.account.grantId !== expected.grantId ||
      current.account.subject !== expected.subject
    ) {
      throw new UtsAuthError('expired');
    }
    const cached = orgTokens.get(cacheKey(target, accountId, organizationId, scope));
    if (
      cached !== undefined &&
      cached.grantId === expected.grantId &&
      cached.expiresAt - Date.now() > 60_000
    ) {
      return cached.token;
    }
    try {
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
          { accountId, organizationId },
          { ...current, refreshToken: minted.refreshToken },
          signal
        );
      }
      orgTokens.set(cacheKey(target, accountId, organizationId, scope), {
        expiresAt: token.expiresAt,
        grantId: expected.grantId,
        token: token.token,
      });
      return token.token;
    } catch (error) {
      if (error instanceof UtsAuthError && error.reason === 'expired') {
        await clearOrgGrant(target, accountId, organizationId);
      }
      throw error;
    }
  });
}

/** Retires every organization grant of an account at sign-out or an account switch. */
export async function clearUtsOrgSessions(
  target: UtsTarget,
  accountId: string | null
): Promise<void> {
  if (accountId === null) {
    return;
  }
  await navigator.locks.request(utsOrgSessionStore(target.environment), async () => {
    const records = await listOrgSessions(target.environment, accountId);
    const pending: string[] = [];
    await Promise.all(
      records.map(async record => {
        try {
          await revokeGrant(target, record.refreshToken);
        } catch {
          /* Keep the credential as a durable retry; the barrier resumes this sign-out. */
          await writeOrgSession(
            target.environment,
            { accountId, organizationId: record.organizationId },
            {
              accountId,
              grantId: record.kind === 'active' ? record.account.grantId : (record.grantId ?? null),
              kind: 'revoking',
              organizationId: record.organizationId,
              refreshToken: record.refreshToken,
            }
          );
          pending.push(record.organizationId);
        }
      })
    );
    if (pending.length > 0) {
      throw new Error('organization revocation pending');
    }
    await clearOrgSessions(target.environment, accountId);
  });
}
