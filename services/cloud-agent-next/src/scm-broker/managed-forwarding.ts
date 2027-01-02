import { GITHUB_LFS_CONTENT_TYPE } from '@kilocode/worker-utils/github-task-lfs';
import {
  GITHUB_TASK_CAPABILITY_PREFIX,
  MAX_GITHUB_LEGACY_GRAPHQL_BYTES,
  MAX_GITHUB_TASK_JSON_BYTES,
} from '@kilocode/worker-utils/scm-capability-contract';
import {
  consumeBoundedRequestBodyBytes,
  readBoundedRequestBodyBytes,
} from '../bounded-request-body.js';
import {
  GITHUB_RATE_LIMIT_MAX_RETRY_ATTEMPTS,
  GITHUB_RATE_LIMIT_MAX_RETRY_TOTAL_WAIT_MS,
  inspectGitHubRateLimitResponse,
  resolveGitHubRateLimitRetryDelayMs,
  type GitHubRateLimitDiagnostic,
} from '../github-rate-limit-diagnostics.js';
import type { GitTokenService } from '../types.js';
import type { ResolvedScmCapability } from './authorization.js';
import {
  containerOutboundBodyLimitCause,
  containerOutboundBodyLimitResponse,
  countForwardedRequestBodyBytes,
  declaredRequestBodyBytes,
  isManagedReceivePackPost,
} from './container-outbound-body-limit.js';
import {
  classifyDiagnosticError,
  classifyScmRoute,
  classifyScmTarget,
  getCapabilityVersion,
  getSafeRequestLogFields,
  logDiagnostic,
} from './diagnostics.js';

const GITHUB_GIT_RETRY_MAX_BODY_BYTES = 1_048_576;
type GitHubTokenRedemptionBinding = Pick<GitTokenService, 'redeemGitHubSessionCapability'>;
type GitLabTokenRedemptionBinding = Pick<GitTokenService, 'redeemGitLabSessionCapability'>;
type BitbucketTokenRedemptionBinding = {
  redeemBitbucketSessionCapability: NonNullable<
    GitTokenService['redeemBitbucketSessionCapability']
  >;
};

function supportsGitHubSessionCapabilityRedemption(
  service: unknown
): service is GitHubTokenRedemptionBinding {
  return (
    typeof service === 'object' &&
    service !== null &&
    'redeemGitHubSessionCapability' in service &&
    typeof service.redeemGitHubSessionCapability === 'function'
  );
}

function supportsGitLabSessionCapabilityRedemption(
  service: unknown
): service is GitLabTokenRedemptionBinding {
  return (
    typeof service === 'object' &&
    service !== null &&
    'redeemGitLabSessionCapability' in service &&
    typeof service.redeemGitLabSessionCapability === 'function'
  );
}

function supportsBitbucketSessionCapabilityRedemption(
  service: unknown
): service is BitbucketTokenRedemptionBinding {
  return (
    typeof service === 'object' &&
    service !== null &&
    'redeemBitbucketSessionCapability' in service &&
    typeof service.redeemBitbucketSessionCapability === 'function'
  );
}

type RedemptionParams = {
  capability: string;
  outboundContainerId: string;
  requestMethod: string;
  requestUrl: string;
  requestContentType?: string;
  requestBody?: Uint8Array;
};
type GitHubRedemption = Extract<
  Awaited<ReturnType<GitHubTokenRedemptionBinding['redeemGitHubSessionCapability']>>,
  { success: true }
>;
/** Upstream credential headers for one managed SCM request. */
export type RedeemedScmHeaders = {
  headers: Record<string, string | undefined>;
  /** GitLab accepts PRIVATE-TOKEN; a redeemed request must not also carry the alias in it. */
  removePrivateToken: boolean;
  github?: GitHubRedemption;
};
const PROVIDER_LABELS = { github: 'GitHub', gitlab: 'GitLab', bitbucket: 'Bitbucket' } as const;

