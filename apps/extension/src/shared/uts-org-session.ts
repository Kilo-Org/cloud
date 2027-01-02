/* eslint-disable max-lines -- one module owns the organization grant's store/state machine */
import { z } from 'zod';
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
  orgSessionChanges,
  readOrgSession,
  readRetiringOrgSession,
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

type OrgGrantSnapshot =
  | { readonly kind: 'missing' }
  | { readonly kind: 'revoking' }
  | {
      readonly current: Extract<OrgSessionRecord, { kind: 'active' }>;
      readonly epoch: number;
      readonly kind: 'active';
    };

type OrgTokenSnapshot =
  | { readonly kind: 'cached'; readonly token: string }
  | {
      readonly epoch: number;
      readonly keys: CryptoKeyPair;
      readonly kind: 'mint';
      readonly refreshToken: string;
    };

const orgTokens = new Map<string, CachedOrgToken>();
const orgCacheEpochs = new Map<string, number>();
const orgMintsInFlight = new Map<string, number>();
const orgSessionSubscriptions = new Set<UtsTarget['environment']>();
const MAX_ORG_TOKEN_CACHE_ENTRIES = 512;
const orgChangeSchema = z.object({
  accountId: z.string().min(1),
  organizationId: z.string().min(1),
});

const orgKey = (
  environment: UtsTarget['environment'],
  accountId: string,
  organizationId: string
): string => `${environment}\n${accountId}\n${organizationId}`;
const cacheKey = (org: string, scope: string): string => `${org}\n${scope}`;

function clearOrgTokens(org: string): void {
  const prefix = `${org}\n`;
  for (const key of orgTokens.keys()) {
    if (key.startsWith(prefix)) {
      orgTokens.delete(key);
    }
  }
}

function pruneOrgEpoch(org: string): void {
  if ((orgMintsInFlight.get(org) ?? 0) > 0) {
    return;
  }
  /*
   * An epoch only has to outlive the mint snapshots that captured it. Once the last mint
   * releases, a later invalidation has no snapshot left to reject, so keeping the entry would
   * let evicted or tokenless organizations grow the map without bound.
   */
  orgCacheEpochs.delete(org);
}

function invalidateOrgCache(org: string): void {
  orgCacheEpochs.set(org, (orgCacheEpochs.get(org) ?? 0) + 1);
  clearOrgTokens(org);
  pruneOrgEpoch(org);
}

function captureOrgEpoch(org: string): number {
  orgMintsInFlight.set(org, (orgMintsInFlight.get(org) ?? 0) + 1);
  return orgCacheEpochs.get(org) ?? 0;
}

function releaseOrgMint(org: string): void {
  const remaining = (orgMintsInFlight.get(org) ?? 0) - 1;
  if (remaining > 0) {
    orgMintsInFlight.set(org, remaining);
    return;
  }
  orgMintsInFlight.delete(org);
  pruneOrgEpoch(org);
}

function setOrgToken(org: string, scope: string, token: CachedOrgToken): void {
  const key = cacheKey(org, scope);
  orgTokens.delete(key);
  orgTokens.set(key, token);
  while (orgTokens.size > MAX_ORG_TOKEN_CACHE_ENTRIES) {
    const oldest = orgTokens.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    orgTokens.delete(oldest);
  }
}

function subscribeOrgSessionChanges(environment: UtsTarget['environment']): void {
  if (orgSessionSubscriptions.has(environment)) {
    return;
  }
  orgSessionSubscriptions.add(environment);
  orgSessionChanges(environment).addEventListener('message', event => {
    const change = orgChangeSchema.safeParse(event.data);
    if (change.success) {
      invalidateOrgCache(orgKey(environment, change.data.accountId, change.data.organizationId));
    }
  });
}

function isActiveGrant(
  record: OrgSessionRecord | undefined,
  expected: UtsAccount
): record is Extract<OrgSessionRecord, { kind: 'active' }> {
  return (
    record !== undefined &&
    record.kind === 'active' &&
    record.account.grantId === expected.grantId &&
    record.account.subject === expected.subject
  );
}

/**
 * Retiring records whose remote revocation is running outside the store lock. Cleanup passes skip
 * them so two passes never send a duplicate revocation for the same credential.
 */
const revocationsInFlight = new Set<string>();
const revocationFlightKey = (environment: string, key: string): string => `${environment}\n${key}`;

interface RetiringRevocation {
  readonly flightKey: string;
  readonly identity: { readonly accountId: string; readonly organizationId: string };
  readonly key: string;
  readonly refreshToken: string;
}

