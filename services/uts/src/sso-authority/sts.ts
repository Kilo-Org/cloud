import {
  SsoDomainSchema,
  UTS_AUTHORITY_VERSION_HEADER,
  UTS_IDEMPOTENCY_KEY_HEADER,
  UTS_SERVICE_ACCOUNTS_HEADER,
  UTS_ORG_SERVICE_ACCOUNT_CREATE_PATH,
  UtsIdempotencyKeySchema,
  UTS_ORGS_LIST_PATH,
  UTS_ORGS_LIST_SCOPE,
  UtsOrgServiceAccountCreateResponseSchema,
  UTS_ORGS_PURPOSE_HEADER,
  UTS_ORGS_PURPOSE_SIGNIN,
  UTS_PENDING_WORKOS_INVITE_HEADER,
  UTS_SIGNIN_ADMISSION_EXPLICIT,
  UTS_SIGNIN_ADMISSION_HEADER,
  UTS_SSO_DOMAINS_PATH,
  UTS_SSO_RESOLVE_PATH,
  UTS_SSO_RESOLVE_SCOPE,
  UtsOrgsListResponseSchema,
  UtsSsoDomainsResponseSchema,
  UtsSsoResolveResponseSchema,
  signInAdmissionOf,
} from '@kilocode/uts-contracts';

import type { WaitUntil } from '../db/client';
import type { Env, UtsConfig } from '../env';
import { readBoundedText } from '../request-body';
import { currentTraceContext, traceLogFields } from '../trace';
import { postWeb, type WebBrokerProof } from '../web-internal';
import {
  AUTHORITY_CALL_DEADLINE_MS,
  type OrgsDirectory,
  type ServiceAccountCreator,
  type SignInOrgAdmission,
  type SsoAuthority,
} from './ports';

/** The step of the call that refused it; ids and outcomes only, never a token or an input. */
type AuthorityStage = 'unavailable' | 'token' | 'request' | 'http' | 'response';

/** A fixed category of a failed step; an error's own message may quote a response body. */
type AuthorityError = 'timeout' | 'network' | 'threw' | 'invalid_json' | 'invalid_schema';

/**
 * One line for a call UTS refused. The request names an address domain, a WorkOS connection or an
 * app organization, so it never reaches the line; neither does the STS token.
 */
function logAuthorityFailed(
  event: 'uts.sso_authority.failed' | 'uts.orgs_directory.failed',
  failure: {
    stage: AuthorityStage;
    reason: string;
    elapsedMs: number;
    status?: number;
    deniedReason?: string;
    error?: AuthorityError;
  }
): void {
  console.error(
    JSON.stringify({
      event,
      stage: failure.stage,
      reason: failure.reason,
      elapsedMs: failure.elapsedMs,
      ...(failure.status === undefined ? {} : { status: failure.status }),
      ...(failure.deniedReason === undefined ? {} : { deniedReason: failure.deniedReason }),
      ...(failure.error === undefined ? {} : { error: failure.error }),
      ...traceLogFields(currentTraceContext()),
    })
  );
}

/** Default cap for the small authority bodies (resolve and service-account creation). */
const DEFAULT_AUTHORITY_RESPONSE_MAX_BYTES = 256 * 1024;

/**
 * The organizations list response can exceed 256 KiB. Web caps it at 500 organizations and 500
 * service-account rows total across all organizations, so 16 MiB is far above any answer the
 * production endpoint can produce while still bounding what a faulty answer may buffer.
 */
export const ORGS_LIST_RESPONSE_MAX_BYTES = 16 * 1024 * 1024;

/**
 * One live Web call for an authority answer: the STS token of the scope, the bounded POST to the
 * route's origin, and the schema-validated body. `null` means the call failed; the caller treats
 * it exactly as an answer it cannot tell, which refuses.
 */
