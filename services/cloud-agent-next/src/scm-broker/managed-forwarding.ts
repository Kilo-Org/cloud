import { GITHUB_LFS_CONTENT_TYPE } from '@kilocode/worker-utils/github-task-lfs';
import {
  GITHUB_TASK_CAPABILITY_PREFIX,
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
} from '../github-rate-limit-diagnostics.js';
import type { GitTokenService } from '../types.js';
import type { ResolvedScmCapability } from './authorization.js';
import { GITHUB_EGRESS_CALLER } from './github-egress.js';
import type { GitHubEgressFetch } from '@kilocode/github-egress-client';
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
/** The `fetch` that sends one request through the shared egress. */
export type GitHubEgressFetchBuilder = (organizationId: string) => GitHubEgressFetch;
/** The transport for one managed upstream request; direct `fetch` when the route is direct. */
type GitHubUpstreamFetch = (request: Request) => Promise<Response>;
const PROVIDER_LABELS = { github: 'GitHub', gitlab: 'GitLab', bitbucket: 'Bitbucket' } as const;

async function redeem(
  provider: ResolvedScmCapability['provider'],
  tokenService: unknown,
  params: RedemptionParams
): Promise<RedeemedScmHeaders | { unsupported: true } | { rejected: string }> {
  if (provider === 'github') {
    if (!supportsGitHubSessionCapabilityRedemption(tokenService)) return { unsupported: true };
    const result = await tokenService.redeemGitHubSessionCapability(params);
    if (!result.success) return { rejected: result.reason };
    return {
      headers: { authorization: result.authorization ?? undefined },
      removePrivateToken: false,
      github: result,
    };
  }
  if (provider === 'gitlab') {
    if (!supportsGitLabSessionCapabilityRedemption(tokenService)) return { unsupported: true };
    const result = await tokenService.redeemGitLabSessionCapability(params);
    if (!result.success) return { rejected: result.reason };
    return { headers: result.headers, removePrivateToken: true };
  }
  if (!supportsBitbucketSessionCapabilityRedemption(tokenService)) return { unsupported: true };
  const result = await tokenService.redeemBitbucketSessionCapability(params);
  if (!result.success) return { rejected: result.reason };
  return { headers: result.headers, removePrivateToken: false };
}

/**
 * Redeems an admitted capability into the credential headers for one request. The caller sends
 * the request; this function only logs the redemption stage that failed, never a credential.
 */