function claimRevocation(target: UtsTarget, key: string): string | undefined {
  const flightKey = revocationFlightKey(target.environment, key);
  if (revocationsInFlight.has(flightKey)) {
    return undefined;
  }
  revocationsInFlight.add(flightKey);
  return flightKey;
}

const revocationLockName = (environment: string, key: string): string =>
  `kilo-uts-org-revocation-${environment}:${key}`;

async function revokeRetiringRecord(
  target: UtsTarget,
  entry: RetiringRevocation
): Promise<boolean> {
  try {
    /*
     * Browser documents do not share the module-local claim set, so ownership of one durable
     * retiring record is serialized by its own Web Lock. The broad store lock is never held
     * across the remote call.
     */
    return await navigator.locks.request(
      revocationLockName(target.environment, entry.key),
      async (): Promise<boolean> => {
        const pending = await readRetiringOrgSession(target.environment, entry.identity, entry.key);
        if (pending === undefined) {
          /* Another document finished this record while this pass waited for the lock. */
          return true;
        }
        try {
          await revokeGrant(target, entry.refreshToken);
          await navigator.locks.request(utsOrgSessionStore(target.environment), () =>
            deleteOrgRecord(target.environment, entry.key)
          );
          return true;
        } catch {
          /* The durable retiring record stays for the next attempt. */
          return false;
        }
      }
    );
  } catch {
    /* A failed read or lock request leaves the durable record for another attempt. */
    return false;
  } finally {
    revocationsInFlight.delete(entry.flightKey);
  }
}

async function revokeClaimedInOrder(
  target: UtsTarget,
  entries: readonly RetiringRevocation[]
): Promise<void> {
  let failed = false;
  for (const entry of entries) {
    if (failed) {
      revocationsInFlight.delete(entry.flightKey);
      // eslint-disable-next-line no-continue -- remaining records stay for another attempt.
      continue;
    }
    // eslint-disable-next-line no-await-in-loop -- records are retired in order and stop at the first failure.
    failed = !(await revokeRetiringRecord(target, entry));
  }
}

/** Caller holds the organization store lock. */
async function clearOrgGrant(
  target: UtsTarget,
  accountId: string,
  organizationId: string
): Promise<void> {
  try {
    await writeOrgSession(target.environment, { accountId, organizationId });
  } finally {
    invalidateOrgCache(orgKey(target.environment, accountId, organizationId));
  }
}

// eslint-disable-next-line max-params -- target, account, organization and expected grant are separate inputs
function expireOrgGrantIfCurrent(
  target: UtsTarget,
  accountId: string,
  organizationId: string,
  expected: UtsAccount
): Promise<boolean> {
  return navigator.locks.request(utsOrgSessionStore(target.environment), async () => {
    const current = await readOrgSession(target.environment, accountId, organizationId);
    if (!isActiveGrant(current, expected)) {
      return false;
    }
    await clearOrgGrant(target, accountId, organizationId);
    return true;
  });
}

/**
 * Moves a live record that can never mint a token out of the live slot, then revokes it. The move
 * happens before the network call, so a failed revocation keeps the durable retiring record without
 * occupying the live slot a replacement authorization needs.
 */
async function recoverRevokingLiveRecord(
  target: UtsTarget,
  identity: { accountId: string; organizationId: string }
): Promise<boolean> {
  const retirement = await navigator.locks.request(
    utsOrgSessionStore(target.environment),
    async (): Promise<RetiringRevocation | 'inFlight' | undefined> => {
      const current = await readOrgSession(
        target.environment,
        identity.accountId,
        identity.organizationId
      );
      if (current?.kind !== 'revoking') {
        return undefined;
      }
      const key = retiringRecordKey(identity, current.grantId ?? null);
      await moveOrgSessionToRetiring(target.environment, identity, current);
      invalidateOrgCache(orgKey(target.environment, identity.accountId, identity.organizationId));
      const flightKey = claimRevocation(target, key);
      return flightKey === undefined
        ? 'inFlight'
        : { flightKey, identity, key, refreshToken: current.refreshToken };
    }
  );
  if (retirement === undefined) {
    return false;
  }
  if (retirement !== 'inFlight') {
    await revokeRetiringRecord(target, retirement);
  }
  return true;
}

/**
 * The stored organization's grant, checked against the issuer: a refresh mints the pair of
 * scopes the grant carries and proves the token still names this account and organization.
 * A record that can never mint is moved out of the live slot here, so it cannot block the next
 * authorization.
 */
