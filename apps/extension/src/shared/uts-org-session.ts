/* eslint-disable max-lines, promise/avoid-new, promise/no-multiple-resolved -- one module owns the organization grant's store/state machine */
import { UTS_MAX_TOKENS_PER_CALL } from '@kilocode/uts-contracts';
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
  onOrgSessionChange,
  orgRecordKey,
  orgSessionChanges,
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

interface VerifiedOrgGrant {
  readonly keys: CryptoKeyPair;
  readonly refreshToken: string;
  readonly verifiedAt: number;
}

interface OrgBatchWaiter {
  isPending(): boolean;
  reject(error: unknown): void;
  resolve(token: string): void;
  readonly scope: ExtensionUtsScope;
}

interface OrgScopeMint {
  readonly epoch: number;
  readonly key: string;
  readonly org: string;
  readonly scope: ExtensionUtsScope;
  readonly waiters: Set<OrgBatchWaiter>;
}

interface PendingOrgBatch {
  readonly accountId: string;
  claimed: boolean;
  readonly controller: AbortController;
  readonly expected: UtsAccount;
  readonly key: string;
  readonly organizationId: string;
  readonly org: string;
  readonly target: UtsTarget;
  readonly waiters: Set<OrgBatchWaiter>;
}

type OrgGrantSnapshot =
  | { readonly kind: 'missing' }
  | { readonly kind: 'revoking' }
  | {
      readonly current: Extract<OrgSessionRecord, { kind: 'active' }>;
      readonly epoch: number;
      readonly kind: 'active';
    };

const orgTokens = new Map<string, CachedOrgToken>();
const verifiedOrgGrants = new Map<string, VerifiedOrgGrant>();
const orgCacheEpochs = new Map<string, number>();
const orgMintsInFlight = new Map<string, number>();
const pendingOrgBatches = new Map<string, PendingOrgBatch>();
const inFlightOrgScopeMints = new Map<string, OrgScopeMint>();
const activeOrgScopeMints = new Set<OrgScopeMint>();
const orgSessionSubscriptions = new Set<UtsTarget['environment']>();
const orgVisibilitySubscriptions = new WeakMap<EventTarget, Set<UtsTarget['environment']>>();
const MAX_ORG_TOKEN_CACHE_ENTRIES = 512;
const VERIFIED_ORG_GRANT_MAX_ENTRIES = 64;
const VERIFIED_ORG_GRANT_TTL_MS = 30_000;
const ORG_BATCH_ABORT_REASON = new Error('organization batch aborted');
const orgChangeSchema = z.object({
  accountId: z.string().min(1),
  organizationId: z.string().min(1),
});

const orgKey = (
  environment: UtsTarget['environment'],
  accountId: string,
  organizationId: string
): string => `${environment}\n${accountId}\n${organizationId}`;
const targetKey = (target: UtsTarget): string =>
  `${target.environment}\n${target.issuer}\n${target.apiBaseUrl}\n${target.resource}\n${target.gatewayResource}`;
const grantKey = (org: string, target: UtsTarget, expected: UtsAccount): string =>
  `${org}\n${targetKey(target)}\n${expected.grantId}\n${expected.subject}`;
// eslint-disable-next-line max-params -- organization grant, target, expected grant and scope are separate cache inputs
const cacheKey = (
  org: string,
  target: UtsTarget,
  expected: UtsAccount,
  scope: ExtensionUtsScope
): string => `${grantKey(org, target, expected)}\n${scope}`;

function clearOrgTokens(org: string): void {
  const prefix = `${org}\n`;
  for (const key of orgTokens.keys()) {
    if (key.startsWith(prefix)) {
      orgTokens.delete(key);
    }
  }
}

function clearOrgVerifiedGrants(prefix: string): void {
  for (const key of verifiedOrgGrants.keys()) {
    if (key.startsWith(prefix)) {
      verifiedOrgGrants.delete(key);
    }
  }
}

function clearGrantCache(org: string, target: UtsTarget, expected: UtsAccount): void {
  const key = grantKey(org, target, expected);
  verifiedOrgGrants.delete(key);
  const prefix = `${key}\n`;
  for (const tokenKey of orgTokens.keys()) {
    if (tokenKey.startsWith(prefix)) {
      orgTokens.delete(tokenKey);
    }
  }
}