async function redeem(
  provider: ResolvedScmCapability['provider'],
  tokenService: unknown,
  params: RedemptionParams,
  rpcAuth: string | undefined
): Promise<RedeemedScmHeaders | { unsupported: true } | { rejected: string }> {
  if (provider === 'github') {
    if (!supportsGitHubSessionCapabilityRedemption(tokenService)) return { unsupported: true };
    const result = await (rpcAuth === undefined
      ? tokenService.redeemGitHubSessionCapability(params)
      : tokenService.redeemGitHubSessionCapability(params, rpcAuth));
    if (!result.success) return { rejected: result.reason };
    return {
      headers: { authorization: result.authorization ?? undefined },
      removePrivateToken: false,
      github: result,
    };
  }
  if (provider === 'gitlab') {
    if (!supportsGitLabSessionCapabilityRedemption(tokenService)) return { unsupported: true };
    const result = await (rpcAuth === undefined
      ? tokenService.redeemGitLabSessionCapability(params)
      : tokenService.redeemGitLabSessionCapability(params, rpcAuth));
    if (!result.success) return { rejected: result.reason };
    return { headers: result.headers, removePrivateToken: true };
  }
  if (!supportsBitbucketSessionCapabilityRedemption(tokenService)) return { unsupported: true };
  const result = await (rpcAuth === undefined
    ? tokenService.redeemBitbucketSessionCapability(params)
    : tokenService.redeemBitbucketSessionCapability(params, rpcAuth));
  if (!result.success) return { rejected: result.reason };
  return { headers: result.headers, removePrivateToken: false };
}

/**
 * Redeems an admitted capability into the credential headers for one request. The caller sends
 * the request; this function only logs the redemption stage that failed, never a credential.
 * `rpcAuth` is the caller's `git-token-service:rpc.cloud-agent` STS token, absent when unminted.
 */
export async function redeemScmCapabilityHeaders(
  target: { method: string; url: string; contentType?: string; body?: Uint8Array },
  tokenService: unknown,
  capability: ResolvedScmCapability,
  outboundContainerId: string,
  rpcAuth?: string
): Promise<RedeemedScmHeaders | undefined> {
  const label = PROVIDER_LABELS[capability.provider];
  const logFields = {
    ...getSafeRequestLogFields(new Request(target.url, { method: target.method })),
    provider: capability.provider,
    capabilityVersion: getCapabilityVersion(capability.capability),
    outboundContainerId,
  };
  let result: Awaited<ReturnType<typeof redeem>>;
  try {
    result = await redeem(
      capability.provider,
      tokenService,
      {
        capability: capability.capability,
        outboundContainerId,
        requestMethod: target.method,
        requestUrl: target.url,
        ...(target.contentType === undefined ? {} : { requestContentType: target.contentType }),
        ...(target.body === undefined ? {} : { requestBody: target.body }),
      },
      rpcAuth
    );
  } catch (error) {
    logDiagnostic(
      'warn',
      { ...logFields, failureStage: 'redemption-rpc', errorClass: classifyDiagnosticError(error) },
      `Managed ${label} outbound redemption failed`
    );
    return undefined;
  }
  if ('unsupported' in result) {
    logDiagnostic(
      'warn',
      { ...logFields, failureStage: 'redemption-binding' },
      `Managed ${label} outbound redemption unavailable`
    );
    return undefined;
  }
  if ('rejected' in result) {
    logDiagnostic(
      'warn',
      { ...logFields, failureStage: 'redemption-policy', reason: result.rejected },
      `Managed ${label} outbound redemption rejected`
    );
    return undefined;
  }
  return result;
}

async function forwardRedeemedRequest(
  request: Request,
  headersToApply: Record<string, string | undefined>,
  options?: { removeGitLabPrivateToken?: boolean; body?: Uint8Array }
): Promise<Response> {
  const headers = new Headers(request.headers);
  headers.delete('Authorization');
  if (options?.removeGitLabPrivateToken) headers.delete('PRIVATE-TOKEN');
  if (options?.body !== undefined) {
    headers.set('Content-Length', String(options.body.byteLength));
  }
  for (const [name, value] of Object.entries(headersToApply)) {
    if (value !== undefined) headers.set(name, value);
  }
  return fetch(
    new Request(request, {
      headers,
      redirect: 'manual',
      signal: request.signal,
      ...(options?.body === undefined ? {} : { body: options.body }),
    })
  );
}

