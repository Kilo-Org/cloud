import { createHash } from 'node:crypto';
import type { WaitUntil } from '../db/client';
import type { OrgBinding } from '../sso-authority/prefetch';
import {
  AUTHORITY_CALL_DEADLINE_MS,
  browserSessionProofMatches,
  proofMatches,
  requiresSsoAuthority,
  ssoAuthorityForConnection,
  ssoAuthorityForDomain,
  type AuthorityPorts,
  type OrgAuthority,
} from '../sso-authority/ports';
import { mailboxDomain } from '../subjects/credential-authority';
import {
  DEFAULT_PERSONAL_DOMAIN_SSO_MODE,
  type PersonalDomainSsoMode,
} from './personal-domain-sso-mode';
import {
  localSsoActivation,
  orgAuthorityUnavailable,
  originalConnectionLive,
  type OrgProof,
} from '../subjects/selected-sso';

export type { PersonalDomainSsoMode } from './personal-domain-sso-mode';

/**
 * The SSO answers a grant statement resolved before its transaction, for a grant that binds no
 * organization. `sessionSso` is the live authority of the WorkOS connection the grant's stored
 * proof names (null when the proof names none, undefined when no pre-read resolved it);
 * `domainSso` is the live authority of the organization whose policy holds the account's
 * primary-email domain (null when the binding read no account, undefined likewise).
 */
export type PersonalGrantSso = {
  mode: PersonalDomainSsoMode;
  sessionSso: OrgAuthority | null | undefined;
  domainSso: OrgAuthority | null | undefined;
  /**
   * The binding pre-read found no approved grant. A device-code exchange that then finds an
   * approved code rolls back and re-reads its binding instead of deciding on the empty pre-read.
   */
  bindingMissing?: true;
};

/** The personal answers of a statement that resolved none: every check below is skipped. */
export const noPersonalGrantSso: PersonalGrantSso = {
  mode: DEFAULT_PERSONAL_DOMAIN_SSO_MODE,
  sessionSso: undefined,
  domainSso: undefined,
};

export type PersonalGrantFlow =
  | 'authorization_code'
  | 'web_authorization_code'
  | 'device_code'
  | 'first_party_refresh'
  | 'third_party_refresh'
  | 'introspection'
  | 'ticket'
  | 'web_session_ticket'
  | 'browser_token'
  | 'home_widget'
  | 'delegated_exchange'
  | 'worktree_grant'
  | 'workspace_sidebar_grant'
  | 'preview_session'
  | 'workflow_grant'
  | 'pat_create'
  | 'pat_lookup';

/**
 * The personal-grant SSO answers of one binding, read before its transaction like every other
 * authority: the original connection's live authority where the binding's stored proof names
 * one, and the primary-email domain's authority. The domain answer comes from the same live
 * resolve `requiredSsoOrganization` wraps, kept whole because the statement compares the stored
 * proof against its connections (`proofMatches`). A binding that found no grant answers an
 * unavailable domain and marks the pre-read missing, so a grant the transaction then finds cannot
 * pass unchecked under `enforce` and the device exchange re-reads its binding once. An
 * organization-bound binding needs no personal answers: both stay `null` (resolved-absent), and
 * its own organization authority governs instead.
 */
export async function resolvePersonalGrantSso(
  ports: Pick<AuthorityPorts, 'sso'>,
  binding: OrgBinding | null,
  mode: PersonalDomainSsoMode
): Promise<PersonalGrantSso> {
  if (binding === null) {
    return {
      mode,
      sessionSso: null,
      domainSso: { kind: 'unavailable' },
      bindingMissing: true,
    };
  }
  if (binding.orgId !== null) return { mode, sessionSso: null, domainSso: null };
  const connectionId = binding.ssoConnectionId ?? null;
  const [sessionSso, domainSso]: [OrgAuthority | null, OrgAuthority | null] = await Promise.all([
    connectionId === null
      ? Promise.resolve(null)
      : ssoAuthorityForConnection(ports.sso, connectionId),
    binding.primaryEmail == null
      ? Promise.resolve(null)
      : ssoAuthorityForDomain(ports.sso, mailboxDomain(binding.primaryEmail), {
          allowCachedDomainMiss: true,
        }),
  ]);
  return { mode, sessionSso, domainSso };
}

