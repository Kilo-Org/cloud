import {
  PAT_HASH_PATTERN,
  type UtsBotKeyLookupResult,
  type UtsPatLookupResult,
} from '@kilocode/uts-contracts';
import { PAT_LOOKUP_TIMEOUT_MS } from '@kilocode/verify';
import { z } from 'zod';
import {
  type IdentityStore,
  type WaitUntil,
  IdentityStoreError,
  withIdentityStore,
} from '../db/client';
import { type PatLookupTarget, lookupBotKey, lookupPat } from '../db/lookups';
import type { Env } from '../env';
import {
  resolvePersonalDomainSsoMode,
  type PersonalDomainSsoMode,
} from '../grants/personal-domain-sso-mode';
import { personalGrantSsoAllows, resolveObservePersonalDomainSso } from '../grants/personal-sso';
import {
  type OrgAuthority,
  type SsoAuthority,
  ssoAuthorityForConnection,
  ssoAuthorityForDomain,
} from '../sso-authority/ports';
import { mailboxDomain } from '../subjects/credential-authority';
import { orgAuthorityUnavailable, originalConnectionLive } from '../subjects/selected-sso';
import { hashOfHex } from './format';

/**
 * The PAT lookup at UTS (design 5.2, 7): one `uts.lookup_pat` statement through the PAT
 * Hyperdrive config, which serves nothing else, so a lookup flood cannot starve sign-in. A lookup
 * finds only a live PAT of an active account; `not_found` covers unknown, revoked and expired PATs
 * and PATs of blocked accounts alike. Each mint isolate runs at most `inFlightCap` lookups at once
 * and answers `rate_limited` above that, before it opens a connection; the PAT config's own
 * connection limit bounds the lookups that reach Postgres at once over all isolates. The cap is
 * min(100, 3 × `PAT_LOOKUP_CONNECTIONS`) (`patLookupsInFlight` in src/env.ts, design 3), so one
 * isolate queues at most 3 lookups per PAT config connection.
 */

/** Seconds a verifier waits after a `rate_limited` answer. */
const RATE_LIMITED_RETRY_SECONDS = 1;
/** Seconds a verifier waits after the identity store failed. */
const UNAVAILABLE_RETRY_SECONDS = 2;
/** Seconds a verifier waits when this environment has no PAT config bound, or refuses it. */
export const UNSERVED_RETRY_SECONDS = 60;

export type PatRow = {
  patId: string;
  accountId: string;
  audience: string;
  scope: string;
  scopes?: readonly string[];
  orgId: string | null;
  ssoOrg?: string | null;
  ssoConnectionId?: string | null;
  primaryEmail?: string | null;
  expiresAt: Date;
};

/** Lookup for an account's primary email when the PAT lookup row does not carry it directly. */
export type PatAccountEmailLookup = (
  accountId: string,
  deadlineMs?: number
) => Promise<string | null>;

const PrimaryEmailRowSchema = z.object({ primary_email: z.string().nullable() });

/** Reads one account's primary email within the remaining lookup budget. */
export function accountPrimaryEmailLookup(
  connectionString: string,
  context: WaitUntil,
  table: 'uts_read.accounts' | 'uts.accounts'
): PatAccountEmailLookup {
  return async (accountId, deadlineMs) => {
    const budgetMs = lookupBudgetMs(deadlineMs);
    return withIdentityStore(
      connectionString,
      context,
      async store => {
        const row = await store.maybeOne(
          { text: `SELECT primary_email FROM ${table} WHERE id = $1`, values: [accountId] },
          PrimaryEmailRowSchema
        );
        return row?.primary_email ?? null;
      },
      {
        connectionTimeoutMillis: budgetMs,
        connectDeadlineMillis: budgetMs,
        operationDeadlineMillis: budgetMs,
      }
    );
  };
}

/** One lookup by the raw SHA-256; throws `IdentityStoreError` when the identity store fails. */
export type PatLookupStore = (hash: Uint8Array, deadlineMs?: number) => Promise<PatRow | null>;

export type BotKeyRow = {
  botKeyId: string;
  orgId: string;
  botUserId?: string;
  audience: string;
  scope: string;
  validUntil: Date;
};