// eslint-disable-next-line max-params -- target, account, organization and abort signal are separate inputs
async function checkOrgGrant(
  target: UtsTarget,
  accountId: string,
  organizationId: string,
  signal: AbortSignal
): Promise<UtsOrgSessionStatus> {
  const store = utsOrgSessionStore(target.environment);
  const org = orgKey(target.environment, accountId, organizationId);
  subscribeOrgSessionChanges(target.environment);
  for (;;) {
    // eslint-disable-next-line no-await-in-loop -- each iteration re-reads the live slot sequentially.
    const snapshot = await navigator.locks.request(
      store,
      { mode: 'shared', signal },
      async (): Promise<OrgGrantSnapshot> => {
        const current = await readOrgSession(target.environment, accountId, organizationId);
        if (current === undefined) {
          return { kind: 'missing' };
        }
        if (current.kind === 'revoking') {
          return { kind: 'revoking' };
        }
        return { current, epoch: captureOrgEpoch(org), kind: 'active' };
      }
    );
    if (snapshot.kind === 'missing') {
      return { kind: 'signedOut' };
    }
    if (snapshot.kind === 'revoking') {
      // eslint-disable-next-line no-await-in-loop -- recovery must finish before the next slot read.
      const recovered = await recoverRevokingLiveRecord(target, { accountId, organizationId });
      if (recovered) {
        return { kind: 'signedOut' };
      }
      // eslint-disable-next-line no-continue -- the live slot changed while recovery waited for the lock.
      continue;
    }
    const expected: UtsAccount = {
      grantId: snapshot.current.account.grantId,
      subject: snapshot.current.account.subject,
    };
    try {
      // eslint-disable-next-line no-await-in-loop -- each check mints one grant at a time.
      const minted = await mintTokens(target, snapshot.current.keys, {
        fields: { grant_type: 'refresh_token', refresh_token: snapshot.current.refreshToken },
        organizationId,
        scopes: EXTENSION_ORG_AGENT_SCOPES,
      });
      if (
        minted.account.grantId !== expected.grantId ||
        minted.account.subject !== expected.subject
      ) {
        throw new UtsAuthError('issuer');
      }
      // eslint-disable-next-line no-await-in-loop -- the commit revalidates the slot before returning.
      const committed = await navigator.locks.request(
        store,
        { mode: 'shared' },
        async (): Promise<boolean> => {
          const current = await readOrgSession(target.environment, accountId, organizationId);
          if (
            !isActiveGrant(current, expected) ||
            (orgCacheEpochs.get(org) ?? 0) !== snapshot.epoch
          ) {
            return false;
          }
          for (const [scope, token] of minted.tokens) {
            setOrgToken(org, scope, {
              expiresAt: token.expiresAt,
              grantId: expected.grantId,
              token: token.token,
            });
          }
          return true;
        }
      );
      if (!committed) {
        return { kind: 'signedOut' };
      }
      return {
        grantId: expected.grantId,
        kind: 'signedIn',
        organizationId,
        recheckAt: minted.account.expiresAt,
        subject: expected.subject,
      };
    } catch (error) {
      if (error instanceof UtsAuthError && error.reason === 'expired') {
        // eslint-disable-next-line no-await-in-loop -- expiry cleanup must finish before the loop exits.
        await expireOrgGrantIfCurrent(target, accountId, organizationId, expected);
        return { kind: 'signedOut', reason: 'expired' };
      }
      return { kind: 'unavailable' };
    } finally {
      releaseOrgMint(org);
    }
  }
}

// eslint-disable-next-line max-params -- target, account, organization and abort signal are separate inputs
export function checkUtsOrgSession(
  target: UtsTarget,
  accountId: string,
  organizationId: string,
  signal: AbortSignal
): Promise<UtsOrgSessionStatus> {
  return checkOrgGrant(target, accountId, organizationId, signal);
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
    await navigator.locks.request(utsOrgSessionStore(target.environment), () =>
      writeRetiringOrgSession(target.environment, identity, {
        accountId: identity.accountId,
        grantId,
        kind: 'revoking',
        organizationId: identity.organizationId,
        refreshToken,
      })
    );
  }
}