/** Bounds direct `observe`-mode domain-SSO telemetry probes so slow Web lookups never exhaust synchronous fallback callers. */
export const OBSERVE_PERSONAL_DOMAIN_SSO_TIMEOUT_MS = 500;

/** Bounds detached `waitUntil` `observe`-mode probes across cold authority phases within one authority call deadline. */
export const OBSERVE_PERSONAL_DOMAIN_SSO_BACKGROUND_TIMEOUT_MS = AUTHORITY_CALL_DEADLINE_MS;

/** How long a resolved observe-mode domain authority is reused for telemetry. */
export const OBSERVE_PERSONAL_DOMAIN_SSO_CACHE_TTL_MS = 60_000;

/** How long an unavailable or timed-out observe-mode domain probe suppresses repeat live lookups. */
export const OBSERVE_PERSONAL_DOMAIN_SSO_FAILURE_BACKOFF_MS = 10_000;

/** Upper bound for the exponential observe-mode failure backoff after consecutive probe failures. */
export const OBSERVE_PERSONAL_DOMAIN_SSO_MAX_FAILURE_BACKOFF_MS = 5 * 60_000;

/** Upper bound for each per-isolate observe-mode map so memory stays bounded. */
export const OBSERVE_PERSONAL_DOMAIN_SSO_CACHE_MAX_ENTRIES = 1024;

const OBSERVE_TIMEOUT = Symbol('observe-personal-domain-sso-timeout');

type ObserveDomainCacheEntry = { authority: OrgAuthority; expiresAt: number };
type ObserveDomainBackoffEntry = {
  expiresAt: number;
  failures: number;
  unavailableReported: boolean;
  timeoutReported: boolean;
};
type ObserveGlobalBackoffEntry = {
  expiresAt: number;
  failures: number;
  unavailableReported: boolean;
  timeoutReported: boolean;
};
type ObserveDomainWaiter = {
  sessionSso: OrgAuthority | null | undefined;
  proof: PersonalProof;
  meta: PersonalGrantSsoMeta;
};
type ObserveDomainInflightEntry = {
  token: object;
  expiresAt: number;
  waiters: ObserveDomainWaiter[];
};

// Observe-mode telemetry state is plain data only: no Promises are retained across requests, so a
// cancelled Cloudflare Workers request cannot leave a pending Promise blocking later requests.
const observeDomainCache = new Map<string, ObserveDomainCacheEntry>();
const observeDomainBackoff = new Map<string, ObserveDomainBackoffEntry>();
const observeDomainInflight = new Map<string, ObserveDomainInflightEntry>();
let observeGlobalBackoff: ObserveGlobalBackoffEntry | undefined;

function observeDomainBackoffDelayMs(failures: number): number {
  if (failures <= 2) return OBSERVE_PERSONAL_DOMAIN_SSO_FAILURE_BACKOFF_MS;
  return Math.min(
    OBSERVE_PERSONAL_DOMAIN_SSO_FAILURE_BACKOFF_MS * 2 ** (failures - 2),
    OBSERVE_PERSONAL_DOMAIN_SSO_MAX_FAILURE_BACKOFF_MS
  );
}