/** One bot key lookup by the raw SHA-256; throws `IdentityStoreError` on a store failure. */
export type BotKeyLookupStore = (
  hash: Uint8Array,
  deadlineMs?: number
) => Promise<BotKeyRow | null>;

/**
 * A lookup that has not answered after this long answers `unavailable`, connecting included.
 * `pg`'s own `connectionTimeoutMillis` cannot end a hung connect on a Workers socket: on timeout
 * it destroys the socket, and `pg-cloudflare` ends a socket by first writing to it, which waits
 * for a connect that never completes. So the deadline races the whole lookup instead.
 */
export const PAT_LOOKUP_DEADLINE_MS = PAT_LOOKUP_TIMEOUT_MS;
/**
 * Upper bound on a direct (non-`waitUntil`) observe-mode personal-domain SSO probe, so slow or
 * throwing Web/replica responses can never exhaust `PAT_LOOKUP_DEADLINE_MS` or return 503.
 */
export const PAT_OBSERVE_DOMAIN_SSO_TIMEOUT_MS = 500;

/**
 * How long a lookup holds its in-flight slot at most: twice its deadline. Workers cancels the work
 * of a request whose client went away, and a cancelled lookup's promises never settle, so its
 * `finally` never runs; the slot then lapses here instead of staying taken for the life of the
 * isolate.
 */
export const PAT_LOOKUP_LEASE_MS = 2 * PAT_LOOKUP_DEADLINE_MS;

/** The one answer of one hash lookup, whichever kind of credential it names. */
type LookupOutcome<Row> =
  | { status: 'row'; row: Row }
  | { status: 'not_found' }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'unavailable'; retryAfterSeconds: number };

/** Initial delay before a coalesced lookup re-reads the in-flight slot it waits on. */
const INFLIGHT_POLL_MIN_MS = 1;
/** Upper bound on the exponential backoff between in-flight slot re-reads. */
const INFLIGHT_POLL_MAX_MS = 100;
/**
 * Upper bound on the wave-chain map entries one limiter retains. A cancelled waiter may never
 * resume to leave its chain, so the map keeps at most this many entries (and drops entries past
 * their TTL first) to stay bounded regardless of traffic.
 */
export const MAX_LOOKUP_CHAINS = 128;

/**
 * One in-flight lookup, as plain data: the request that owns it publishes its outcome here, and
 * a concurrent request for the same hash polls the slot instead of opening a second connection.
 * A positive row is shared only with waiters whose arrival sequence is at most `querySeq`, so
 * the store query started after they arrived and observes revocations committed before then.
 * Waiters queued behind a settled wave follow its plain-data `replacement` link to the next
 * wave, which survives that wave leaving the live map. No promise is ever stored, because
 * Workers promises do not cross requests, and the slot is deleted the moment its owner
 * settles, so a finished lookup never answers a later one: every lookup after completion reads
 * the store and its live revocation state again.
 */
export type LookupInflight = {
  startedAt: number;
  done: boolean;
  outcome: LookupOutcome<unknown> | undefined;
  querySeq?: number;
  deadlineAt?: number;
  replacement?: LookupInflight;
  chain?: LookupChain;
};

/**
 * The plain-data handoff chain of waves for one in-flight key. `waiters` counts callers
 * currently waiting anywhere in the chain; the limiter keeps the chain discoverable to new
 * wave installers while it is positive and drops it as soon as the last waiter leaves.
 */
type LookupChain = {
  waiters: number;
  tail: LookupInflight;
};

/**
 * In-flight lookups of one isolate, as plain data: each holds a lease, keyed by a number, that
 * names when it started. Leases past `PAT_LOOKUP_LEASE_MS` no longer count. The in-flight slots
 * coalesce concurrent lookups of one hash onto one store query; their leases still count
 * against the cap until they settle.
 */
export type LookupLimiter = {
  leases: Map<number, number>;
  nextLease: number;
  inflight: Map<string, LookupInflight>;
  nextArrival?: number;
  chains?: Map<string, LookupChain>;
};

export function lookupLimiter(): LookupLimiter {
  return {
    leases: new Map(),
    nextLease: 0,
    inflight: new Map(),
    nextArrival: 0,
    chains: new Map(),
  };
}