async function readWebAnswer(
  binding: Env['STS'],
  config: UtsConfig,
  context: WaitUntil,
  call: {
    scope: string;
    path: string;
    body: unknown;
    headers?: Record<string, string>;
    signal?: AbortSignal;
    timeoutMs?: number;
  },
  event: 'uts.sso_authority.failed' | 'uts.orgs_directory.failed',
  brokerProof: WebBrokerProof,
  maxBytes: number = DEFAULT_AUTHORITY_RESPONSE_MAX_BYTES
): Promise<{ body: unknown; headers: Headers } | null> {
  const startedAt = Date.now();
  const elapsed = () => Date.now() - startedAt;
  const failed = (failure: Parameters<typeof logAuthorityFailed>[1]) => {
    if (call.signal?.aborted !== true) logAuthorityFailed(event, failure);
  };
  const posted = await postWeb(binding, config, context, { ...call, brokerProof });
  if (posted.status === 'unavailable') {
    failed({
      stage: 'unavailable',
      reason: posted.reason,
      elapsedMs: elapsed(),
    });
    return null;
  }
  if (posted.status === 'token_failed') {
    failed({
      stage: 'token',
      reason: posted.reason,
      elapsedMs: elapsed(),
      ...(posted.deniedReason === undefined ? {} : { deniedReason: posted.deniedReason }),
      ...(posted.reason === 'threw' ? { error: 'threw' } : {}),
    });
    return null;
  }
  if (posted.status === 'request_failed') {
    failed({
      stage: 'request',
      reason: 'failed',
      elapsedMs: elapsed(),
      error: posted.reason,
    });
    return null;
  }
  const response = posted.response;
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    failed({
      stage: 'http',
      reason: 'not_ok',
      status: response.status,
      elapsedMs: elapsed(),
    });
    return null;
  }
  let body: unknown;
  try {
    // A faulty Web answer must never buffer unbounded in the mint isolate: cap the body at the
    // caller's bound and treat overflow as invalid.
    const text = await readBoundedText(response.body, maxBytes, call.signal);
    if (text === null) throw new Error('authority response too large');
    body = JSON.parse(text) as unknown;
  } catch {
    // The signal may abort after `postWeb` resolves with headers but before the bounded read
    // acquires a reader, or the body may fail mid-read; cancel whatever remains so the
    // timeout wrapper's timer and listeners are released. A body that is already locked
    // rejects `cancel()` harmlessly.
    await response.body?.cancel().catch(() => undefined);
    failed({
      stage: 'response',
      reason: 'invalid',
      elapsedMs: elapsed(),
      error: 'invalid_json',
    });
    return null;
  }
  return { body, headers: response.headers };
}

/**
 * The live SSO authority of this environment, read from Web's `/api/internal/uts/sso/resolve`
 * under the `web:uts-sso.resolve` STS scope. A failure answers `retry`, so every caller refuses
 * rather than failing open.
 */
/** Freshness window for the per-isolate SSO domain membership set. */
export const SSO_DOMAIN_SET_FRESH_MS = 60_000;
/** Stale-while-revalidate window so a brief Web outage does not 503 non-SSO personal users. */
export const SSO_DOMAIN_SET_STALE_MS = 5 * 60_000;
/** Minimum interval between failed domain-set refresh attempts in one isolate. */
export const SSO_DOMAIN_SET_REFRESH_BACKOFF_MS = 10_000;
/**
 * An isolated refresh can outlast the failure backoff: one authority call may take the STS mint
 * attempt timeout plus the Web POST timeout. Keep the in-flight dedupe window at least that long.
 */
const SSO_DOMAIN_SET_INFLIGHT_TTL_MS = AUTHORITY_CALL_DEADLINE_MS;
/** Response byte cap sized for `UTS_SSO_MAX_CACHED_DOMAINS` (10,000 × 253-char domains + JSON). */
const SSO_DOMAIN_SET_RESPONSE_MAX_BYTES = 3 * 1024 * 1024;

type DomainSetCacheEntry = {
  domains: ReadonlySet<string>;
  fetchedAt: number;
};

let domainSetCache: DomainSetCacheEntry | null = null;
let lastDomainSetRefreshAttemptAt = 0;
let domainSetRefreshInFlightAt = 0;

/** Resets the per-isolate SSO domain-set cache (used by unit tests). */
export function resetSsoDomainSetCache(): void {
  domainSetCache = null;
  lastDomainSetRefreshAttemptAt = 0;
  domainSetRefreshInFlightAt = 0;
}