type SignInCommit =
  | { kind: 'aborted' | 'cleanupPending' | 'accountChanged' }
  | { kind: 'existing' }
  | { kind: 'writeFailed' }
  | {
      kind: 'committed';
      status: Extract<UtsOrgSessionStatus, { kind: 'signedIn' }>;
    };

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
  const store = utsOrgSessionStore(target.environment);
  const recordIdentity = { accountId, organizationId };
  const org = orgKey(target.environment, accountId, organizationId);
  subscribeOrgSessionChanges(target.environment);
  const live = await navigator.locks.request(store, { mode: 'shared' }, () =>
    readOrgSession(target.environment, accountId, organizationId)
  );
  if (live?.kind === 'active') {
    return checkUtsOrgSession(target, accountId, organizationId, signal);
  }
  if (live?.kind === 'revoking') {
    /*
     * The live slot holds a record that can never mint — an active record whose signing key is
     * unreadable, or one already being retired. Move it to its retiring key and finish its
     * revocation before the replacement authorization, so a failed revocation cannot block it.
     */
    await recoverRevokingLiveRecord(target, recordIdentity);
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

  let claimedRevocations: RetiringRevocation[] = [];
  // eslint-disable-next-line init-declarations -- assigned by the locked commit flow below.
  let commit: SignInCommit;
  try {
    commit = await navigator.locks.request(ACCOUNT_STORES_LOCK, async (): Promise<SignInCommit> => {
      if (signal.aborted) {
        /* The window closed after the exchange: never drop the minted credential unredeemed. */
        return { kind: 'aborted' };
      }
      if (await isAccountCleanupPending().catch(() => true)) {
        /* A durable cleanup owns this account: no new org grant may land. */
        return { kind: 'cleanupPending' };
      }
      const personal = await readSession(target.environment).catch(() => null);
      if (
        personal?.kind !== 'active' ||
        personal.account.grantId !== personalGrantId ||
        personal.account.subject !== accountId
      ) {
        /* The account ended or changed while the authorization window was open. */
        return { kind: 'accountChanged' };
      }
      /*
       * The organization store is shared with checks, token mints and sign-out retirement, so
       * local transitions hold its own lock. Remote revocations run after both locks release.
       */
      return navigator.locks.request(store, async (): Promise<SignInCommit> => {
        const retiring: RetiringRevocation[] = [];
        claimedRevocations = retiring;
        /* Claim earlier retire-and-persist records without issuing remote revocations here. */
        for (const { key, record } of await listRetiringOrgSessions(
          target.environment,
          recordIdentity
        )) {
          const flightKey = claimRevocation(target, key);
          if (flightKey !== undefined) {
            retiring.push({
              flightKey,
              identity: recordIdentity,
              key,
              refreshToken: record.refreshToken,
            });
          }
        }
        const existing = await readOrgSession(target.environment, accountId, organizationId);
        if (existing?.kind === 'active') {
          /* Another exchange won while this window was open: keep the winner. */
          return { kind: 'existing' };
        }
        if (existing?.kind === 'revoking') {
          /* A record that can never mint leaves the live slot before the newcomer lands. */
          const key = retiringRecordKey(recordIdentity, existing.grantId ?? null);
          await moveOrgSessionToRetiring(target.environment, recordIdentity, existing);
          invalidateOrgCache(org);
          const flightKey = claimRevocation(target, key);
          if (flightKey !== undefined) {
            retiring.push({
              flightKey,
              identity: recordIdentity,
              key,
              refreshToken: existing.refreshToken,
            });
          }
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
          return { kind: 'writeFailed' };
        }
        invalidateOrgCache(org);
        for (const [scope, token] of minted.tokens) {
          setOrgToken(org, scope, {
            expiresAt: token.expiresAt,
            grantId: minted.account.grantId,
            token: token.token,
          });
        }
        return {
          kind: 'committed',
          status: {
            grantId: minted.account.grantId,
            kind: 'signedIn',
            organizationId,
            recheckAt: minted.account.expiresAt,
            subject: minted.account.subject,
          },
        };
      });
    });
  } catch {
    for (const entry of claimedRevocations) {
      revocationsInFlight.delete(entry.flightKey);
    }
    /* The pre-write read failed: retire the minted grant before leaving the lock. */
    await retireMintedGrant(target, recordIdentity, refreshToken, minted.account.grantId).catch(
      () => {}
    );
    return { kind: 'signedOut', reason: 'issuer' };
  }
  await revokeClaimedInOrder(target, claimedRevocations);
  // eslint-disable-next-line init-declarations -- assigned in every switch branch below.
  let status: UtsOrgSessionStatus;
  try {
    switch (commit.kind) {
      case 'committed': {
        /*
         * Cleanup of older retiring records ran unlocked, so sign-out may have retired this new
         * grant while it waited. Revalidate the live slot before reporting it as signed in.
         */
        const stillActive = await navigator.locks.request(
          store,
          { mode: 'shared' },
          async (): Promise<boolean> => {
            const current = await readOrgSession(target.environment, accountId, organizationId);
            return isActiveGrant(current, {
              grantId: minted.account.grantId,
              subject: minted.account.subject,
            });
          }
        );
        status = stillActive ? commit.status : { kind: 'signedOut' };
        break;
      }
      case 'existing': {
        await retireMintedGrant(target, recordIdentity, refreshToken, minted.account.grantId);
        status = await checkUtsOrgSession(target, accountId, organizationId, signal);
        break;
      }
      case 'aborted':
      case 'cleanupPending':
      case 'accountChanged': {
        await retireMintedGrant(target, recordIdentity, refreshToken, minted.account.grantId);
        status = { kind: 'signedOut', reason: 'expired' };
        break;
      }
      case 'writeFailed': {
        await retireMintedGrant(target, recordIdentity, refreshToken, minted.account.grantId);
        status = { kind: 'signedOut' };
        break;
      }
    }
  } catch {
    status = { kind: 'signedOut', reason: 'issuer' };
  }
  return status;
}

