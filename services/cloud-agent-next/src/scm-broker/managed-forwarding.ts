import { workflowPermissionDenial } from './github-workflow-denial.js';
import { getGitHubTaskArchive } from '@kilocode/worker-utils/github-task-archive';
import { getGitHubTaskLfsRoute } from '@kilocode/worker-utils/github-task-lfs';
import {
  CURRENT_CAPABILITY_PREFIX,
  GITHUB_TASK_CAPABILITY_PREFIX,
  MAX_GITHUB_LEGACY_GRAPHQL_BYTES,
  GITHUB_WORKSPACE_CAPABILITY_PREFIX,
} from '@kilocode/worker-utils/scm-capability-contract';
import {
  consumeBoundedRequestBodyBytes,
  readBoundedRequestBodyBytes,
} from '../bounded-request-body.js';
import { forwardGitHubTaskArchive } from '../github-task-archive.js';
import { forwardGitHubTaskLfs } from '../github-task-lfs.js';
import { prepareGitHubTaskRequest } from '../github-task-outbound.js';
import {
  GITHUB_RATE_LIMIT_MAX_RETRY_ATTEMPTS,
  GITHUB_RATE_LIMIT_MAX_RETRY_TOTAL_WAIT_MS,
  inspectGitHubRateLimitResponse,
  resolveGitHubRateLimitRetryDelayMs,
  type GitHubRateLimitDiagnostic,
} from '../github-rate-limit-diagnostics.js';
import type { GitTokenService } from '../types.js';
import { classifyScmAuthorization, type ResolvedScmCapability } from './authorization.js';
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
  workspaceSandboxId?: string;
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

async function redeemWithDiagnostics(
  target: { method: string; url: string; contentType?: string; body?: Uint8Array },
  tokenService: unknown,
  capability: ResolvedScmCapability,
  outboundContainerId: string,
  workspaceSandboxId?: string
): Promise<RedeemedScmHeaders | { rejected: string } | undefined> {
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
      ...(capability.provider === 'github' && workspaceSandboxId ? { workspaceSandboxId } : {}),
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
  }
  return result;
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
  const result = await redeemWithDiagnostics(target, tokenService, capability, outboundContainerId);
  return result && !('rejected' in result) ? result : undefined;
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

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function forwardGitHubGitWithRateLimitReset(
  createRequest: () => Request,
  headersToApply: Record<string, string | undefined>,
  maxRetryAttempts: number,
  reauthorize: () => Promise<Record<string, string | undefined> | null>
): Promise<Response> {
  let response = await forwardRedeemedRequest(createRequest(), headersToApply);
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
    const currentHeaders = await reauthorize();
    if (!currentHeaders)
      return new Response('authorization_unavailable: Retry the operation in this workspace.', {
        status: 503,
      });
    response = await forwardRedeemedRequest(createRequest(), currentHeaders);
  }
  return response;
}

