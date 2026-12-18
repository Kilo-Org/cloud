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
  deleteOrgRecord,
  listOrgSessions,
  listRetiringOrgSessions,
  moveOrgSessionToRetiring,
  orgRecordKey,
  readOrgSession,
  retiringRecordKey,
  utsOrgSessionStore,
  writeOrgSession,
  writeRetiringOrgSession,
} from './uts-org-session-store';
import type { OrgSessionRecord } from './uts-org-session-store';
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

/**
 * Retiring records whose remote revocation is running outside the store lock. `signInUtsOrg`'s
 * cleanup loop skips them so it cannot issue a duplicate revocation that fails and aborts a new
 * authorization.
 */
const revocationsInFlight = new Set<string>();
const revocationFlightKey = (environment: string, key: string): string => `${environment}\n${key}`;

async function clearOrgGrant(
  target: UtsTarget,
  accountId: string,
  organizationId: string
): Promise<void> {
  await writeOrgSession(target.environment, { accountId, organizationId });
}

/**
 * Moves a live record that can never mint a token out of the live slot, then revokes it. The move
 * happens before the network call, so a failed revocation keeps the durable retiring record without
 * occupying the live slot a replacement authorization needs.
 */
async function recoverRevokingLiveRecord(
  target: UtsTarget,
  identity: { accountId: string; organizationId: string },
  record: Extract<OrgSessionRecord, { kind: 'revoking' }>
): Promise<void> {
  await moveOrgSessionToRetiring(target.environment, identity, record);
  try {
    await revokeGrant(target, record.refreshToken);
    await deleteOrgRecord(target.environment, retiringRecordKey(identity, record.grantId ?? null));
  } catch {
    /* The durable retiring record is retried on the next check, sign-in or sign-out. */
  }
}

/**
 * The stored organization's grant, checked against the issuer: a refresh mints the pair of
 * scopes the grant carries and proves the token still names this account and organization.
 * A record that can never mint is moved out of the live slot here, so it cannot block the next
 * authorization.
 */
async function checkOrgGrant(
  target: UtsTarget,
  accountId: string,
  organizationId: string
): Promise<UtsOrgSessionStatus> {
  const current = await readOrgSession(target.environment, accountId, organizationId);
  if (current === undefined) {
    return { kind: 'signedOut' };
  }
  if (current.kind === 'revoking') {
    await recoverRevokingLiveRecord(target, { accountId, organizationId }, current);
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
      orgTokens.set(cacheKey(target, accountId, organizationId, scope), {
        expiresAt: token.expiresAt,
        grantId: current.account.grantId,
        token: token.token,
      });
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
    checkOrgGrant(target, accountId, organizationId)
  );
}

// eslint-disable-next-line max-params -- target, identity, refresh token and grant id are separate inputs
async function retireMintedGrant(
  target: UtsTarget,
  identity: { accountId: string; organizationId: string },
  refreshToken: string,
  grantId: string | null
): Promise<void> {
  try {
    await revokeGrant(target, refreshToken);
  } catch {
    await writeRetiringOrgSession(target.environment, identity, {
      accountId: identity.accountId,
      grantId,
      kind: 'revoking',
      organizationId: identity.organizationId,
      refreshToken,
    });
  }
}

/**
 * One organization's authorization: the issuer receives the organization id and exactly the two
 * Cloud Agent scopes, so the resulting grant can act only in that organization. A grant that
 * cannot be persisted is compensated with a revoke, or kept for a retry.
 */