const ISOLATE_LIMITER = lookupLimiter();

const TIMED_OUT = Symbol('timed out');

function slotDeadline(slot: LookupInflight): number {
  return Math.min(
    slot.deadlineAt ?? Number.POSITIVE_INFINITY,
    slot.startedAt + PAT_LOOKUP_DEADLINE_MS
  );
}

/** Drops lapsed or abandoned wave chains and bounds the map when cancelled waiters accumulate. */
function pruneLookupChains(limiter: LookupLimiter, now: number): void {
  const chains = limiter.chains;
  if (chains === undefined || chains.size === 0) return;
  for (const [key, chain] of chains) {
    // A cancelled waiter may never resume to leave its chain; drop chains with no waiters or
    // whose latest wave is past every waiter's possible deadline so this isolate state cannot
    // grow without bound.
    if (chain.waiters <= 0 || now >= slotDeadline(chain.tail) + PAT_LOOKUP_DEADLINE_MS) {
      chains.delete(key);
    }
  }
  for (const key of chains.keys()) {
    if (chains.size <= MAX_LOOKUP_CHAINS) break;
    chains.delete(key);
  }
}

function lookupDeadlineError(): IdentityStoreError {
  return new IdentityStoreError('retryable', {
    sqlState: undefined,
    constraint: undefined,
    table: undefined,
    systemCode: 'ETIMEDOUT',
  });
}

/** Clamps a caller's remaining lookup budget to a positive, bounded connect/query deadline. */
function lookupBudgetMs(deadlineMs: number | undefined): number {
  if (deadlineMs === undefined || !Number.isFinite(deadlineMs)) {
    return PAT_LOOKUP_DEADLINE_MS;
  }
  return Math.min(PAT_LOOKUP_DEADLINE_MS, Math.max(1, deadlineMs));
}

/**
 * Opens one connection for one lookup and closes it in the background, bounding the combined
 * connect and query time by the caller's remaining lookup budget so a stalled PAT connection
 * cannot outlive the lookup deadline and pin the PAT Hyperdrive pool.
 */
function identityStoreLookup<Row>(
  connectionString: string,
  context: WaitUntil,
  work: (store: IdentityStore, hash: Uint8Array) => Promise<Row | null>
): (hash: Uint8Array, deadlineMs?: number) => Promise<Row | null> {
  return (hash, deadlineMs) => {
    const budgetMs = lookupBudgetMs(deadlineMs);
    const deadlineAt = Date.now() + budgetMs;
    return withIdentityStore(
      connectionString,
      context,
      async store => {
        const remainingMs = deadlineAt - Date.now();
        if (remainingMs <= 0) throw lookupDeadlineError();
        const timedOut = Promise.withResolvers<never>();
        const timer = setTimeout(() => timedOut.reject(lookupDeadlineError()), remainingMs);
        try {
          return await Promise.race([work(store, hash), timedOut.promise]);
        } finally {
          clearTimeout(timer);
        }
      },
      {
        connectionTimeoutMillis: budgetMs,
        connectDeadlineMillis: budgetMs,
        operationDeadlineMillis: budgetMs,
      }
    );
  };
}

/** The PAT config as the mint Worker sees it: bound once the environment provisions it. */
export type PatStoreBinding =
  | { kind: 'unprovisioned' }
  | { kind: 'ready'; connectionString: string };

export function patStoreBinding(env: Pick<Env, 'IDENTITY_STORE_PAT'>): PatStoreBinding {
  return env.IDENTITY_STORE_PAT === undefined
    ? { kind: 'unprovisioned' }
    : { kind: 'ready', connectionString: env.IDENTITY_STORE_PAT.connectionString };
}

/** Each lookup opens one connection through the PAT config and closes it in the background. */
export function identityStorePatLookup(
  connectionString: string,
  context: WaitUntil,
  target?: PatLookupTarget
): PatLookupStore {
  return identityStoreLookup(connectionString, context, async (store, hash) => {
    const row = await lookupPat(store, hash, target);
    return row === null
      ? null
      : {
          patId: row.pat_id,
          accountId: row.account_id,
          audience: row.audience,
          scope: row.scope,
          scopes: row.scopes,
          orgId: row.org_id,
          ssoOrg: row.sso_organization_id,
          ssoConnectionId: row.sso_connection_id,
          primaryEmail: row.primary_email,
          expiresAt: row.expires_at,
        };
  });
}

