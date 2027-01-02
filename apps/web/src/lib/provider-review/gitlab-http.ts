import 'server-only';

import {
  fetchGitLabBoundToAddress,
  GITLAB_REQUEST_TIMEOUT_MS,
  GITLAB_RESPONSE_TOO_LARGE_MESSAGE,
  MAX_GITLAB_RESPONSE_BYTES,
  readBoundedGitLabResponse,
} from '@/lib/integrations/platforms/gitlab/adapter';
import {
  buildGitLabUrl,
  resolveGitLabUrlSafely,
} from '@/lib/integrations/platforms/gitlab/instance-url';
import {
  classifyGitLabError,
  GitLabApiStatusError,
  GitLabReviewError,
} from './gitlab-authorization';

/**
 * One JSON request against the authorized instance. The instance URL is the
 * server-derived one from authorizeProject/authorizeOwner. The URL is resolved
 * once with the adapter's guard and the request is then bound to that exact
 * resolved address, so a stored self-managed host cannot be DNS-rebound
 * between the check and the connect.
 */
export async function requestGitLabJson<T>(
  access: { accessToken: string; instanceUrl: string },
  path: string,
  request: {
    method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
    query?: Record<string, string | number | boolean | undefined>;
    body?: unknown;
  } = {}
): Promise<T> {
  const query = request.query
    ? (Object.fromEntries(
        Object.entries(request.query).filter(([, value]) => value !== undefined)
      ) as Record<string, string | number | boolean>)
    : undefined;
  const url = buildGitLabUrl(access.instanceUrl, path, query);
  try {
    const response = await fetchGitLabValidated(url, {
      method: request.method ?? 'GET',
      headers: {
        Authorization: `Bearer ${access.accessToken}`,
        Accept: 'application/json',
        ...(request.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: request.body !== undefined ? JSON.stringify(request.body) : undefined,
      redirect: 'manual',
      signal: AbortSignal.timeout(GITLAB_REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      // Only the status survives — the provider body is never re-emitted.
      throw new GitLabApiStatusError(
        response.status,
        `GitLab ${request.method ?? 'GET'} request failed: ${response.status}`
      );
    }
    if (response.status === 204) {
      return undefined as T;
    }
    return (await response.json()) as T;
  } catch (error) {
    // This layer has no owner: the status travels on the classified error so
    // the owner-aware caller can weigh a 403 against the connection's owner.
    throw classifyGitLabError(error);
  }
}
/**
 * A raw file read using the same validated transport as JSON requests, with a
 * caller-supplied byte ceiling enforced before the response body is buffered.
 */
export async function requestGitLabText(
  access: { accessToken: string; instanceUrl: string },
  path: string,
  query: Record<string, string | number | boolean>,
  maxResponseBytes: number,
  tooLargeMessage: string
): Promise<string> {
  try {
    const url = buildGitLabUrl(access.instanceUrl, path, query);
    const response = await fetchGitLabValidated(
      url,
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${access.accessToken}` },
        redirect: 'manual',
        signal: AbortSignal.timeout(GITLAB_REQUEST_TIMEOUT_MS),
      },
      maxResponseBytes
    );
    if (!response.ok) {
      throw new GitLabApiStatusError(
        response.status,
        `GitLab GET request failed: ${response.status}`
      );
    }
    return await response.text();
  } catch (error) {
    if (
      maxResponseBytes < MAX_GITLAB_RESPONSE_BYTES &&
      error instanceof Error &&
      error.message === GITLAB_RESPONSE_TOO_LARGE_MESSAGE
    ) {
      throw new GitLabReviewError('too_large', tooLargeMessage);
    }
    throw classifyGitLabError(error);
  }
}

/**
 * Resolve the URL once (refusing unsafe hosts), then send the request bound
 * to the resolved address. Both transports enforce the supplied response-byte
 * ceiling before buffering the body.
 */
async function fetchGitLabValidated(
  url: string,
  init: RequestInit,
  maxResponseBytes = MAX_GITLAB_RESPONSE_BYTES
): Promise<Response> {
  const resolvedUrl = await resolveGitLabUrlSafely(url);
  if (!resolvedUrl.address) {
    return readBoundedGitLabResponse(await fetch(url, { ...init, redirect: 'manual' }), {
      maxResponseBytes,
      signal: init.signal ?? undefined,
      preserveReadError: true,
    });
  }
  return fetchGitLabBoundToAddress(
    { ...resolvedUrl, address: resolvedUrl.address },
    init,
    maxResponseBytes
  );
}