function recordObserveDomainFailure(
  domain: string,
  now: number,
  options: { unavailableReported?: boolean; timeoutReported?: boolean } = {}
): ObserveDomainBackoffEntry {
  const previous = observeDomainBackoff.get(domain);
  const failures = (previous?.failures ?? 0) + 1;
  const entry: ObserveDomainBackoffEntry = {
    expiresAt: now + observeDomainBackoffDelayMs(failures),
    failures,
    unavailableReported: options.unavailableReported ?? false,
    timeoutReported: options.timeoutReported ?? previous?.timeoutReported ?? false,
  };
  setBoundedObserveEntry(observeDomainBackoff, domain, entry);
  observeDomainCache.delete(domain);
  const previousGlobal = observeGlobalBackoff;
  const globalFailures = (previousGlobal?.failures ?? 0) + 1;
  observeGlobalBackoff = {
    expiresAt: now + observeDomainBackoffDelayMs(globalFailures),
    failures: globalFailures,
    unavailableReported: options.unavailableReported ?? false,
    timeoutReported: options.timeoutReported ?? previousGlobal?.timeoutReported ?? false,
  };
  return entry;
}

function setBoundedObserveEntry<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  if (map.size >= OBSERVE_PERSONAL_DOMAIN_SSO_CACHE_MAX_ENTRIES) {
    const oldest = map.keys().next();
    if (!oldest.done) map.delete(oldest.value);
  }
  map.set(key, value);
}

/** Clears the observe-mode domain-SSO telemetry cache, backoff, and in-flight maps. */
export function resetObservePersonalDomainSsoCache(): void {
  observeDomainCache.clear();
  observeDomainBackoff.clear();
  observeDomainInflight.clear();
  observeGlobalBackoff = undefined;
}

function runObservePersonalDomainSsoCheck(
  domainSso: OrgAuthority,
  input: {
    sessionSso: OrgAuthority | null | undefined;
    proof: PersonalProof;
    meta: PersonalGrantSsoMeta;
  }
): boolean {
  let reportedUnavailable = false;
  try {
    personalGrantSsoAllows(
      { mode: 'observe', sessionSso: input.sessionSso, domainSso },
      input.proof,
      input.meta,
      {
        telemetry: event => {
          if (event.event === 'uts.grant.personal_domain_sso_unavailable') {
            reportedUnavailable = true;
          }
          console.warn(JSON.stringify(event));
        },
      }
    );
  } catch {
    // Telemetry probes must never reject.
  }
  return reportedUnavailable;
}

function reportObservePersonalDomainSsoTimeout(
  input: Pick<ObserveDomainWaiter, 'proof' | 'meta'>,
  timeoutMs: number
): void {
  console.warn(
    JSON.stringify({
      event: 'uts.grant.personal_domain_sso_timeout',
      flow: input.meta.flow,
      mode: 'observe',
      hasProof: input.proof.connection !== null,
      clientKind: input.meta.clientKind,
      timeoutMs,
    })
  );
}

/**
 * Observe-mode domain-SSO telemetry for a personal grant already issued: resolves the
 * primary-email domain's live authority under a short deadline and runs the mismatch check,
 * swallowing every error so a background probe can never reject. Strictly telemetry-only:
 * resolved answers are cached for a bounded TTL, concurrent probes for the same domain share one
 * in-flight lookup, and failures back off briefly. Enforce-mode reads never use this state.
 */