/**
 * One hash lookup with at most `inFlightCap` of this isolate in flight at `now`. The admission
 * check and the lease are taken before the first await, and a lease is held while polling too,
 * so the cap counts every lookup that has not answered, coalesced or not. A lookup whose hash
 * is already in flight waits on that lookup's slot (bounded by the lookup deadline) and shares
 * its non-positive outcome instead of opening a second connection; a positive row is shared
 * only with waiters that arrived before the owner's store query started, so they observe
 * revocations committed before they arrived. Later waiters coalesce into the next wave instead
 * of each running its own query. A slot past its deadline is abandoned and the waiter runs its
 * own lookup.
 */
async function lookupHash<Row>(
  event: 'pat_lookup' | 'bot_key_lookup',
  hash: string,
  store: (hash: Uint8Array, deadlineMs?: number) => Promise<Row | null>,
  inFlightCap: number,
  limiter: LookupLimiter,
  now: number,
  targetKey = '',
  checkRow?: (row: Row, remainingMs: number) => Promise<Row | null>
): Promise<LookupOutcome<Row>> {
  if (!PAT_HASH_PATTERN.test(hash)) return { status: 'not_found' };
  // Keep lease bookkeeping and in-flight slot deadlines on one clock anchored at `now` so
  // simulated-time tests and real-time timers stay consistent.
  const clockOffset = now - Date.now();
  const currentTime = () => Date.now() + clockOffset;
  const callerDeadline = now + PAT_LOOKUP_DEADLINE_MS;
  for (const [lease, startedAt] of limiter.leases) {
    if (now - startedAt >= PAT_LOOKUP_LEASE_MS) limiter.leases.delete(lease);
  }
  for (const [key, slot] of limiter.inflight) {
    if (now >= slotDeadline(slot)) limiter.inflight.delete(key);
  }
  pruneLookupChains(limiter, now);
  if (limiter.leases.size >= inFlightCap) {
    return { status: 'rate_limited', retryAfterSeconds: RATE_LIMITED_RETRY_SECONDS };
  }
  const lease = limiter.nextLease;
  limiter.nextLease += 1;
  limiter.leases.set(lease, now);
  const arrivalSeq = limiter.nextArrival ?? 0;
  limiter.nextArrival = arrivalSeq + 1;
  const inflightKey = `${event}:${targetKey}:${hash}`;
  // A timed-out lookup's remaining work keeps running, so its lease stays taken until that work
  // settles; the lease lapse above still bounds a lookup whose promises never settle.
  let held = false;
  const holdLeaseUntilSettled = (pending: Promise<unknown>): void => {
    held = true;
    void pending.then(
      () => limiter.leases.delete(lease),
      () => limiter.leases.delete(lease)
    );
  };
  let waiterChain: LookupChain | undefined;
  const chains = (limiter.chains ??= new Map<string, LookupChain>());
  const joinChain = (target: LookupInflight): void => {
    let chain = target.chain;
    if (chain === undefined) {
      chain = { waiters: 0, tail: target };
      target.chain = chain;
    }
    // Refresh the entry's insertion order and enforce the map's hard cap. Oldest chains are
    // dropped first; a waiter keeps its own local chain reference so its handoff still works.
    chains.delete(inflightKey);
    chains.set(inflightKey, chain);
    while (chains.size > MAX_LOOKUP_CHAINS) {
      const oldest = chains.keys().next().value;
      if (oldest === undefined || oldest === inflightKey) break;
      chains.delete(oldest);
    }
    chain.waiters += 1;
    waiterChain = chain;
  };
  const leaveChain = (): void => {
    if (waiterChain === undefined) return;
    waiterChain.waiters -= 1;
    if (waiterChain.waiters <= 0 && chains.get(inflightKey) === waiterChain) {
      chains.delete(inflightKey);
    }
    waiterChain = undefined;
  };
  try {
    const waitOnSlot = async (target: LookupInflight): Promise<LookupOutcome<Row> | null> => {
      const waitUntil = Math.min(slotDeadline(target), callerDeadline);
      let pollMs = INFLIGHT_POLL_MIN_MS;
      while (!target.done) {
        const remainingMs = waitUntil - currentTime();
        if (remainingMs <= 0) break;
        const slept = Promise.withResolvers<void>();
        setTimeout(slept.resolve, Math.min(pollMs, remainingMs));
        await slept.promise;
        pollMs = Math.min(pollMs * 2, INFLIGHT_POLL_MAX_MS);
      }
      if (target.done && target.outcome !== undefined) {
        // A positive outcome is shared only when this waiter arrived before the owner's query
        // started, so the read observes any revocation committed before the waiter arrived,
        // and only while this caller's own deadline has not elapsed. A clamped timer can still
        // fire late, so check the deadline at acceptance time. Negative/unavailable outcomes
        // (no credential to resurrect) always coalesce.
        if (target.outcome.status === 'row') {
          if (currentTime() >= callerDeadline) return null;
          return target.querySeq !== undefined && arrivalSeq <= target.querySeq
            ? (target.outcome as LookupOutcome<Row>)
            : null;
        }
        return target.outcome as LookupOutcome<Row>;
      }
      return null;
    };
    // A waiter that gave up only because its own caller deadline elapsed must not evict another
    // request's still-live slot; only a done or deadline-lapsed slot may be removed.
    const dropIfStale = (target: LookupInflight): void => {
      if (limiter.inflight.get(inflightKey) !== target) return;
      if (target.done || currentTime() >= slotDeadline(target)) {
        limiter.inflight.delete(inflightKey);
      }
    };
    // Waiters that arrived after a live wave's query started never reuse its positive row.
    // They follow plain-data `replacement` links to the next wave (which remain reachable
    // after that wave leaves the live map) or join the live slot in the map, so an initial
    // burst of concurrent live lookups runs one wave followed by one shared wave rather than
    // serializing pairs or letting every remaining waiter query at once.
    let awaited: LookupInflight | undefined;
    while (currentTime() < callerDeadline) {
      let target = awaited?.replacement;
      if (target === undefined) {
        const live = limiter.inflight.get(inflightKey);
        if (
          live !== undefined &&
          live !== awaited &&
          !live.done &&
          currentTime() < slotDeadline(live)
        ) {
          target = live;
        }
      }
      if (target === undefined) break;
      if (waiterChain === undefined) joinChain(target);
      const shared = await waitOnSlot(target);
      if (shared !== null) return shared;
      awaited = target;
      if (currentTime() >= callerDeadline) break;
      if (target.done || currentTime() >= slotDeadline(target)) {
        dropIfStale(target);
      } else {
        break;
      }
    }
    leaveChain();
    const remainingMs = callerDeadline - currentTime();
    if (remainingMs <= 0) {
      return { status: 'unavailable', retryAfterSeconds: UNAVAILABLE_RETRY_SECONDS };
    }
    const slot: LookupInflight = {
      startedAt: currentTime(),
      done: false,
      outcome: undefined,
      deadlineAt: callerDeadline,
    };
    const activeChain = chains.get(inflightKey);
    if (activeChain !== undefined) {
      activeChain.tail.replacement = slot;
      activeChain.tail = slot;
      slot.chain = activeChain;
    } else {
      slot.chain = { waiters: 0, tail: slot };
    }
    limiter.inflight.set(inflightKey, slot);
    slot.querySeq = (limiter.nextArrival ?? 0) - 1;
    let outcome: LookupOutcome<Row>;
    const deadline = Promise.withResolvers<typeof TIMED_OUT>();
    const timer = setTimeout(() => deadline.resolve(TIMED_OUT), remainingMs);
    try {
      const pending = store(hashOfHex(hash), remainingMs);
      const answer = await Promise.race([pending, deadline.promise]);
      if (answer === TIMED_OUT) {
        holdLeaseUntilSettled(pending);
        console.error(JSON.stringify({ event: `uts.${event}.timed_out` }));
        outcome = { status: 'unavailable', retryAfterSeconds: UNAVAILABLE_RETRY_SECONDS };
      } else if (answer === null) {
        outcome = { status: 'not_found' };
      } else if (checkRow === undefined) {
        outcome = { status: 'row', row: answer };
      } else {
        const checkRemainingMs = callerDeadline - currentTime();
        if (checkRemainingMs <= 0) {
          console.error(JSON.stringify({ event: `uts.${event}.timed_out` }));
          outcome = { status: 'unavailable', retryAfterSeconds: UNAVAILABLE_RETRY_SECONDS };
        } else {
          const checkedPending = checkRow(answer, checkRemainingMs);
          const checked = await Promise.race([checkedPending, deadline.promise]);
          if (checked === TIMED_OUT) {
            holdLeaseUntilSettled(checkedPending);
            console.error(JSON.stringify({ event: `uts.${event}.timed_out` }));
            outcome = { status: 'unavailable', retryAfterSeconds: UNAVAILABLE_RETRY_SECONDS };
          } else {
            outcome = checked === null ? { status: 'not_found' } : { status: 'row', row: checked };
          }
        }
      }
    } catch (error) {
      console.error(
        JSON.stringify({
          event: `uts.${event}.failed`,
          failure: error instanceof IdentityStoreError ? error.failure : 'unexpected',
          sqlState: error instanceof IdentityStoreError ? error.sqlState : undefined,
          systemCode: error instanceof IdentityStoreError ? error.systemCode : undefined,
        })
      );
      outcome = { status: 'unavailable', retryAfterSeconds: UNAVAILABLE_RETRY_SECONDS };
    } finally {
      clearTimeout(timer);
    }
    slot.outcome = outcome;
    slot.done = true;
    if (limiter.inflight.get(inflightKey) === slot) limiter.inflight.delete(inflightKey);
    return outcome;
  } finally {
    leaveChain();
    if (!held) limiter.leases.delete(lease);
  }
}

