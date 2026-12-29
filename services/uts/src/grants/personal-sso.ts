import { createHash } from 'node:crypto';
import type { WaitUntil } from '../db/client';
import type { OrgBinding } from '../sso-authority/prefetch';
import {
  browserSessionProofMatches,
  proofMatches,
  requiresSsoAuthority,
  ssoAuthorityForConnection,
  ssoAuthorityForDomain,
  type AuthorityPorts,
  type OrgAuthority,
  type SsoAuthority,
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

/** Bounds background `observe`-mode domain-SSO telemetry probes so degraded Web lookups do not hold `waitUntil` or fallback callers for 18 s. */
export const OBSERVE_PERSONAL_DOMAIN_SSO_TIMEOUT_MS = 500;

const OBSERVE_TIMEOUT = Symbol('observe-personal-domain-sso-timeout');

const OBSERVE_CACHE_MAX_ENTRIES = 1024;
/** How long a definitive observe-mode domain authority answer is reused per isolate. */
export const OBSERVE_PERSONAL_DOMAIN_SSO_CACHE_TTL_MS = 60_000;
/** How long an unavailable, throwing, or timed-out observe-mode probe backs off upstream calls. */
export const OBSERVE_PERSONAL_DOMAIN_SSO_FAILURE_BACKOFF_MS = 10_000;
const OBSERVE_INFLIGHT_HEARTBEAT_MS = 200;
const OBSERVE_INFLIGHT_ABANDONED_MS = 1_000;
const OBSERVE_INFLIGHT_POLL_MIN_MS = 5;
const OBSERVE_INFLIGHT_POLL_MAX_MS = 50;

type ObserveDomainCacheEntry = { authority: OrgAuthority; expiresAt: number };
type ObserveDomainFailure = { until: number; timedOut: boolean };
type ObserveDomainInflight = {
  startedAt: number;
  aliveAt: number;
  done: boolean;
  timedOut: boolean;
  authority: OrgAuthority | undefined;
  ttlMs: number;
};

const observeDomainCache = new Map<string, ObserveDomainCacheEntry>();
const observeDomainFailure = new Map<string, ObserveDomainFailure>();
const observeDomainInflight = new Map<string, ObserveDomainInflight>();

/** Clears the per-isolate observe-mode domain-SSO cache, backoff, and in-flight slots. */
export function resetObservePersonalDomainSsoCache(): void {
  observeDomainCache.clear();
  observeDomainFailure.clear();
  observeDomainInflight.clear();
}

function trimObserveMap(map: Map<string, unknown>): void {
  while (map.size > OBSERVE_CACHE_MAX_ENTRIES) {
    const oldest = map.keys().next();
    if (oldest.done) return;
    map.delete(oldest.value);
  }
}

function isDefinitiveObserveAuthority(authority: OrgAuthority): boolean {
  return (
    authority.kind === 'ok' || authority.kind === 'absent' || authority.kind === 'misconfigured'
  );
}

function recordObserveFailure(key: string, timedOut: boolean): void {
  observeDomainFailure.delete(key);
  observeDomainFailure.set(key, {
    until: Date.now() + OBSERVE_PERSONAL_DOMAIN_SSO_FAILURE_BACKOFF_MS,
    timedOut,
  });
  trimObserveMap(observeDomainFailure);
}

function observeTimeoutError(): Error {
  const error = new Error('Observe-mode personal domain SSO probe timed out');
  error.name = 'TimeoutError';
  return error;
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, ms);
  });
}

export type ObservePersonalDomainSsoResolution =
  | { kind: 'authority'; authority: OrgAuthority }
  | { kind: 'timeout'; fromBackoff: boolean };

function terminalObserveResolution(
  key: string,
  now: number
): ObservePersonalDomainSsoResolution | undefined {
  const cached = observeDomainCache.get(key);
  if (cached !== undefined) {
    if (now < cached.expiresAt) return { kind: 'authority', authority: cached.authority };
    observeDomainCache.delete(key);
  }
  const failure = observeDomainFailure.get(key);
  if (failure !== undefined) {
    if (now < failure.until) {
      return failure.timedOut
        ? { kind: 'timeout', fromBackoff: true }
        : { kind: 'authority', authority: { kind: 'unavailable' } };
    }
    observeDomainFailure.delete(key);
  }
  return undefined;
}

/**
 * Observe-mode domain-SSO resolution shared by grant probes and PAT lookup: a bounded positive
 * TTL cache for definitive answers, plain-data in-flight coalescing with owner heartbeats and
 * abandonment recovery, and a short failure backoff for unavailable, throwing, or timed-out
 * lookups. Never stores promises in module scope; cancelled requests cannot hang later probes.
 */