/**
 * Fetches the SSO domain set from Web and updates the plain-data isolate cache. Never stores a
 * request-owned Promise in module scope: in Cloudflare Workers a cancelled request's Promise can
 * remain unsettled forever and would hang later requests in the isolate. The fetch is isolated
 * from caller signals and short probe timeouts so a background probe cannot abort cache population.
 */
async function fetchSsoDomainSet(
  binding: Env['STS'],
  config: UtsConfig,
  context: WaitUntil,
  brokerProof: WebBrokerProof
): Promise<ReadonlySet<string> | null> {
  const startedAt = Date.now();
  domainSetRefreshInFlightAt = startedAt;
  let succeeded = false;
  try {
    const answer = await readWebAnswer(
      binding,
      config,
      context,
      {
        scope: UTS_SSO_RESOLVE_SCOPE,
        path: UTS_SSO_DOMAINS_PATH,
        body: {},
      },
      'uts.sso_authority.failed',
      brokerProof,
      SSO_DOMAIN_SET_RESPONSE_MAX_BYTES
    );
    const parsed = UtsSsoDomainsResponseSchema.safeParse(answer?.body);
    if (!parsed.success) return null;
    const domains = new Set(parsed.data.domains.map(d => d.toLowerCase()));
    if (domainSetCache === null || startedAt >= domainSetCache.fetchedAt) {
      domainSetCache = { domains, fetchedAt: startedAt };
      lastDomainSetRefreshAttemptAt = 0;
      succeeded = true;
      return domains;
    }
    // A newer refresh already populated the cache; never hand the caller an older snapshot.
    succeeded = true;
    return domainSetCache.domains;
  } finally {
    if (domainSetRefreshInFlightAt === startedAt) domainSetRefreshInFlightAt = 0;
    if (!succeeded && (domainSetCache === null || startedAt >= domainSetCache.fetchedAt)) {
      lastDomainSetRefreshAttemptAt = Date.now();
    }
  }
}

const DOMAIN_SET_DEADLINE = Symbol('sso-domain-set-deadline');
type DomainSetDeadline = typeof DOMAIN_SET_DEADLINE;

function awaitDomainSetWithinDeadline(
  fetch: Promise<ReadonlySet<string> | null>,
  options: { signal?: AbortSignal; timeoutMs?: number } | undefined,
  context: WaitUntil
): Promise<ReadonlySet<string> | null | DomainSetDeadline> {
  if (options === undefined || (options.signal === undefined && options.timeoutMs === undefined)) {
    return fetch;
  }
  const signal = options.signal;
  const timeoutMs = options.timeoutMs;
  if (signal?.aborted === true) {
    context.waitUntil(fetch.catch(() => null));
    return Promise.resolve(DOMAIN_SET_DEADLINE);
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener('abort', onDeadline);
    };
    const onDeadline = () => {
      if (settled) return;
      settled = true;
      cleanup();
      context.waitUntil(fetch.catch(() => null));
      resolve(DOMAIN_SET_DEADLINE);
    };
    signal?.addEventListener('abort', onDeadline, { once: true });
    if (timeoutMs !== undefined) {
      timer = setTimeout(onDeadline, Math.max(0, timeoutMs));
    }
    fetch.then(
      value => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      error => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      }
    );
  });
}

type CachedDomainSetLookup =
  | { kind: 'domains'; domains: ReadonlySet<string> }
  | { kind: 'unavailable' }
  | { kind: 'deadline_exceeded' };