export async function observePersonalDomainSso(
  ports: Pick<AuthorityPorts, 'sso'>,
  input: {
    primaryEmail: string;
    sessionSso: OrgAuthority | null | undefined;
    proof: PersonalProof;
    meta: PersonalGrantSsoMeta;
    timeoutMs?: number;
    waitUntil?: WaitUntil;
  }
): Promise<void> {
  const timeoutMs =
    input.timeoutMs ??
    (input.waitUntil !== undefined
      ? OBSERVE_PERSONAL_DOMAIN_SSO_BACKGROUND_TIMEOUT_MS
      : OBSERVE_PERSONAL_DOMAIN_SSO_TIMEOUT_MS);
  const domain = mailboxDomain(input.primaryEmail).toLowerCase();
  const now = Date.now();

  const cached = observeDomainCache.get(domain);
  if (cached !== undefined) {
    if (cached.expiresAt > now) {
      runObservePersonalDomainSsoCheck(cached.authority, input);
      return;
    }
    observeDomainCache.delete(domain);
  }

  const backoff = observeDomainBackoff.get(domain);
  if (backoff !== undefined && backoff.expiresAt > now) {
    if (backoff.unavailableReported) return;
    if (observeGlobalBackoff?.unavailableReported) {
      backoff.unavailableReported = true;
      return;
    }
    backoff.unavailableReported = true;
    const reportedUnavailable = runObservePersonalDomainSsoCheck({ kind: 'unavailable' }, input);
    if (reportedUnavailable && observeGlobalBackoff !== undefined) {
      observeGlobalBackoff.unavailableReported = true;
    }
    return;
  }

  if (observeGlobalBackoff !== undefined && observeGlobalBackoff.expiresAt > now) {
    if (observeGlobalBackoff.unavailableReported) return;
    observeGlobalBackoff.unavailableReported = true;
    runObservePersonalDomainSsoCheck({ kind: 'unavailable' }, input);
    return;
  }

  const inflight = observeDomainInflight.get(domain);
  if (inflight !== undefined) {
    if (inflight.expiresAt > now) {
      if (inflight.waiters.length < OBSERVE_PERSONAL_DOMAIN_SSO_CACHE_MAX_ENTRIES) {
        inflight.waiters.push({
          sessionSso: input.sessionSso,
          proof: input.proof,
          meta: input.meta,
        });
      }
      return;
    }
    observeDomainInflight.delete(domain);
  }

  const token = {};
  const entry: ObserveDomainInflightEntry = {
    token,
    expiresAt: now + timeoutMs,
    waiters: [],
  };
  setBoundedObserveEntry(observeDomainInflight, domain, entry);
  const ownsInFlight = () => observeDomainInflight.get(domain)?.token === token;

  try {
    const controller = new AbortController();
    let domainSso: OrgAuthority;
    let didTimeOut = false;
    const timedOut = Promise.withResolvers<typeof OBSERVE_TIMEOUT>();
    const triggerTimeout = () => {
      if (didTimeOut) return;
      didTimeOut = true;
      const error = new Error('Observe-mode personal domain SSO probe timed out');
      error.name = 'TimeoutError';
      controller.abort(error);
      timedOut.resolve(OBSERVE_TIMEOUT);
    };
    const timer = setTimeout(triggerTimeout, timeoutMs);
    try {
      const lookup = Promise.resolve()
        .then(() =>
          ssoAuthorityForDomain(ports.sso, domain, {
            allowCachedDomainMiss: true,
            signal: controller.signal,
            timeoutMs,
          })
        )
        .catch((error: unknown): OrgAuthority | typeof OBSERVE_TIMEOUT => {
          if (
            (error instanceof Error || error instanceof DOMException) &&
            error.name === 'TimeoutError'
          ) {
            triggerTimeout();
            return OBSERVE_TIMEOUT;
          }
          return { kind: 'unavailable' };
        });
      const raced = await Promise.race([lookup, timedOut.promise]);
      if (raced === OBSERVE_TIMEOUT || didTimeOut) {
        if (ownsInFlight()) {
          const previous = observeDomainBackoff.get(domain);
          const shouldReportTimeout =
            previous?.timeoutReported !== true && observeGlobalBackoff?.timeoutReported !== true;
          recordObserveDomainFailure(domain, Date.now(), { timeoutReported: true });
          if (shouldReportTimeout) reportObservePersonalDomainSsoTimeout(input, timeoutMs);
        }
        return;
      }
      domainSso = raced;
    } catch {
      domainSso = { kind: 'unavailable' };
    } finally {
      clearTimeout(timer);
    }

    let failureEntry: ObserveDomainBackoffEntry | undefined;
    if (ownsInFlight()) {
      if (domainSso.kind === 'unavailable') {
        failureEntry = recordObserveDomainFailure(domain, Date.now());
      } else {
        setBoundedObserveEntry(observeDomainCache, domain, {
          authority: domainSso,
          expiresAt: Date.now() + OBSERVE_PERSONAL_DOMAIN_SSO_CACHE_TTL_MS,
        });
        observeDomainBackoff.delete(domain);
        for (const entry of observeDomainBackoff.values()) entry.timeoutReported = false;
        observeGlobalBackoff = undefined;
      }
      if (runObservePersonalDomainSsoCheck(domainSso, input) && failureEntry !== undefined) {
        failureEntry.unavailableReported = true;
        if (observeGlobalBackoff !== undefined) observeGlobalBackoff.unavailableReported = true;
      }
    }
    for (const waiter of entry.waiters) {
      if (runObservePersonalDomainSsoCheck(domainSso, waiter) && failureEntry !== undefined) {
        failureEntry.unavailableReported = true;
        if (observeGlobalBackoff !== undefined) observeGlobalBackoff.unavailableReported = true;
      }
    }
  } finally {
    if (observeDomainInflight.get(domain)?.token === token) observeDomainInflight.delete(domain);
  }
}