/** Only upload-pack reads can retry; receive-pack discovery shares the info/refs path. */
function isGitHubGitUploadRetryableRequest(request: Request): boolean {
  const url = new URL(request.url);
  if (classifyScmTarget(url) !== 'github-git') return false;
  const route = classifyScmRoute(url, 'github-git');
  if (request.method === 'GET') {
    return route === 'git-info-refs' && url.searchParams.get('service') === 'git-upload-pack';
  }
  if (request.method === 'POST') return route === 'git-upload-pack';
  return false;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new DOMException('The operation was aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}

async function forwardAbortAware(
  request: Request,
  headersToApply: Record<string, string | undefined>,
  signal: AbortSignal
): Promise<Response> {
  signal.throwIfAborted();
  const response = await forwardRedeemedRequest(request, headersToApply);
  if (signal.aborted) {
    void response.body?.cancel().catch(() => {});
    signal.throwIfAborted();
  }
  return response;
}

async function forwardGitHubGitWithRateLimitReset(
  signal: AbortSignal,
  createRequest: () => Request,
  headersToApply: Record<string, string | undefined>,
  maxRetryAttempts: number
): Promise<Response> {
  let response = await forwardAbortAware(createRequest(), headersToApply, signal);
  let attemptsUsed = 0;
  let remainingTotalWaitMs = GITHUB_RATE_LIMIT_MAX_RETRY_TOTAL_WAIT_MS;

  try {
    while (response.status === 429 && attemptsUsed < maxRetryAttempts) {
      signal.throwIfAborted();
      let diagnostic: Awaited<ReturnType<typeof inspectGitHubRateLimitResponse>>;
      try {
        diagnostic = await inspectGitHubRateLimitResponse(response);
      } catch {
        diagnostic = undefined;
      }
      signal.throwIfAborted();
      if (!diagnostic) return response;

      const delayMs = resolveGitHubRateLimitRetryDelayMs(diagnostic, Date.now());
      if (delayMs === undefined || delayMs > remainingTotalWaitMs) return response;

      void response.body?.cancel().catch(() => {});
      await sleep(delayMs, signal);
      signal.throwIfAborted();
      remainingTotalWaitMs -= delayMs;
      attemptsUsed += 1;
      logDiagnostic(
        'info',
        { retryDelayMs: delayMs, retryAttempt: attemptsUsed },
        'Managed GitHub git request rate limited; retrying after observed reset'
      );
      response = await forwardAbortAware(createRequest(), headersToApply, signal);
    }
    if (signal.aborted) {
      void response.body?.cancel().catch(() => {});
      signal.throwIfAborted();
    }
    return response;
  } catch (error) {
    void response.body?.cancel().catch(() => {});
    throw error;
  }
}

async function forwardGitHub(
  request: Request,
  headersToApply: RedeemedScmHeaders['headers'],
  requestBody: Uint8Array | undefined
) {
  request.signal.throwIfAborted();
  if (!isGitHubGitUploadRetryableRequest(request))
    return forwardRedeemedRequest(request, headersToApply, { body: requestBody });
  if (request.method !== 'POST')
    return forwardGitHubGitWithRateLimitReset(
      request.signal,
      () => request,
      headersToApply,
      GITHUB_RATE_LIMIT_MAX_RETRY_ATTEMPTS
    );
  const bodyBytes =
    requestBody ??
    (await readBoundedRequestBodyBytes(
      request,
      GITHUB_GIT_RETRY_MAX_BODY_BYTES,
      undefined,
      request.signal
    ));
  request.signal.throwIfAborted();
  // Over the replay cap: forward once unchanged and return the real response.
  if (bodyBytes === undefined) return forwardRedeemedRequest(request, headersToApply);
  return forwardGitHubGitWithRateLimitReset(
    request.signal,
    () =>
      new Request(request.url, {
        method: request.method,
        headers: request.headers,
        body: bodyBytes,
        signal: request.signal,
      }),
    headersToApply,
    GITHUB_RATE_LIMIT_MAX_RETRY_ATTEMPTS
  );
}

/**
 * A GitHub 403 carries both rate-limit and permission refusals. Only a 429 status, an
 * exhausted quota, a limit body signal, or retry-after is rate-limit evidence.
 */
function hasGitHubRateLimitEvidence(
  status: number,
  diagnostic: GitHubRateLimitDiagnostic | undefined
): boolean {
  if (status === 429) return true;
  if (!diagnostic) return false;
  return (
    diagnostic.quotaClass !== 'unknown' ||
    diagnostic.bodySignal === 'too_many_requests' ||
    diagnostic.githubRetryAfter !== undefined
  );
}

async function logGitHubUpstreamError(
  response: Response,
  logFields: Record<string, unknown>,
  redemption: GitHubRedemption | undefined
) {
  let diagnostic: GitHubRateLimitDiagnostic | undefined;
  try {
    diagnostic = await inspectGitHubRateLimitResponse(response);
  } catch {
    diagnostic = undefined;
  }
  const correlationFields = {
    ...logFields,
    githubInstallationId: redemption?.installationId ?? null,
    githubAuthSource: redemption?.source ?? null,
    githubAppType: redemption?.appType ?? null,
    upstreamStatus: response.status,
  };
  if (hasGitHubRateLimitEvidence(response.status, diagnostic)) {
    logDiagnostic(
      'warn',
      {
        ...correlationFields,
        quotaClass: diagnostic?.quotaClass ?? 'unknown',
        bodySignal: diagnostic?.bodySignal ?? 'none',
        ...(diagnostic
          ? {
              githubRateLimitLimit: diagnostic.githubRateLimitLimit,
              githubRateLimitRemaining: diagnostic.githubRateLimitRemaining,
              githubRateLimitUsed: diagnostic.githubRateLimitUsed,
              githubRateLimitReset: diagnostic.githubRateLimitReset,
              githubRateLimitResource: diagnostic.githubRateLimitResource,
              githubRetryAfter: diagnostic.githubRetryAfter,
            }
          : {}),
      },
      'Managed GitHub upstream rate-limit response'
    );
    return;
  }
  logDiagnostic(
    'info',
    {
      ...correlationFields,
      quotaClass: diagnostic?.quotaClass ?? 'unknown',
      bodySignal: diagnostic?.bodySignal ?? 'none',
      accessSignal: diagnostic?.accessSignal ?? 'none',
    },
    'Managed GitHub upstream access denied'
  );
}

function isGitHubGraphqlPost(request: Request): boolean {
  if (request.method !== 'POST') return false;
  try {
    const url = new URL(request.url);
    return url.hostname === 'api.github.com' && url.pathname === '/graphql';
  } catch {
    return false;
  }
}

/**
 * The container outbound handler caps one outbound request body (Cloudflare platform default,
 * 100 MiB) and the account can raise it. Only the containers path sets this, and only a
 * receive-pack POST is classified. The Worker names the observed 413 and never rejects a body
 * itself.
 */
export type ScmForwardingOptions = {
  containerOutboundRequestBodyLimitBytes?: number;
  requireReadOnlyGitHub?: true;
  /** The caller's `git-token-service:rpc.cloud-agent` STS token for the redemption RPC. */
  rpcAuth?: string;
};

/**
 * The caller must admit the provider identity and resolve any alias before calling this entry.
 * The redeemed credential travels on the provider's direct path. No sandbox-selected request may
 * use the shared GitHub egress; only fixed Kilo backend operations do.
 */
export async function forwardResolvedScmCapability(
  request: Request,
  tokenService: unknown,
  capability: ResolvedScmCapability,
  outboundContainerId: string,
  options?: ScmForwardingOptions
): Promise<Response> {
  const headers = new Headers(request.headers);
  headers.set('Host', new URL(request.url).host);
  request = new Request(request, { headers });
  request.signal.throwIfAborted();
  const configuredBodyLimitBytes = options?.containerOutboundRequestBodyLimitBytes;
  const bodyLimitBytes =
    configuredBodyLimitBytes !== undefined && isManagedReceivePackPost(request)
      ? configuredBodyLimitBytes
      : undefined;
  const declaredBodyBytes = bodyLimitBytes === undefined ? null : declaredRequestBodyBytes(request);
  // Workers derives the outgoing framing from the body source, so a pass-through stream would
  // turn a fixed-length push into a chunked upload. Keep that request unchanged and count only
  // an unknown-length body.
  const countedBody =
    bodyLimitBytes === undefined || declaredBodyBytes !== null
      ? undefined
      : countForwardedRequestBodyBytes(request);
  if (countedBody) request = countedBody.request;
  const label = PROVIDER_LABELS[capability.provider];
  const unavailable = () => new Response(`${label} authorization unavailable`, { status: 502 });
  const logFields = {
    ...getSafeRequestLogFields(request),
    provider: capability.provider,
    capabilityVersion: getCapabilityVersion(capability.capability),
    outboundContainerId,
  };
  const isTaskCapability =
    capability.provider === 'github' &&
    capability.capability.startsWith(GITHUB_TASK_CAPABILITY_PREFIX);
  const isLegacyGraphql =
    capability.provider === 'github' && !isTaskCapability && isGitHubGraphqlPost(request);
  const requestContentType =
    isTaskCapability || isLegacyGraphql
      ? (request.headers.get('Content-Type') ?? undefined)
      : undefined;
  const mediaType = requestContentType?.split(';', 1)[0].trim().toLowerCase();
  let requestBody: Uint8Array | undefined;
  // The policy inspects JSON payloads (and kgh3 LFS JSON); Git packs and uploads stay streaming.
  if (
    request.body &&
    (mediaType === 'application/json' ||
      (isTaskCapability && mediaType === GITHUB_LFS_CONTENT_TYPE))
  ) {
    const limit = isLegacyGraphql ? MAX_GITHUB_LEGACY_GRAPHQL_BYTES : MAX_GITHUB_TASK_JSON_BYTES;
    requestBody = await consumeBoundedRequestBodyBytes(request, limit, undefined, request.signal);
    request.signal.throwIfAborted();
    if (requestBody === undefined) {
      logDiagnostic(
        'warn',
        { ...logFields, failureStage: 'redemption-body' },
        'Managed GitHub outbound request body unavailable'
      );
      return unavailable();
    }
  }
  const redeemed = await redeemScmCapabilityHeaders(
    {
      method: request.method,
      url: request.url,
      contentType: requestContentType,
      body: requestBody,
    },
    tokenService,
    capability,
    outboundContainerId,
    options?.rpcAuth
  );
  request.signal.throwIfAborted();
  if (!redeemed) return unavailable();
  if (
    options?.requireReadOnlyGitHub &&
    (redeemed.github?.readOnly !== true ||
      redeemed.github.source !== 'installation' ||
      !redeemed.headers.authorization)
  )
    return unavailable();
  let response: Response;
  try {
    response =
      capability.provider === 'github'
        ? await forwardGitHub(request, redeemed.headers, requestBody)
        : await forwardRedeemedRequest(request, redeemed.headers, {
            removeGitLabPrivateToken: redeemed.removePrivateToken,
          });
  } catch (error) {
    request.signal.throwIfAborted();
    logDiagnostic(
      'warn',
      {
        ...logFields,
        failureStage: 'upstream-forward',
        errorClass: classifyDiagnosticError(error),
      },
      `Managed ${label} outbound forwarding failed`
    );
    return unavailable();
  }
  if (request.signal.aborted) {
    void response.body?.cancel().catch(() => {});
    request.signal.throwIfAborted();
  }
  const bodyLimitCause =
    bodyLimitBytes === undefined
      ? undefined
      : containerOutboundBodyLimitCause(response.status, bodyLimitBytes, {
          declaredBodyBytes,
          forwardedBodyBytes: countedBody?.forwardedBodyBytes() ?? null,
        });
  if (capability.provider === 'github' && (response.status === 403 || response.status === 429))
    await logGitHubUpstreamError(response, logFields, redeemed.github);
  else if (bodyLimitCause) {
    logDiagnostic(
      'warn',
      {
        ...logFields,
        failureStage: 'container-outbound-body-limit',
        upstreamStatus: response.status,
        ...bodyLimitCause,
      },
      'Managed SCM push body rejected at the container outbound limit'
    );
    void response.body?.cancel().catch(() => {});
    return containerOutboundBodyLimitResponse(bodyLimitCause.bodyLimitBytes);
  } else if (response.status >= 400)
    logDiagnostic(
      'warn',
      { ...logFields, upstreamStatus: response.status },
      'Managed SCM upstream error response'
    );
  if (request.signal.aborted) {
    void response.body?.cancel().catch(() => {});
    request.signal.throwIfAborted();
  }
  return response;
}