async function lookupCachedSsoDomainSet(
  binding: Env['STS'],
  config: UtsConfig,
  context: WaitUntil,
  brokerProof: WebBrokerProof,
  options?: { signal?: AbortSignal; timeoutMs?: number }
): Promise<CachedDomainSetLookup> {
  const now = Date.now();
  const refreshInFlight =
    domainSetRefreshInFlightAt !== 0 &&
    now - domainSetRefreshInFlightAt <= SSO_DOMAIN_SET_INFLIGHT_TTL_MS;
  const canAttemptRefresh =
    !refreshInFlight &&
    (lastDomainSetRefreshAttemptAt === 0 ||
      now - lastDomainSetRefreshAttemptAt >= SSO_DOMAIN_SET_REFRESH_BACKOFF_MS);
  if (domainSetCache !== null) {
    const age = now - domainSetCache.fetchedAt;
    if (age < SSO_DOMAIN_SET_FRESH_MS) {
      return { kind: 'domains', domains: domainSetCache.domains };
    }
    if (age < SSO_DOMAIN_SET_STALE_MS) {
      if (canAttemptRefresh) {
        context.waitUntil(
          fetchSsoDomainSet(binding, config, context, brokerProof).catch(() => null)
        );
      }
      return { kind: 'domains', domains: domainSetCache.domains };
    }
  }
  if (!canAttemptRefresh) return { kind: 'unavailable' };
  const fetch = fetchSsoDomainSet(binding, config, context, brokerProof);
  const result = await awaitDomainSetWithinDeadline(fetch, options, context);
  if (result === DOMAIN_SET_DEADLINE) return { kind: 'deadline_exceeded' };
  if (result === null) return { kind: 'unavailable' };
  return { kind: 'domains', domains: result };
}