/** Carry only the live WorkOS proof of the approving session, not the requested grant's AMR. */
export function personalSsoFromBrowser(
  session: {
    id: string;
    amr: readonly string[];
    ssoConnectionId: string | null;
    ssoOrganizationId: string | null;
    selectedSsoActivation: string | null;
  },
  authority: OrgAuthority | null | undefined
): OrgProof | null {
  const { ssoConnectionId: connection, ssoOrganizationId: organization } = session;
  if (connection === null || organization === null || !session.amr.includes('sso')) return null;
  if (authority?.kind === 'unavailable') orgAuthorityUnavailable();
  if (authority?.kind !== 'ok' || !browserSessionProofMatches(authority, session)) return null;
  return {
    connection,
    organization,
    activation:
      session.selectedSsoActivation ?? localSsoActivation(session.id, authority.appOrganizationId),
  };
}

type PersonalProof = { connection: string | null; organization: string | null };

/**
 * Only the original-connection half of the personal check: whether the WorkOS connection that
 * minted the personal grant is still live. This half runs on EVERY use of a personal grant.
 * `undefined` keeps `originalConnectionLive`'s own meaning under `observe` (a
 * caller holding no authority port skips the check); under `enforce` an unresolved answer is
 * retryable, never a silent pass — every production caller resolves one via
 * `resolvePersonalGrantSso`, answering `null` where its binding read found no grant.
 */
export function personalOriginalConnectionAllows(
  personal: PersonalGrantSso,
  proof: PersonalProof
): boolean {
  if (personal.mode === 'enforce' && personal.sessionSso === undefined) orgAuthorityUnavailable();
  return originalConnectionLive(personal.sessionSso, proof);
}

export type PersonalGrantSsoDecision =
  | { ok: true }
  | { ok: false; reason: 'original_connection' | 'domain_sso' };

export type PersonalGrantSsoMeta = {
  flow: PersonalGrantFlow;
  clientKind: 'first_party' | 'third_party';
  /** The grant's identifier, hashed before logging so the log carries no raw identifier. */
  grantId?: string;
};

export type PersonalGrantSsoTelemetryEvent =
  | {
      event: 'uts.grant.personal_domain_sso_unavailable';
      flow: PersonalGrantFlow;
      mode: PersonalDomainSsoMode;
      hasProof: boolean;
      clientKind: 'first_party' | 'third_party';
    }
  | {
      event: 'uts.grant.personal_domain_sso_timeout';
      flow: PersonalGrantFlow;
      mode: PersonalDomainSsoMode;
      hasProof: boolean;
      clientKind: 'first_party' | 'third_party';
      timeoutMs: number;
    }
  | {
      event: 'uts.grant.personal_domain_sso_mismatch';
      flow: PersonalGrantFlow;
      mode: PersonalDomainSsoMode;
      hasProof: boolean;
      clientKind: 'first_party' | 'third_party';
      orgId?: string;
      grantRef?: string;
    };