/** Deterministic coalescing key for a PAT or bot-key lookup target so distinct routes never share a slot. */
export function patTargetKey(target: PatLookupTarget): string {
  return `${target.audience}:${target.scope ?? ''}:${[...(target.scopes ?? [])].sort().join(',')}`;
}

/**
 * The answer for `hash`, the lowercase-hex SHA-256 of the whole PAT. When a PAT was minted under
 * a WorkOS SSO connection, that connection must still be live and its authority port present;
 * a disabled, deleted, misconfigured, or rotated connection answers `not_found`, and an
 * authority read that cannot answer within the lookup budget answers retryable unavailable.
 */
export type PatLookupSsoOptions = {
  personalDomainSsoMode?: PersonalDomainSsoMode;
  primaryEmailLookup?: PatAccountEmailLookup;
  /**
   * When provided in `observe` mode, personal-domain SSO telemetry runs asynchronously in the
   * background so personal PAT lookups never pay extra synchronous DB/HTTP latency or 503.
   */
  waitUntil?: WaitUntil;
  /** Override for the bounded fail-open timeout used in direct (non-`waitUntil`) `observe` probes. */
  observeTimeoutMs?: number;
};

const OBSERVE_DOMAIN_SSO_TIMEOUT = Symbol('observe-pat-domain-sso-timeout');