/** One organization-scoped access token for one receiver, from the stored organization grant. */
// eslint-disable-next-line max-params -- target, account, organization, scope, expected grant and abort signal are separate inputs
export async function utsOrgAccessToken(
  target: UtsTarget,
  accountId: string,
  organizationId: string,
  scope: ExtensionUtsScope,
  expected: UtsAccount,
  signal: AbortSignal
): Promise<string> {
  const store = utsOrgSessionStore(target.environment);
  const org = orgKey(target.environment, accountId, organizationId);
  subscribeOrgSessionChanges(target.environment);
  const snapshot = await navigator.locks.request(
    store,
    { mode: 'shared', signal },
    async (): Promise<OrgTokenSnapshot> => {
      const current = await readOrgSession(target.environment, accountId, organizationId);
      if (!isActiveGrant(current, expected)) {
        throw new UtsAuthError('expired');
      }
      const cached = orgTokens.get(cacheKey(org, scope));
      if (
        cached !== undefined &&
        cached.grantId === expected.grantId &&
        cached.expiresAt - Date.now() > 60_000
      ) {
        return { kind: 'cached', token: cached.token };
      }
      return {
        epoch: captureOrgEpoch(org),
        keys: current.keys,
        kind: 'mint',
        refreshToken: current.refreshToken,
      };
    }
  );
  if (snapshot.kind === 'cached') {
    return snapshot.token;
  }
  try {
    // eslint-disable-next-line init-declarations -- assigned inside the nested try before use.
    let minted: Awaited<ReturnType<typeof mintTokens>>;
    try {
      minted = await mintTokens(target, snapshot.keys, {
        fields: { grant_type: 'refresh_token', refresh_token: snapshot.refreshToken },
        organizationId,
        scopes: [scope],
      });
    } catch (error) {
      if (error instanceof UtsAuthError && error.reason === 'expired') {
        await expireOrgGrantIfCurrent(target, accountId, organizationId, expected);
      }
      throw error;
    }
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
    const committed = await navigator.locks.request(
      store,
      { mode: 'shared' },
      async (): Promise<boolean> => {
        const current = await readOrgSession(target.environment, accountId, organizationId);
        if (
          !isActiveGrant(current, expected) ||
          (orgCacheEpochs.get(org) ?? 0) !== snapshot.epoch
        ) {
          return false;
        }
        setOrgToken(org, scope, {
          expiresAt: token.expiresAt,
          grantId: expected.grantId,
          token: token.token,
        });
        return true;
      }
    );
    if (!committed) {
      throw new UtsAuthError('expired');
    }
    return token.token;
  } finally {
    releaseOrgMint(org);
  }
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
        invalidateOrgCache(orgKey(target.environment, accountId, record.organizationId));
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
  const retired: RetiringRevocation[] = [];
  await navigator.locks.request(utsOrgSessionStore(target.environment), async () => {
    for (const { key, record } of await listOrgSessions(target.environment, accountId)) {
      const liveKey = orgRecordKey(accountId, record.organizationId);
      if (record.kind === 'revoking' && key.startsWith(`${liveKey}:revoking:`)) {
        const flightKey = claimRevocation(target, key);
        if (flightKey !== undefined) {
          retired.push({
            flightKey,
            identity: { accountId, organizationId: record.organizationId },
            key,
            refreshToken: record.refreshToken,
          });
        }
      }
    }
  });
  await Promise.all(retired.map(entry => revokeRetiringRecord(target, entry)));
}