export async function redeemScmCapabilityHeaders(
  target: { method: string; url: string; contentType?: string; body?: Uint8Array },
  tokenService: unknown,
  capability: ResolvedScmCapability,
  outboundContainerId: string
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
    result = await redeem(capability.provider, tokenService, {
      capability: capability.capability,
      outboundContainerId,
      requestMethod: target.method,
      requestUrl: target.url,
      ...(target.contentType === undefined ? {} : { requestContentType: target.contentType }),
      ...(target.body === undefined ? {} : { requestBody: target.body }),
    });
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
  options?: {
    removeGitLabPrivateToken?: boolean;
    body?: Uint8Array;
    upstream?: GitHubUpstreamFetch;
  }
): Promise<Response> {
  const headers = new Headers(request.headers);
  headers.delete('Authorization');
  if (options?.removeGitLabPrivateToken) headers.delete('PRIVATE-TOKEN');
  // The egress addresses GitHub through its own origin; its path names the GitHub host.
  if (options?.upstream !== undefined) headers.delete('Host');
  for (const [name, value] of Object.entries(headersToApply)) {
    if (value !== undefined) headers.set(name, value);
  }
  const forwarded = new Request(request, {
    headers,
    redirect: 'manual',
    ...(options?.body === undefined ? {} : { body: options.body }),
  });
  const upstream = options?.upstream;
  return upstream === undefined ? fetch(forwarded) : upstream(forwarded);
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

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function forwardGitHubGitWithRateLimitReset(
  createRequest: () => Request,
  headersToApply: Record<string, string | undefined>,
  maxRetryAttempts: number,
  upstream?: GitHubUpstreamFetch
): Promise<Response> {
  let response = await forwardRedeemedRequest(createRequest(), headersToApply, { upstream });
  let attemptsUsed = 0;
  let remainingTotalWaitMs = GITHUB_RATE_LIMIT_MAX_RETRY_TOTAL_WAIT_MS;

  while (response.status === 429 && attemptsUsed < maxRetryAttempts) {
    let diagnostic: Awaited<ReturnType<typeof inspectGitHubRateLimitResponse>>;
    try {
      diagnostic = await inspectGitHubRateLimitResponse(response);
    } catch {
      diagnostic = undefined;
    }
    if (!diagnostic) return response;

    const delayMs = resolveGitHubRateLimitRetryDelayMs(diagnostic, Date.now());
    if (delayMs === undefined || delayMs > remainingTotalWaitMs) return response;

    void response.body?.cancel().catch(() => {});
    await sleep(delayMs);
    remainingTotalWaitMs -= delayMs;
    attemptsUsed += 1;
    logDiagnostic(
      'info',
      { retryDelayMs: delayMs, retryAttempt: attemptsUsed },
      'Managed GitHub git request rate limited; retrying after observed reset'
    );
    response = await forwardRedeemedRequest(createRequest(), headersToApply, { upstream });
  }
  return response;
}

async function forwardGitHub(
  request: Request,
  headersToApply: RedeemedScmHeaders['headers'],
  requestBody: Uint8Array | undefined,
  upstream?: GitHubUpstreamFetch
) {
  if (!isGitHubGitUploadRetryableRequest(request))
    return forwardRedeemedRequest(request, headersToApply, { body: requestBody, upstream });
  if (request.method !== 'POST')
    return forwardGitHubGitWithRateLimitReset(
      () => request,
      headersToApply,
      GITHUB_RATE_LIMIT_MAX_RETRY_ATTEMPTS,
      upstream
    );
  const bodyBytes =
    requestBody ?? (await readBoundedRequestBodyBytes(request, GITHUB_GIT_RETRY_MAX_BODY_BYTES));
  // Over the replay cap: forward once unchanged and return the real response.
  if (bodyBytes === undefined) return forwardRedeemedRequest(request, headersToApply, { upstream });
  return forwardGitHubGitWithRateLimitReset(
    () =>
      new Request(request.url, {
        method: request.method,
        headers: request.headers,
        body: bodyBytes,
      }),
    headersToApply,
    GITHUB_RATE_LIMIT_MAX_RETRY_ATTEMPTS,
    upstream
  );
}

async function logGitHubRateLimit(
  response: Response,
  logFields: Record<string, unknown>,
  redemption: GitHubRedemption | undefined
) {
  let rateLimitDiagnostic;
  try {
    rateLimitDiagnostic = await inspectGitHubRateLimitResponse(response);
  } catch {
    rateLimitDiagnostic = undefined;
  }
  logDiagnostic(
    'warn',
    {
      ...logFields,
      githubInstallationId: redemption?.installationId ?? null,
      githubAuthSource: redemption?.source ?? null,
      githubAppType: redemption?.appType ?? null,
      upstreamStatus: response.status,
      quotaClass: rateLimitDiagnostic?.quotaClass ?? 'unknown',
      bodySignal: rateLimitDiagnostic?.bodySignal ?? 'none',
      ...(rateLimitDiagnostic
        ? {
            githubRateLimitLimit: rateLimitDiagnostic.githubRateLimitLimit,
            githubRateLimitRemaining: rateLimitDiagnostic.githubRateLimitRemaining,
            githubRateLimitUsed: rateLimitDiagnostic.githubRateLimitUsed,
            githubRateLimitReset: rateLimitDiagnostic.githubRateLimitReset,
            githubRateLimitResource: rateLimitDiagnostic.githubRateLimitResource,
            githubRetryAfter: rateLimitDiagnostic.githubRetryAfter,
          }
        : {}),
    },
    'Managed GitHub upstream rate-limit response'
  );
}

/**
 * Container Git stays on its existing direct path in v1: the egress does not carry the large
 * upload-pack and receive-pack bodies, and LFS transfers share the same host and size limits. A
 * capability whose route is shared sends every other GitHub request through the egress.
 */
function isGitHubContainerGitRequest(request: Request): boolean {
  return classifyScmTarget(new URL(request.url)) === 'github-git';
}

/**
 * GitHub archive reads answer with a codeload redirect. The shared egress does not return
 * `Location`, so the caller cannot follow it; the request is refused locally instead.
 */
function isGitHubArchiveRequest(request: Request): boolean {
  const url = new URL(request.url);
  return (
    url.hostname === 'api.github.com' &&
    /^\/repos\/[^/]+\/[^/]+\/(?:tarball|zipball)(?:\/|$)/i.test(url.pathname)
  );
}

const GITHUB_ARCHIVE_REDIRECT_UNSUPPORTED = 'egress_archive_redirect_unsupported';

function logGitHubArchiveRedirectRefused(request: Request): void {
  console.log(
    JSON.stringify({
      event: 'github_egress_denied',
      code: GITHUB_ARCHIVE_REDIRECT_UNSUPPORTED,
      caller: GITHUB_EGRESS_CALLER,
      host: 'api.github.com',
      method: request.method,
    })
  );
}

function archiveRedirectUnsupported(): Response {
  return new Response('GitHub archive downloads are unavailable for this organization', {
    status: 502,
  });
}

/**
 * The caller must admit the provider identity and resolve any alias before calling this entry.
 * `githubEgress` builds the shared-route `fetch`; when the redeem result selects that route and no
 * builder is available, or building fails, the request fails closed instead of using global
 * `fetch`.
 */
export async function forwardResolvedScmCapability(
  request: Request,
  tokenService: unknown,
  capability: ResolvedScmCapability,
  outboundContainerId: string,
  githubEgress?: GitHubEgressFetchBuilder
): Promise<Response> {
  const headers = new Headers(request.headers);
  headers.set('Host', new URL(request.url).host);
  request = new Request(request, { headers });
  const label = PROVIDER_LABELS[capability.provider];
  const unavailable = () => new Response(`${label} authorization unavailable`, { status: 502 });
  const logFields = {
    ...getSafeRequestLogFields(request),
    provider: capability.provider,
    capabilityVersion: getCapabilityVersion(capability.capability),
    outboundContainerId,
  };
  const requestContentType =
    capability.provider === 'github' &&
    capability.capability.startsWith(GITHUB_TASK_CAPABILITY_PREFIX)
      ? (request.headers.get('Content-Type') ?? undefined)
      : undefined;
  const mediaType = requestContentType?.split(';', 1)[0].trim().toLowerCase();
  let requestBody: Uint8Array | undefined;
  // The policy inspects JSON payloads; Git packs and LFS object transfers stay streaming.
  if (request.body && (mediaType === 'application/json' || mediaType === GITHUB_LFS_CONTENT_TYPE)) {
    requestBody = await consumeBoundedRequestBodyBytes(request, MAX_GITHUB_TASK_JSON_BYTES);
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
    outboundContainerId
  );
  if (!redeemed) return unavailable();
  let upstream: GitHubUpstreamFetch | undefined;
  const egress = redeemed.github?.egress;
  if (capability.provider === 'github' && egress?.route === 'shared') {
    if (isGitHubArchiveRequest(request)) {
      logGitHubArchiveRedirectRefused(request);
      return archiveRedirectUnsupported();
    }
    if (!isGitHubContainerGitRequest(request)) {
      if (githubEgress === undefined) {
        logDiagnostic(
          'warn',
          { ...logFields, failureStage: 'egress-configuration' },
          'Managed GitHub egress route unavailable'
        );
        return unavailable();
      }
      try {
        upstream = githubEgress(egress.organizationId);
      } catch (error) {
        logDiagnostic(
          'warn',
          {
            ...logFields,
            failureStage: 'egress-configuration',
            errorClass: classifyDiagnosticError(error),
          },
          'Managed GitHub egress route failed'
        );
        return unavailable();
      }
    }
  }
  let response: Response;
  try {
    response =
      capability.provider === 'github'
        ? await forwardGitHub(request, redeemed.headers, requestBody, upstream)
        : await forwardRedeemedRequest(request, redeemed.headers, {
            removeGitLabPrivateToken: redeemed.removePrivateToken,
          });
  } catch (error) {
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
  if (capability.provider === 'github' && (response.status === 403 || response.status === 429))
    await logGitHubRateLimit(response, logFields, redeemed.github);
  else if (response.status >= 400)
    logDiagnostic(
      'warn',
      { ...logFields, upstreamStatus: response.status },
      'Managed SCM upstream error response'
    );
  return response;
}