/** Runs an `observe`-mode personal-domain SSO probe fail-open under a short deadline. */
async function probeObserveDomainSso(
  row: PatRow,
  connection: string | null,
  organization: string | null,
  sessionSso: OrgAuthority | null | undefined,
  ssoAuthority: SsoAuthority | undefined,
  options: PatLookupSsoOptions
): Promise<void> {
  const timeoutMs = options.observeTimeoutMs ?? PAT_OBSERVE_DOMAIN_SSO_TIMEOUT_MS;
  const controller = new AbortController();
  const deadlineAt = Date.now() + timeoutMs;
  let didTimeOut = false;
  const timedOut = Promise.withResolvers<typeof OBSERVE_DOMAIN_SSO_TIMEOUT>();
  const triggerTimeout = () => {
    if (didTimeOut) return;
    didTimeOut = true;
    const error = new Error('Observe-mode personal domain SSO probe timed out');
    error.name = 'TimeoutError';
    controller.abort(error);
    timedOut.resolve(OBSERVE_DOMAIN_SSO_TIMEOUT);
  };
  const resolveDomain = async (): Promise<
    OrgAuthority | null | undefined | typeof OBSERVE_DOMAIN_SSO_TIMEOUT
  > => {
    let primaryEmail: string | null | undefined = row.primaryEmail;
    if (primaryEmail === undefined && options.primaryEmailLookup !== undefined) {
      if (didTimeOut || controller.signal.aborted) return OBSERVE_DOMAIN_SSO_TIMEOUT;
      if (Date.now() >= deadlineAt) {
        triggerTimeout();
        return OBSERVE_DOMAIN_SSO_TIMEOUT;
      }
      primaryEmail = await options.primaryEmailLookup(row.accountId, timeoutMs);
      if (didTimeOut || controller.signal.aborted) return OBSERVE_DOMAIN_SSO_TIMEOUT;
      if (Date.now() >= deadlineAt) {
        triggerTimeout();
        return OBSERVE_DOMAIN_SSO_TIMEOUT;
      }
    }
    const domain = primaryEmail == null ? null : mailboxDomain(primaryEmail);
    if (domain === null) return null;
    if (ssoAuthority === undefined) return undefined;
    if (didTimeOut || controller.signal.aborted) return undefined;
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) {
      triggerTimeout();
      return OBSERVE_DOMAIN_SSO_TIMEOUT;
    }
    const resolved = await resolveObservePersonalDomainSso(ssoAuthority, domain, {
      timeoutMs: remainingMs,
      signal: controller.signal,
    });
    if (resolved.kind === 'timeout') {
      return resolved.fromBackoff ? undefined : OBSERVE_DOMAIN_SSO_TIMEOUT;
    }
    return resolved.authority;
  };
  let domainSso: OrgAuthority | null | undefined;
  const timer = setTimeout(triggerTimeout, timeoutMs);
  try {
    const lookup = Promise.resolve()
      .then(() => resolveDomain())
      .catch(
        (error: unknown): OrgAuthority | null | undefined | typeof OBSERVE_DOMAIN_SSO_TIMEOUT => {
          if (error instanceof Error && error.name === 'TimeoutError') {
            triggerTimeout();
            return OBSERVE_DOMAIN_SSO_TIMEOUT;
          }
          return { kind: 'unavailable' };
        }
      );
    const raced = await Promise.race([lookup, timedOut.promise]);
    if (raced === OBSERVE_DOMAIN_SSO_TIMEOUT || didTimeOut) {
      console.warn(
        JSON.stringify({
          event: 'uts.grant.personal_domain_sso_timeout',
          flow: 'pat_lookup',
          mode: 'observe',
          hasProof: connection !== null,
          clientKind: 'first_party',
          timeoutMs,
        })
      );
      return;
    }
    domainSso = raced;
  } catch {
    domainSso = { kind: 'unavailable' };
  } finally {
    clearTimeout(timer);
  }
  personalGrantSsoAllows(
    { mode: 'observe', sessionSso, domainSso },
    { connection, organization },
    { flow: 'pat_lookup', clientKind: 'first_party', grantId: row.patId }
  );
}