// eslint-disable-next-line max-params -- target, browser identity, account grant, organization, abort signal and login hint are boundary inputs
export async function signInUtsOrg(
  target: UtsTarget,
  identity: Parameters<typeof authorize>[1],
  accountId: string,
  personalGrantId: string,
  organizationId: string,
  signal: AbortSignal,
  isAccountCleanupPending: () => Promise<boolean>,
  loginHint?: string
): Promise<UtsOrgSessionStatus> {
  const live = await readOrgSession(target.environment, accountId, organizationId);
  if (live?.kind === 'active') {
    return checkUtsOrgSession(target, accountId, organizationId, signal);
  }
  if (live?.kind === 'revoking') {
    /*
     * The live slot holds a record that can never mint — an active record whose signing key is
     * unreadable, or one already being retired. Move it to its retiring key and finish its
     * revocation before the replacement authorization, so a failed revocation cannot block it.
     */
    await navigator.locks.request(utsOrgSessionStore(target.environment), async () => {
      const current = await readOrgSession(target.environment, accountId, organizationId);
      if (current?.kind === 'revoking') {
        await recoverRevokingLiveRecord(target, { accountId, organizationId }, current);
      }
    });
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
    const code = await authorize(target, identity, keys, signal, organizationId, loginHint);
    signal.throwIfAborted();
    minted = await mintTokens(target, keys, {
      fields: { grant_type: 'authorization_code', ...code },
      organizationId,
      scopes: EXTENSION_ORG_AGENT_SCOPES,
    });
    if (minted.refreshToken === undefined) {
      throw new UtsAuthError('issuer');
    }
    if (minted.account.subject !== accountId) {
      /* Retire it under the subject the issuer actually named; never install it. */
      await retireMintedGrant(
        target,
        { accountId: minted.account.subject, organizationId },
        minted.refreshToken,
        minted.account.grantId
      );
      throw new UtsAuthError('issuer');
    }
  } catch (error) {
    return { kind: 'signedOut', reason: error instanceof UtsAuthError ? error.reason : 'issuer' };
  }
  const { refreshToken } = minted;

  return navigator.locks.request(ACCOUNT_STORES_LOCK, async () => {
    const recordIdentity = { accountId, organizationId };
    const retireAndEnd = async (): Promise<UtsOrgSessionStatus> => {
      await retireMintedGrant(target, recordIdentity, refreshToken, minted.account.grantId);
      return { kind: 'signedOut', reason: 'expired' };
    };
    try {
      if (signal.aborted) {
        /* The window closed after the exchange: never drop the minted credential unredeemed. */
        return await retireAndEnd();
      }
      if (await isAccountCleanupPending().catch(() => true)) {
        /* A durable cleanup owns this account: no new org grant may land. */
        return await retireAndEnd();
      }
      const personal = await readSession(target.environment).catch(() => null);
      if (
        personal?.kind !== 'active' ||
        personal.account.grantId !== personalGrantId ||
        personal.account.subject !== accountId
      ) {
        /* The account ended or changed while the authorization window was open. */
        return await retireAndEnd();
      }
      /*
       * The organization store is shared with checks, token mints and sign-out retirement, so this
       * whole section holds its own lock. `checkOrgGrant` is called directly: `checkUtsOrgSession`
       * would request the same lock and deadlock.
       */
      return await navigator.locks.request(
        utsOrgSessionStore(target.environment),
        async (): Promise<UtsOrgSessionStatus> => {
          /* Finish or preserve any earlier retire-and-persist record before admitting a newcomer. */
          for (const { key, record } of await listRetiringOrgSessions(
            target.environment,
            recordIdentity
          )) {
            /* A background pass owns this record; its revocation will delete or preserve it. */
            if (!revocationsInFlight.has(revocationFlightKey(target.environment, key))) {
              try {
                // eslint-disable-next-line no-await-in-loop -- records are retired one at a time
                await revokeGrant(target, record.refreshToken);
                // eslint-disable-next-line no-await-in-loop -- the live record is deleted with its key
                await deleteOrgRecord(target.environment, key);
              } catch {
                /* Keep the durable record for another attempt; it must not abort the new authorization. */
                break;
              }
            }
          }
          const existing = await readOrgSession(target.environment, accountId, organizationId);
          if (existing !== undefined) {
            if (existing.kind === 'active') {
              /* Another exchange won while this window was open: keep the winner. */
              await retireMintedGrant(target, recordIdentity, refreshToken, minted.account.grantId);
              return checkOrgGrant(target, accountId, organizationId);
            }
            /* A record that can never mint leaves the live slot before the newcomer lands. */
            await recoverRevokingLiveRecord(target, recordIdentity, existing);
          }
          try {
            await writeOrgSession(
              target.environment,
              recordIdentity,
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
            await retireMintedGrant(target, recordIdentity, refreshToken, minted.account.grantId);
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
        }
      );
    } catch {
      /* The pre-write read failed: retire the minted grant before leaving the lock. */
      await retireMintedGrant(target, recordIdentity, refreshToken, minted.account.grantId).catch(
        () => {}
      );
      return { kind: 'signedOut', reason: 'issuer' };
    }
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

/**
 * Moves every live organization grant of an account out of its active slot, in one transaction
 * per grant and with no network call. A caller that then signs out can never leave a mintable
 * organization grant behind, even when the issuer cannot be reached.
 */
export async function retireUtsOrgSessions(
  target: UtsTarget,
  accountId: string | null
): Promise<void> {
  if (accountId === null) {
    return;
  }
  await navigator.locks.request(utsOrgSessionStore(target.environment), async () => {
    const records = await listOrgSessions(target.environment, accountId);
    await Promise.all(
      records.map(async ({ key, record }) => {
        // An unreadable-key record is presented as revoking but still occupies its live slot.
        // Treat it like an active grant and move it out of that key.
        if (record.kind !== 'active' && key !== orgRecordKey(accountId, record.organizationId)) {
          return;
        }
        await moveOrgSessionToRetiring(
          target.environment,
          { accountId, organizationId: record.organizationId },
          record.kind === 'active'
            ? {
                accountId,
                grantId: record.account.grantId,
                kind: 'revoking',
                organizationId: record.organizationId,
                refreshToken: record.refreshToken,
              }
            : record
        );
      })
    );
  });
}

/**
 * Best-effort remote retirement of already-retired organization records. Only `revoking` records
 * stored at a retiring key are touched: a live-slot record belongs to a current or replacement
 * authorization and is never revoked from here. The store lock covers only the local snapshot and
 * post-revocation deletion: the remote revocation runs unlocked and never blocks a new
 * authorization. Records with a revocation in flight are skipped by `signInUtsOrg`'s cleanup loop,
 * so it cannot send a duplicate request for the same credential; a failed revocation during that
 * cleanup keeps the durable record without aborting the new authorization. A failed revocation
 * keeps the durable retiring record for the next attempt; callers may wait for the returned
 * promise, but a rejection never blocks local sign-out.
 */
export async function revokeRetiredUtsOrgSessions(
  target: UtsTarget,
  accountId: string | null
): Promise<void> {
  if (accountId === null) {
    return;
  }
  const retired: { flightKey: string; key: string; refreshToken: string }[] = [];
  await navigator.locks.request(utsOrgSessionStore(target.environment), async () => {
    for (const { key, record } of await listOrgSessions(target.environment, accountId)) {
      const liveKey = orgRecordKey(accountId, record.organizationId);
      if (record.kind === 'revoking' && key.startsWith(`${liveKey}:revoking:`)) {
        const flightKey = revocationFlightKey(target.environment, key);
        if (!revocationsInFlight.has(flightKey)) {
          revocationsInFlight.add(flightKey);
          retired.push({ flightKey, key, refreshToken: record.refreshToken });
        }
      }
    }
  });
  await Promise.all(
    retired.map(async ({ flightKey, key, refreshToken }) => {
      try {
        await revokeGrant(target, refreshToken);
        await navigator.locks.request(utsOrgSessionStore(target.environment), () =>
          deleteOrgRecord(target.environment, key)
        );
      } catch {
        /* The durable retiring record stays for the next attempt. */
      } finally {
        revocationsInFlight.delete(flightKey);
      }
    })
  );
}