/** Where a personal-SSO telemetry event goes; omitted callers log to `console.warn`. */
export type PersonalGrantSsoTelemetry = (event: PersonalGrantSsoTelemetryEvent) => void;

export type PersonalGrantSsoOptions = { telemetry?: PersonalGrantSsoTelemetry };

/** A fixed, non-reversible reference to a grant identifier for the mismatch log line. */
export function personalGrantRefOf(grantId: string): string {
  return createHash('sha256').update(grantId).digest('hex').slice(0, 16);
}

/**
 * The personal-grant SSO decision, distinguishing the two refusal reasons. A grant carrying a
 * proof keeps its original-connection check whatever the mode: a dead connection refuses, and
 * an unresolved or failed connection read is retryable, never a pass
 * (`originalConnectionLive`). The domain check runs only where the domain requires SSO: a
 * proof naming that domain's live authority passes; a mismatch is logged for the cohort count
 * (flow, mode, whether any proof was carried, the domain policy's organization id, and a
 * truncated hash of the grant id — never the address, the account, the domain string, or the
 * raw grant id) and then allowed under `observe` or refused under `enforce`; a failed or unresolved
 * domain read logs and allows under `observe` and is retryable under `enforce`. Every other
 * domain answer allows. Callers minting an organization token from a personal parent must run
 * this full decision and map a `domain_sso` refusal to a non-terminal organization refusal, so
 * an open organization cannot be minted past a primary-email domain-SSO mandate.
 */
export function personalGrantSsoDecision(
  personal: PersonalGrantSso,
  proof: PersonalProof,
  meta: PersonalGrantSsoMeta,
  options: PersonalGrantSsoOptions = {}
): PersonalGrantSsoDecision {
  const report = (event: PersonalGrantSsoTelemetryEvent) => {
    if (options.telemetry === undefined) console.warn(JSON.stringify(event));
    else options.telemetry(event);
  };
  if (!personalOriginalConnectionAllows(personal, proof))
    return { ok: false, reason: 'original_connection' };
  const { domainSso, mode } = personal;
  // An unresolved domain answer is a silent pass only under `observe`; under `enforce` it is
  // retryable. `null` is a resolved absence (no account or no primary email) and allows.
  if (domainSso === undefined) {
    if (mode === 'enforce') orgAuthorityUnavailable();
    return { ok: true };
  }
  if (domainSso === null) return { ok: true };
  if (domainSso.kind === 'unavailable') {
    if (mode === 'enforce') orgAuthorityUnavailable();
    report({
      event: 'uts.grant.personal_domain_sso_unavailable',
      flow: meta.flow,
      mode,
      hasProof: proof.connection !== null,
      clientKind: meta.clientKind,
    });
    return { ok: true };
  }
  if (!requiresSsoAuthority(domainSso)) return { ok: true };
  if (domainSso.kind === 'ok' && proofMatches(domainSso, proof)) return { ok: true };
  const orgId = domainSso.kind === 'ok' ? domainSso.appOrganizationId : undefined;
  report({
    event: 'uts.grant.personal_domain_sso_mismatch',
    flow: meta.flow,
    mode,
    hasProof: proof.connection !== null,
    clientKind: meta.clientKind,
    ...(orgId === undefined ? {} : { orgId }),
    ...(meta.grantId === undefined ? {} : { grantRef: personalGrantRefOf(meta.grantId) }),
  });
  return mode === 'observe' ? { ok: true } : { ok: false, reason: 'domain_sso' };
}

/** Whether a personal grant may still mint a personal token (see `personalGrantSsoDecision`). */
export function personalGrantSsoAllows(
  personal: PersonalGrantSso,
  proof: PersonalProof,
  meta: PersonalGrantSsoMeta,
  options: PersonalGrantSsoOptions = {}
): boolean {
  return personalGrantSsoDecision(personal, proof, meta, options).ok;
}