async function forwardGitHub(
  request: Request,
  headersToApply: RedeemedScmHeaders['headers'],
  reauthorize: () => Promise<Record<string, string | undefined> | null>
) {
  if (!isGitHubGitUploadRetryableRequest(request))
    return forwardRedeemedRequest(request, headersToApply);
  if (request.method !== 'POST')
    return forwardGitHubGitWithRateLimitReset(
      () => request,
      headersToApply,
      GITHUB_RATE_LIMIT_MAX_RETRY_ATTEMPTS,
      reauthorize
    );
  const bodyBytes = await readBoundedRequestBodyBytes(request, GITHUB_GIT_RETRY_MAX_BODY_BYTES);
  // Over the replay cap: forward once unchanged and return the real response.
  if (bodyBytes === undefined) return forwardRedeemedRequest(request, headersToApply);
  return forwardGitHubGitWithRateLimitReset(
    () =>
      new Request(request.url, {
        method: request.method,
        headers: request.headers,
        body: bodyBytes,
      }),
    headersToApply,
    GITHUB_RATE_LIMIT_MAX_RETRY_ATTEMPTS,
    reauthorize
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
  workspaceSandboxId?: string;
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
  const taskAuthorization =
    capability.provider === 'github' &&
    (capability.capability.startsWith(GITHUB_TASK_CAPABILITY_PREFIX) ||
      capability.capability.startsWith(GITHUB_WORKSPACE_CAPABILITY_PREFIX));
  if (
    capability.provider === 'github' &&
    !taskAuthorization &&
    !capability.capability.startsWith(CURRENT_CAPABILITY_PREFIX.github)
  )
    return new Response('GitHub authorization unavailable', { status: 403 });
  // The guest presents its own credential. LFS follow-up requests must present it again.
  const presented = classifyScmAuthorization({
    authorization: request.headers.get('Authorization'),
  });
  const clientCredential =
    presented.type === 'managed' ? presented.value.capability : capability.capability;
  const prepared = taskAuthorization
    ? await prepareGitHubTaskRequest(request)
    : ({ ok: true, request, policyBody: undefined } as const);
  if (!prepared.ok) {
    logDiagnostic(
      'warn',
      { ...logFields, failureStage: 'task-request', reason: prepared.reason },
      'Managed GitHub request is outside the task policy'
    );
    return new Response('GitHub request is outside the task policy', { status: 403 });
  }
  request = prepared.request;
  const isLegacyGraphql =
    capability.provider === 'github' && !taskAuthorization && isGitHubGraphqlPost(request);
  const requestContentType =
    taskAuthorization || isLegacyGraphql
      ? (request.headers.get('Content-Type') ?? undefined)
      : undefined;
  const mediaType = requestContentType?.split(';', 1)[0].trim().toLowerCase();
  let legacyGraphqlBody: Uint8Array | undefined;
  if (isLegacyGraphql && request.body && mediaType === 'application/json') {
    legacyGraphqlBody = await consumeBoundedRequestBodyBytes(
      request,
      MAX_GITHUB_LEGACY_GRAPHQL_BYTES
    );
    if (legacyGraphqlBody === undefined) {
      logDiagnostic(
        'warn',
        { ...logFields, failureStage: 'redemption-body' },
        'Managed GitHub outbound request body unavailable'
      );
      return unavailable();
    }
  }

  const result = await redeemWithDiagnostics(
    {
      method: request.method,
      url: request.url,
      contentType: requestContentType,
      body: prepared.policyBody ?? legacyGraphqlBody,
    },
    tokenService,
    capability,
    outboundContainerId,
    options?.workspaceSandboxId
  );
  if (!result || 'rejected' in result) {
    if (capability.provider === 'github') await request.body?.cancel().catch(() => undefined);
    if (!result || capability.provider !== 'github') return unavailable();
    if (taskAuthorization) {
      if (
        result.rejected === 'capability_configuration_error' ||
        result.rejected === 'repository_permissions_unavailable'
      )
        return unavailable();
      if (result.rejected === 'container_mismatch')
        return new Response('GitHub authorization denied', { status: 403 });
      const retryable = ['authorization_unavailable', 'source_unavailable'].includes(
        result.rejected
      );
      return new Response(
        `${result.rejected}: Open Repository access, then retry the operation in this workspace.`,
        { status: retryable ? 503 : 403 }
      );
    }
    return result.rejected === 'container_mismatch'
      ? new Response('GitHub authorization denied', { status: 403 })
      : unavailable();
  }
  const reauthorize = async () => {
    const current = await redeemWithDiagnostics(
      {
        method: request.method,
        url: request.url,
        contentType: requestContentType,
        body: prepared.policyBody ?? legacyGraphqlBody,
      },
      tokenService,
      capability,
      outboundContainerId,
      options?.workspaceSandboxId
    );
    return current && !('rejected' in current) ? current.headers : null;
  };
  let response: Response;
  try {
    if (taskAuthorization && getGitHubTaskArchive(new URL(request.url))) {
      response = await forwardGitHubTaskArchive(request, result.github?.authorization ?? null);
    } else if (taskAuthorization && getGitHubTaskLfsRoute(new URL(request.url))) {
      response = await forwardGitHubTaskLfs({
        request,
        policyBody: prepared.policyBody,
        authorization: result.github?.authorization ?? null,
        capability: clientCredential,
      });
    } else if (legacyGraphqlBody !== undefined) {
      response = await forwardRedeemedRequest(request, result.headers, { body: legacyGraphqlBody });
    } else {
      response =
        capability.provider === 'github'
          ? await forwardGitHub(request, result.headers, reauthorize)
          : await forwardRedeemedRequest(request, result.headers, {
              removeGitLabPrivateToken: result.removePrivateToken,
            });
    }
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
  const workflowDenied = taskAuthorization ? await workflowPermissionDenial(response) : null;
  if (workflowDenied) return workflowDenied;
  const bodyLimitCause =
    bodyLimitBytes === undefined
      ? undefined
      : containerOutboundBodyLimitCause(response.status, bodyLimitBytes, {
          declaredBodyBytes,
          forwardedBodyBytes: countedBody?.forwardedBodyBytes() ?? null,
        });
  if (capability.provider === 'github' && (response.status === 403 || response.status === 429))
    await logGitHubUpstreamError(response, logFields, result.github);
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
  return response;
}