function pruneOrgEpoch(org: string): void {
  if ((orgMintsInFlight.get(org) ?? 0) > 0) {
    return;
  }
  for (const entry of activeOrgScopeMints) {
    if (entry.org === org) {
      return;
    }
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
  clearOrgVerifiedGrants(`${org}\n`);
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

// eslint-disable-next-line max-params -- organization grant, target, expected grant and record are separate inputs
function rememberVerifiedOrgGrant(
  org: string,
  target: UtsTarget,
  expected: UtsAccount,
  record: Pick<Extract<OrgSessionRecord, { kind: 'active' }>, 'keys' | 'refreshToken'>
): void {
  const key = grantKey(org, target, expected);
  verifiedOrgGrants.delete(key);
  verifiedOrgGrants.set(key, {
    keys: record.keys,
    refreshToken: record.refreshToken,
    verifiedAt: Date.now(),
  });
  while (verifiedOrgGrants.size > VERIFIED_ORG_GRANT_MAX_ENTRIES) {
    const oldest = verifiedOrgGrants.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    verifiedOrgGrants.delete(oldest);
  }
}

function liveVerifiedOrgGrant(
  org: string,
  target: UtsTarget,
  expected: UtsAccount
): VerifiedOrgGrant | undefined {
  const key = grantKey(org, target, expected);
  const cached = verifiedOrgGrants.get(key);
  if (cached === undefined) {
    return undefined;
  }
  if (Date.now() - cached.verifiedAt >= VERIFIED_ORG_GRANT_TTL_MS) {
    verifiedOrgGrants.delete(key);
    return undefined;
  }
  return cached;
}

// eslint-disable-next-line max-params -- organization grant, target, expected grant and scope are separate inputs
function liveOrgAccessToken(
  org: string,
  target: UtsTarget,
  expected: UtsAccount,
  scope: ExtensionUtsScope
): string | undefined {
  const cached = orgTokens.get(cacheKey(org, target, expected, scope));
  return cached !== undefined &&
    cached.grantId === expected.grantId &&
    cached.expiresAt - Date.now() > 60_000
    ? cached.token
    : undefined;
}

// eslint-disable-next-line max-params -- organization grant, target, expected grant, scope and token are separate inputs
function setOrgToken(
  org: string,
  target: UtsTarget,
  expected: UtsAccount,
  scope: ExtensionUtsScope,
  token: CachedOrgToken
): void {
  const key = cacheKey(org, target, expected, scope);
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
  if (!orgSessionSubscriptions.has(environment)) {
    orgSessionSubscriptions.add(environment);
    orgSessionChanges(environment).addEventListener('message', event => {
      const change = orgChangeSchema.safeParse(event.data);
      if (change.success) {
        invalidateOrgCache(orgKey(environment, change.data.accountId, change.data.organizationId));
      }
    });
    onOrgSessionChange(environment, change => {
      invalidateOrgCache(orgKey(environment, change.accountId, change.organizationId));
    });
  }
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- a service worker has no document to observe visibility.
  if (typeof document !== 'undefined') {
    let environmentSubscriptions = orgVisibilitySubscriptions.get(document);
    if (environmentSubscriptions === undefined) {
      environmentSubscriptions = new Set();
      orgVisibilitySubscriptions.set(document, environmentSubscriptions);
    }
    if (!environmentSubscriptions.has(environment)) {
      environmentSubscriptions.add(environment);
      document.addEventListener('visibilitychange', () => {
        clearOrgVerifiedGrants(`${environment}\n`);
      });
    }
  }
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
        const pending = await listRetiringOrgSessions(target.environment, entry.identity);
        if (!pending.some(item => item.key === entry.key)) {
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
          invalidateOrgCache(org);
          return { kind: 'missing' };
        }
        if (current.kind === 'revoking') {
          invalidateOrgCache(org);
          return { kind: 'revoking' };
        }
        rememberVerifiedOrgGrant(
          org,
          target,
          {
            grantId: current.account.grantId,
            subject: current.account.subject,
          },
          current
        );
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
          if (!isActiveGrant(current, expected)) {
            clearGrantCache(org, target, expected);
            return false;
          }
          if ((orgCacheEpochs.get(org) ?? 0) !== snapshot.epoch) {
            return false;
          }
          for (const [scope, token] of minted.tokens) {
            setOrgToken(org, target, expected, scope, {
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
        let expired = false;
        try {
          // eslint-disable-next-line no-await-in-loop -- expiry cleanup must finish before the loop exits.
          expired = await expireOrgGrantIfCurrent(target, accountId, organizationId, expected);
        } catch {
          // The stored grant is already refused; its caller still gets the expiry answer.
        }
        if (!expired) {
          clearGrantCache(org, target, expected);
        }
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
        const expected: UtsAccount = {
          grantId: minted.account.grantId,
          subject: minted.account.subject,
        };
        rememberVerifiedOrgGrant(org, target, expected, { keys, refreshToken });
        for (const [scope, token] of minted.tokens) {
          setOrgToken(org, target, expected, scope, {
            expiresAt: token.expiresAt,
            grantId: expected.grantId,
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

interface OrgBatchPlan {
  readonly accountId: string;
  readonly epoch: number;
  readonly expected: UtsAccount;
  readonly keys: CryptoKeyPair;
  readonly missing: OrgScopeMint[];
  readonly org: string;
  readonly organizationId: string;
  readonly refreshToken: string;
  readonly target: UtsTarget;
}

async function readClaimOrgCredentials(
  batch: PendingOrgBatch
): Promise<Pick<VerifiedOrgGrant, 'keys' | 'refreshToken'> | undefined> {
  const current = await readOrgSession(
    batch.target.environment,
    batch.accountId,
    batch.organizationId
  );
  if (!isActiveGrant(current, batch.expected)) {
    clearGrantCache(batch.org, batch.target, batch.expected);
    const expired = new UtsAuthError('expired');
    for (const waiter of batch.waiters) {
      waiter.reject(expired);
    }
    return undefined;
  }
  rememberVerifiedOrgGrant(batch.org, batch.target, batch.expected, current);
  return { keys: current.keys, refreshToken: current.refreshToken };
}

async function claimOrgBatch(batch: PendingOrgBatch): Promise<OrgBatchPlan | undefined> {
  const { accountId, expected, organizationId, org, target } = batch;
  batch.claimed = true;
  if (pendingOrgBatches.get(batch.key) === batch) {
    pendingOrgBatches.delete(batch.key);
  }
  const verified = liveVerifiedOrgGrant(org, target, expected);
  const credentials = verified ?? (await readClaimOrgCredentials(batch));
  if (credentials === undefined) {
    return undefined;
  }
  const epoch = captureOrgEpoch(org);
  const missing: OrgScopeMint[] = [];
  for (const waiter of batch.waiters) {
    const cached = liveOrgAccessToken(org, target, expected, waiter.scope);
    if (cached === undefined) {
      const key = cacheKey(org, target, expected, waiter.scope);
      const inFlight = inFlightOrgScopeMints.get(key);
      if (inFlight === undefined || inFlight.epoch !== epoch) {
        const entry: OrgScopeMint = {
          epoch,
          key,
          org,
          scope: waiter.scope,
          waiters: new Set([waiter]),
        };
        activeOrgScopeMints.add(entry);
        inFlightOrgScopeMints.set(key, entry);
        missing.push(entry);
      } else {
        inFlight.waiters.add(waiter);
      }
    } else {
      waiter.resolve(cached);
    }
  }
  return {
    accountId,
    epoch,
    expected,
    keys: credentials.keys,
    missing,
    org,
    organizationId,
    refreshToken: credentials.refreshToken,
    target,
  };
}

function releaseOrgScopeMint(entry: OrgScopeMint): void {
  if (!activeOrgScopeMints.delete(entry)) {
    return;
  }
  if (inFlightOrgScopeMints.get(entry.key) === entry) {
    inFlightOrgScopeMints.delete(entry.key);
  }
}

function releaseOrgScopeMints(entries: readonly OrgScopeMint[]): void {
  for (const entry of entries) {
    releaseOrgScopeMint(entry);
  }
}

function rejectOrgScopeMints(entries: readonly OrgScopeMint[], error: unknown): void {
  for (const entry of entries) {
    for (const waiter of entry.waiters) {
      waiter.reject(error);
    }
  }
}

function failOrgScopeMints(entries: readonly OrgScopeMint[], error: unknown): void {
  releaseOrgScopeMints(entries);
  rejectOrgScopeMints(entries, error);
}

async function mintOrgBatch(plan: OrgBatchPlan): Promise<void> {
  const { accountId, epoch, expected, keys, missing, org, organizationId, refreshToken, target } =
    plan;
  for (let start = 0; start < missing.length; start += UTS_MAX_TOKENS_PER_CALL) {
    const remaining = missing.slice(start);
    const chunk = remaining.slice(0, UTS_MAX_TOKENS_PER_CALL);
    const pending = chunk.filter(entry => [...entry.waiters].some(waiter => waiter.isPending()));
    for (const entry of chunk) {
      if (!pending.includes(entry)) {
        releaseOrgScopeMint(entry);
      }
    }
    if (pending.length === 0) {
      const later = remaining.slice(chunk.length);
      if (!later.some(entry => [...entry.waiters].some(waiter => waiter.isPending()))) {
        releaseOrgScopeMints(remaining);
        return;
      }
      // eslint-disable-next-line no-continue -- an aborted chunk never blocks a later pending chunk.
      continue;
    }
    if ((orgCacheEpochs.get(org) ?? 0) !== epoch) {
      failOrgScopeMints(remaining, new UtsAuthError('expired'));
      return;
    }
    // eslint-disable-next-line no-await-in-loop -- chunks run in order so a failure only rejects the remaining waiters.
    const minted = await mintTokens(target, keys, {
      fields: { grant_type: 'refresh_token', refresh_token: refreshToken },
      organizationId,
      scopes: pending.map(entry => entry.scope),
    });
    if (
      minted.account.grantId !== expected.grantId ||
      minted.account.subject !== expected.subject
    ) {
      throw new UtsAuthError('issuer');
    }
    const validated: {
      entry: OrgScopeMint;
      token: { expiresAt: number; token: string };
    }[] = [];
    const ungranted: OrgScopeMint[] = [];
    for (const entry of pending) {
      const token = minted.tokens.get(entry.scope);
      if (token === undefined) {
        ungranted.push(entry);
      } else {
        validated.push({ entry, token });
      }
    }
    if (ungranted.length > 0) {
      failOrgScopeMints(ungranted, new UtsAuthError('issuer'));
    }
    if (validated.length === 0) {
      // eslint-disable-next-line no-continue -- rejected requests do not block the next chunk.
      continue;
    }
    // eslint-disable-next-line no-await-in-loop -- each chunk commits before the next mint request.
    const issued = await navigator.locks.request(
      utsOrgSessionStore(target.environment),
      { mode: 'shared' },
      async () => {
        const current = await readOrgSession(target.environment, accountId, organizationId);
        if (!isActiveGrant(current, expected)) {
          clearGrantCache(org, target, expected);
          return;
        }
        if ((orgCacheEpochs.get(org) ?? 0) !== epoch) {
          return;
        }
        if (!verifiedOrgGrants.has(grantKey(org, target, expected))) {
          rememberVerifiedOrgGrant(org, target, expected, current);
        }
        for (const { entry, token } of validated) {
          setOrgToken(org, target, expected, entry.scope, {
            expiresAt: token.expiresAt,
            grantId: expected.grantId,
            token: token.token,
          });
        }
        return validated;
      }
    );
    if (issued === undefined) {
      failOrgScopeMints(remaining, new UtsAuthError('expired'));
      return;
    }
    for (const { entry, token } of issued) {
      for (const waiter of entry.waiters) {
        waiter.resolve(token.token);
      }
      releaseOrgScopeMint(entry);
    }
  }
}

async function startOrgBatch(batch: PendingOrgBatch): Promise<void> {
  let plan: OrgBatchPlan | null = null;
  try {
    plan =
      (await navigator.locks.request(
        utsOrgSessionStore(batch.target.environment),
        { mode: 'shared', signal: batch.controller.signal },
        () => claimOrgBatch(batch)
      )) ?? null;
    if (plan !== null) {
      await mintOrgBatch(plan);
    }
  } catch (error) {
    if (pendingOrgBatches.get(batch.key) === batch) {
      pendingOrgBatches.delete(batch.key);
    }
    if (plan !== null) {
      releaseOrgScopeMints(plan.missing);
    }
    if (
      !batch.controller.signal.aborted &&
      error instanceof UtsAuthError &&
      error.reason === 'expired'
    ) {
      let expired = false;
      try {
        expired = await expireOrgGrantIfCurrent(
          batch.target,
          batch.accountId,
          batch.organizationId,
          batch.expected
        );
      } catch {
        // The stored grant is already refused; its caller still gets the expiry answer.
      }
      if (!expired) {
        clearGrantCache(batch.org, batch.target, batch.expected);
      }
    }
    if (plan === null) {
      for (const waiter of batch.waiters) {
        waiter.reject(error);
      }
    } else {
      rejectOrgScopeMints(plan.missing, error);
    }
  } finally {
    if (plan !== null) {
      releaseOrgMint(plan.org);
    }
  }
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
  if (signal.aborted) {
    // eslint-disable-next-line typescript/prefer-promise-reject-errors -- propagate the AbortSignal's exact abort reason.
    return Promise.reject(signal.reason);
  }
  const org = orgKey(target.environment, accountId, organizationId);
  subscribeOrgSessionChanges(target.environment);
  if (liveVerifiedOrgGrant(org, target, expected) !== undefined) {
    const cached = liveOrgAccessToken(org, target, expected, scope);
    if (cached !== undefined) {
      return Promise.resolve(cached);
    }
  }
  return new Promise<string>((resolve, reject) => {
    const key = grantKey(org, target, expected);
    let batch = pendingOrgBatches.get(key);
    let created = false;
    if (batch === undefined) {
      batch = {
        accountId,
        claimed: false,
        controller: new AbortController(),
        expected,
        key,
        org,
        organizationId,
        target,
        waiters: new Set(),
      };
      pendingOrgBatches.set(key, batch);
      created = true;
    }
    const activeBatch = batch;
    let settled = false;
    const waiter: OrgBatchWaiter = {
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
        if (pendingOrgBatches.get(key) === activeBatch) {
          pendingOrgBatches.delete(key);
        }
        activeBatch.controller.abort(ORG_BATCH_ABORT_REASON);
      }
    }
    signal.addEventListener('abort', onAbort, { once: true });
    activeBatch.waiters.add(waiter);
    if (created) {
      void startOrgBatch(activeBatch);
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