export async function resolveObservePersonalDomainSso(
  sso: SsoAuthority,
  domain: string,
  options: { timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<ObservePersonalDomainSsoResolution> {
  const timeoutMs = options.timeoutMs ?? OBSERVE_PERSONAL_DOMAIN_SSO_TIMEOUT_MS;
  const key = domain.toLowerCase();
  const callerDeadline = Date.now() + timeoutMs;
  let delay = OBSERVE_INFLIGHT_POLL_MIN_MS;

  while (true) {
    const now = Date.now();
    const terminal = terminalObserveResolution(key, now);
    if (terminal !== undefined) return terminal;
    if (options.signal?.aborted === true) {
      return { kind: 'timeout', fromBackoff: false };
    }
    if (timeoutMs <= 0 || now >= callerDeadline) {
      return { kind: 'timeout', fromBackoff: false };
    }
    const current = observeDomainInflight.get(key);
    if (current === undefined) break;
    if (current.done) {
      if (observeDomainInflight.get(key) === current) observeDomainInflight.delete(key);
      continue;
    }
    const currentNow = Date.now();
    const abandoned =
      currentNow - current.aliveAt >= OBSERVE_INFLIGHT_ABANDONED_MS ||
      currentNow >= current.startedAt + current.ttlMs;
    if (abandoned) {
      if (observeDomainInflight.get(key) === current) observeDomainInflight.delete(key);
      continue;
    }
    const wait = Math.min(delay, callerDeadline - currentNow);
    if (wait <= 0) {
      return { kind: 'timeout', fromBackoff: false };
    }
    await sleep(wait);
    delay = Math.min(delay * 2, OBSERVE_INFLIGHT_POLL_MAX_MS);
  }

  const startedAt = Date.now();
  const controller = new AbortController();
  const slot: ObserveDomainInflight = {
    startedAt,
    aliveAt: startedAt,
    done: false,
    timedOut: false,
    authority: undefined,
    ttlMs: timeoutMs,
  };
  observeDomainInflight.set(key, slot);
  trimObserveMap(observeDomainInflight);
  const heartbeat = setInterval(() => {
    if (
      slot.done ||
      observeDomainInflight.get(key) !== slot ||
      Date.now() - slot.startedAt >= slot.ttlMs
    ) {
      clearInterval(heartbeat);
      return;
    }
    slot.aliveAt = Date.now();
  }, OBSERVE_INFLIGHT_HEARTBEAT_MS);
  const timedOut = Promise.withResolvers<typeof OBSERVE_TIMEOUT>();
  let didTimeOut = false;
  let externallyAborted = false;
  const triggerTimeout = () => {
    if (didTimeOut) return;
    didTimeOut = true;
    if (!controller.signal.aborted) controller.abort(observeTimeoutError());
    timedOut.resolve(OBSERVE_TIMEOUT);
  };
  const onExternalAbort = () => {
    if (didTimeOut) return;
    didTimeOut = true;
    externallyAborted = true;
    const reason: unknown = options.signal?.reason;
    const error =
      reason instanceof Error && reason.name === 'TimeoutError' ? reason : observeTimeoutError();
    if (!controller.signal.aborted) controller.abort(error);
    timedOut.resolve(OBSERVE_TIMEOUT);
  };
  if (options.signal !== undefined) {
    if (options.signal.aborted) onExternalAbort();
    else options.signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const timer = setTimeout(triggerTimeout, timeoutMs);
  const lookup = Promise.resolve()
    .then(() =>
      ssoAuthorityForDomain(sso, domain, {
        allowCachedDomainMiss: true,
        signal: controller.signal,
        timeoutMs,
      })
    )
    .catch((error: unknown): OrgAuthority | typeof OBSERVE_TIMEOUT => {
      if (error instanceof Error && error.name === 'TimeoutError') {
        triggerTimeout();
        return OBSERVE_TIMEOUT;
      }
      return { kind: 'unavailable' };
    });
  let raced: OrgAuthority | typeof OBSERVE_TIMEOUT;
  try {
    raced = await Promise.race([lookup, timedOut.promise]);
  } catch {
    raced = { kind: 'unavailable' };
  } finally {
    clearTimeout(timer);
    clearInterval(heartbeat);
    options.signal?.removeEventListener('abort', onExternalAbort);
  }

  let resolution: ObservePersonalDomainSsoResolution;
  if (externallyAborted) {
    resolution = { kind: 'timeout', fromBackoff: false };
  } else if (raced === OBSERVE_TIMEOUT || didTimeOut) {
    recordObserveFailure(key, true);
    resolution = { kind: 'timeout', fromBackoff: false };
  } else if (isDefinitiveObserveAuthority(raced)) {
    observeDomainFailure.delete(key);
    observeDomainCache.delete(key);
    observeDomainCache.set(key, {
      authority: raced,
      expiresAt: Date.now() + OBSERVE_PERSONAL_DOMAIN_SSO_CACHE_TTL_MS,
    });
    trimObserveMap(observeDomainCache);
    resolution = { kind: 'authority', authority: raced };
  } else {
    recordObserveFailure(key, false);
    resolution = { kind: 'authority', authority: raced };
  }
  slot.authority = resolution.kind === 'authority' ? resolution.authority : undefined;
  slot.timedOut = resolution.kind === 'timeout';
  slot.done = true;
  if (observeDomainInflight.get(key) === slot) observeDomainInflight.delete(key);
  return resolution;
}

/**
 * Observe-mode domain-SSO telemetry for a personal grant already issued: resolves the
 * primary-email domain's live authority under a short deadline and runs the mismatch check,
 * swallowing every error so a background probe can never reject.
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
  const timeoutMs = input.timeoutMs ?? OBSERVE_PERSONAL_DOMAIN_SSO_TIMEOUT_MS;
  let resolution: ObservePersonalDomainSsoResolution;
  try {
    resolution = await resolveObservePersonalDomainSso(
      ports.sso,
      mailboxDomain(input.primaryEmail),
      { timeoutMs }
    );
  } catch {
    resolution = { kind: 'authority', authority: { kind: 'unavailable' } };
  }
  if (resolution.kind === 'timeout') {
    if (!resolution.fromBackoff) {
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
    return;
  }
  try {
    personalGrantSsoAllows(
      { mode: 'observe', sessionSso: input.sessionSso, domainSso: resolution.authority },
      input.proof,
      input.meta
    );
  } catch {
    return;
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