export async function lookupPatHash(
  hash: string,
  store: PatLookupStore,
  inFlightCap: number,
  limiter: LookupLimiter = ISOLATE_LIMITER,
  now: number = Date.now(),
  targetKey?: string,
  ssoAuthority?: SsoAuthority,
  options: PatLookupSsoOptions = {}
): Promise<UtsPatLookupResult> {
  const mode = resolvePersonalDomainSsoMode(options.personalDomainSsoMode);
  const checkRow = async (row: PatRow, remainingMs: number): Promise<PatRow | null> => {
    const connection = row.ssoConnectionId ?? null;
    const organization = row.ssoOrg ?? null;
    if (connection === null && organization !== null) orgAuthorityUnavailable();
    if (row.orgId !== null) {
      if (connection === null) return row;
      if (ssoAuthority === undefined) orgAuthorityUnavailable();
      const sessionSso = await ssoAuthorityForConnection(ssoAuthority, connection);
      return originalConnectionLive(sessionSso, { connection, organization }) ? row : null;
    }
    // Personal PAT (`orgId === null`): always enforce a live original SSO connection synchronously.
    let sessionSso: OrgAuthority | null = null;
    if (connection !== null) {
      if (ssoAuthority === undefined) orgAuthorityUnavailable();
      sessionSso = await ssoAuthorityForConnection(ssoAuthority, connection);
    }
    if (!originalConnectionLive(sessionSso, { connection, organization })) return null;
    // In `observe` mode, personal-domain SSO telemetry MUST stay 100% user-transparent: never
    // block the PAT lookup response on a second DB query or an 18 s Web HTTP call that could
    // exhaust `PAT_LOOKUP_DEADLINE_MS` and cause 503s. Run in `waitUntil` when available, or
    // fail-open under a tight bounded timeout otherwise.
    if (mode === 'observe') {
      const needsProbe = row.primaryEmail !== undefined || options.primaryEmailLookup !== undefined;
      if (needsProbe) {
        const probe = probeObserveDomainSso(
          row,
          connection,
          organization,
          sessionSso,
          ssoAuthority,
          options
        );
        if (options.waitUntil !== undefined) {
          options.waitUntil.waitUntil(probe.catch(() => undefined));
        } else {
          await probe;
        }
      }
      return row;
    }
    // `enforce` mode: evaluate primary-email domain SSO synchronously and fail closed.
    let primaryEmail: string | null | undefined = row.primaryEmail;
    if (primaryEmail === undefined && options.primaryEmailLookup !== undefined) {
      primaryEmail = await options.primaryEmailLookup(row.accountId, remainingMs);
    }
    const domain = primaryEmail == null ? null : mailboxDomain(primaryEmail);
    const domainSso: OrgAuthority | null | undefined =
      domain === null
        ? null
        : ssoAuthority === undefined
          ? undefined
          : await ssoAuthorityForDomain(ssoAuthority, domain, { allowCachedDomainMiss: true });
    return personalGrantSsoAllows(
      { mode: 'enforce', sessionSso, domainSso },
      { connection, organization },
      { flow: 'pat_lookup', clientKind: 'first_party', grantId: row.patId }
    )
      ? row
      : null;
  };
  const answer = await lookupHash(
    'pat_lookup',
    hash,
    store,
    inFlightCap,
    limiter,
    now,
    targetKey,
    checkRow
  );
  if (answer.status !== 'row') return answer;
  const { row } = answer;
  const scopes = row.scopes !== undefined && row.scopes.length > 0 ? [...row.scopes] : [row.scope];
  return {
    status: 'found',
    record: {
      patId: row.patId,
      subject: row.accountId,
      audience: row.audience,
      scope: row.scope,
      scopes,
      org: row.orgId,
      ssoOrg: row.ssoOrg ?? null,
      expiresAt: Math.floor(row.expiresAt.getTime() / 1000),
    },
  };
}