export function stsSsoAuthority(
  binding: Env['STS'],
  config: UtsConfig,
  context: WaitUntil,
  brokerProof: WebBrokerProof
): SsoAuthority {
  return async (input, options) => {
    if (options?.signal?.aborted === true) return { outcome: 'retry' };
    if (input.kind === 'domain' && options?.allowCachedDomainMiss === true) {
      const normalized = SsoDomainSchema.safeParse(input.domain.toLowerCase());
      if (normalized.success) {
        const lookup = await lookupCachedSsoDomainSet(
          binding,
          config,
          context,
          brokerProof,
          options
        );
        if (lookup.kind === 'deadline_exceeded') return { outcome: 'retry' };
        if (options.signal?.aborted) return { outcome: 'retry' };
        if (lookup.kind === 'domains' && !lookup.domains.has(normalized.data)) {
          return { outcome: 'not_found' };
        }
      }
    }
    const answer = await readWebAnswer(
      binding,
      config,
      context,
      {
        scope: UTS_SSO_RESOLVE_SCOPE,
        path: UTS_SSO_RESOLVE_PATH,
        body: input,
        headers: { [UTS_AUTHORITY_VERSION_HEADER]: '1' },
        ...(options?.signal === undefined ? {} : { signal: options.signal }),
        ...(options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      },
      'uts.sso_authority.failed',
      brokerProof
    );
    const parsed = UtsSsoResolveResponseSchema.safeParse(answer?.body);
    if (!parsed.success) return { outcome: 'retry' };
    // The version header asks Web for `organization_authority_version`, and the post-lock
    // authority fence compares it. An ok answer without one cannot be fenced, so it is no answer.
    if (parsed.data.outcome === 'ok' && parsed.data.organization_authority_version === undefined) {
      return { outcome: 'retry' };
    }
    if (parsed.data.outcome === 'misconfigured')
      console.warn(
        JSON.stringify({
          event: 'uts.sso_authority.misconfigured',
          reason: parsed.data.reason,
          ...traceLogFields(currentTraceContext()),
        })
      );
    return parsed.data;
  };
}

/**
 * The live organizations of one account, read from Web's `/api/internal/uts/orgs/list` under the
 * `web:uts-orgs.list` STS scope. A failure answers `retry`, so a picker never offers a stale or
 * partial list.
 */
export function stsOrgsDirectory(
  binding: Env['STS'],
  config: UtsConfig,
  context: WaitUntil,
  brokerProof: WebBrokerProof
): OrgsDirectory {
  return async input => {
    const answer = await readWebAnswer(
      binding,
      config,
      context,
      {
        scope: UTS_ORGS_LIST_SCOPE,
        path: UTS_ORGS_LIST_PATH,
        body: input,
        headers: {
          [UTS_AUTHORITY_VERSION_HEADER]: '1',
          [UTS_SERVICE_ACCOUNTS_HEADER]: '1',
        },
      },
      'uts.orgs_directory.failed',
      brokerProof,
      ORGS_LIST_RESPONSE_MAX_BYTES
    );
    const parsed = UtsOrgsListResponseSchema.safeParse(answer?.body);
    if (!parsed.success) return { outcome: 'retry' };
    // The version header asks Web for `authority_version`, and every fence downstream compares it.
    // A membership answer without one cannot be fenced against a newer change, so it is no answer.
    if (parsed.data.outcome === 'ok' && parsed.data.authority_version === undefined) {
      return { outcome: 'retry' };
    }
    return parsed.data;
  };
}

/**
 * Creates a new Service Account for an organization on behalf of an owner/admin approving
 * an inference-only Third-Party OAuth 2.1 consent request.
 */
export function stsServiceAccountCreator(
  binding: Env['STS'],
  config: UtsConfig,
  context: WaitUntil,
  brokerProof: WebBrokerProof
): ServiceAccountCreator {
  return async input => {
    const { idempotencyKey, ...body } = input;
    if (!UtsIdempotencyKeySchema.safeParse(idempotencyKey).success) {
      return { outcome: 'retry' };
    }
    const answer = await readWebAnswer(
      binding,
      config,
      context,
      {
        scope: UTS_ORGS_LIST_SCOPE,
        path: UTS_ORG_SERVICE_ACCOUNT_CREATE_PATH,
        body,
        headers: { [UTS_IDEMPOTENCY_KEY_HEADER]: idempotencyKey },
      },
      'uts.orgs_directory.failed',
      brokerProof
    );
    const parsed = UtsOrgServiceAccountCreateResponseSchema.safeParse(answer?.body);
    return parsed.success ? parsed.data : { outcome: 'retry' };
  };
}

/**
 * Live WorkOS sign-in admission for one imported account in one organization, read from Web's
 * `/api/internal/uts/orgs/list`. The call negotiates the explicit body verdict
 * (`x-uts-signin-admission: explicit-v1`) beside the sign-in purpose: a new Web answers
 * `signInAdmission` in the body and drops the legacy header, an old Web ignores the negotiation
 * header, keeps its strict legacy body, and attests a pending invitation by
 * `x-uts-pending-workos-invite: 1` alone. `signInAdmissionOf` prefers the body verdict when one
 * arrives and falls back to the header translation otherwise, so either pairing decides the
 * same admission. A failed call or an unreadable body is `unavailable`, never an admission.
 */
export function stsSignInOrgAdmission(
  binding: Env['STS'],
  config: UtsConfig,
  context: WaitUntil,
  brokerProof: WebBrokerProof
): SignInOrgAdmission {
  return async input => {
    const answer = await readWebAnswer(
      binding,
      config,
      context,
      {
        scope: UTS_ORGS_LIST_SCOPE,
        path: UTS_ORGS_LIST_PATH,
        body: input,
        headers: {
          [UTS_AUTHORITY_VERSION_HEADER]: '1',
          [UTS_ORGS_PURPOSE_HEADER]: UTS_ORGS_PURPOSE_SIGNIN,
          [UTS_SIGNIN_ADMISSION_HEADER]: UTS_SIGNIN_ADMISSION_EXPLICIT,
        },
      },
      'uts.orgs_directory.failed',
      brokerProof,
      ORGS_LIST_RESPONSE_MAX_BYTES
    );
    const parsed = UtsOrgsListResponseSchema.safeParse(answer?.body);
    if (!parsed.success) return { kind: 'unavailable' };
    // The version header asks Web for `authority_version`, and the membership authority fence
    // compares it. An ok answer without one cannot be fenced, so it is no admission.
    if (parsed.data.outcome === 'ok' && parsed.data.authority_version === undefined) {
      return { kind: 'unavailable' };
    }
    const kind = signInAdmissionOf(
      parsed.data,
      input.appOrganizationId,
      answer?.headers.get(UTS_PENDING_WORKOS_INVITE_HEADER) === '1'
    );
    if (kind === 'unavailable') return { kind: 'unavailable' };
    const authorityVersion =
      parsed.data.outcome === 'ok' ? parsed.data.authority_version : undefined;
    return authorityVersion === undefined ? { kind } : { kind, authorityVersion };
  };
}