/** The answer for `hash`, the lowercase-hex SHA-256 of the whole org bot key. */
export async function lookupBotKeyHash(
  hash: string,
  store: BotKeyLookupStore,
  inFlightCap: number,
  limiter: LookupLimiter = ISOLATE_LIMITER,
  now: number = Date.now(),
  targetKey?: string
): Promise<UtsBotKeyLookupResult> {
  const answer = await lookupHash(
    'bot_key_lookup',
    hash,
    store,
    inFlightCap,
    limiter,
    now,
    targetKey
  );
  if (answer.status !== 'row') return answer;
  const { row } = answer;
  return {
    status: 'found',
    record: {
      botKeyId: row.botKeyId,
      org: row.orgId,
      ...(row.botUserId ? { botUserId: row.botUserId } : {}),
      audience: row.audience,
      scope: row.scope,
      validUntil: Math.floor(row.validUntil.getTime() / 1000),
    },
  };
}

/** Each bot key lookup opens one connection through the PAT config and closes it in the background. */
export function identityStoreBotKeyLookup(
  connectionString: string,
  context: WaitUntil,
  target?: PatLookupTarget
): BotKeyLookupStore {
  return identityStoreLookup(connectionString, context, async (store, hash) => {
    const row = await lookupBotKey(store, hash, target);
    return row === null
      ? null
      : {
          botKeyId: row.bot_key_id,
          orgId: row.org_id,
          ...(row.bot_user_id ? { botUserId: row.bot_user_id } : {}),
          audience: row.audience,
          scope: row.scope,
          validUntil: row.valid_until,
        };
  });
}
