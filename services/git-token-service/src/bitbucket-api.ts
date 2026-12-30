import {
  BitbucketWorkspaceSlugSchema,
  collectBitbucketWorkspaceRepositories,
  normalizeBitbucketUuid,
  type BitbucketRepository,
  type BitbucketRepositoryTraversalErrorCode,
} from '@kilocode/worker-utils/bitbucket-workspace-access-token';
import { ResponseTooLargeError, readBoundedJsonBody } from './lib/bounded-read.js';

const BITBUCKET_MAX_RESPONSE_BYTES = 1_000_000;
const BITBUCKET_REQUEST_TIMEOUT_MS = 10_000;
const BITBUCKET_MAX_REQUEST_TIMEOUT_MS = 30_000;

export type { BitbucketRepository };

export type BitbucketRepositoryApiOptions = {
  accessToken: string;
  workspace: {
    slug: string;
    uuid: string;
  };
  fetch?: typeof fetch;
  requestTimeoutMs?: number;
};

export type BitbucketApiErrorCode =
  | 'invalid_request'
  | 'request_failed'
  | 'request_timed_out'
  | 'transport_failed'
  | 'authentication_rejected'
  | 'insufficient_permissions'
  | 'not_found'
  | 'rate_limited'
  | 'provider_unavailable'
  | 'redirect_rejected'
  | 'invalid_response'
  | 'workspace_mismatch'
  | 'invalid_pagination'
  | 'page_limit_exceeded'
  | 'item_limit_exceeded'
  | 'response_too_large';

export class BitbucketApiError extends Error {
  constructor(readonly code: BitbucketApiErrorCode) {
    super(code);
    this.name = 'BitbucketApiError';
  }
}

function isValidBitbucketPathSegment(value: string): boolean {
  return BitbucketWorkspaceSlugSchema.safeParse(value).success;
}

function hasNonVisibleAscii(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x21 || code > 0x7e) return true;
  }
  return false;
}

async function readBoundedJson(response: Response, signal: AbortSignal): Promise<unknown> {
  if (!response.body) throw new BitbucketApiError('invalid_response');

  try {
    return await readBoundedJsonBody(response.body, BITBUCKET_MAX_RESPONSE_BYTES);
  } catch (error) {
    if (error instanceof ResponseTooLargeError) {
      throw new BitbucketApiError('response_too_large');
    }
    throw new BitbucketApiError(signal.aborted ? 'request_timed_out' : 'invalid_response');
  }
}

async function fetchRepositoryPage(
  endpoint: string,
  accessToken: string,
  fetchImplementation: typeof fetch,
  requestTimeoutMs: number
): Promise<unknown> {
  const signal = AbortSignal.timeout(requestTimeoutMs);
  let response: Response;
  try {
    response = await fetchImplementation(endpoint, {
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      redirect: 'manual',
      signal,
    });
  } catch {
    throw new BitbucketApiError(signal.aborted ? 'request_timed_out' : 'transport_failed');
  }

  if (
    (response.status >= 300 && response.status < 400) ||
    response.redirected ||
    (response.url !== '' && response.url !== endpoint)
  ) {
    throw new BitbucketApiError('redirect_rejected');
  }
  if (response.status === 401) throw new BitbucketApiError('authentication_rejected');
  if (response.status === 403) throw new BitbucketApiError('insufficient_permissions');
  if (response.status === 404) throw new BitbucketApiError('not_found');
  if (response.status === 429) throw new BitbucketApiError('rate_limited');
  if (response.status >= 500 && response.status <= 599) {
    throw new BitbucketApiError('provider_unavailable');
  }
  if (response.status !== 200) throw new BitbucketApiError('request_failed');

  const contentType = response.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase();
  if (contentType !== 'application/json') throw new BitbucketApiError('invalid_response');

  const contentLength = response.headers.get('Content-Length');
  if (contentLength) {
    if (!/^[0-9]+$/.test(contentLength)) throw new BitbucketApiError('invalid_response');
    if (Number(contentLength) > BITBUCKET_MAX_RESPONSE_BYTES) {
      throw new BitbucketApiError('response_too_large');
    }
  }

  return readBoundedJson(response, signal);
}

export async function listBitbucketWorkspaceRepositories(
  options: BitbucketRepositoryApiOptions
): Promise<BitbucketRepository[]> {
  const workspaceUuid = normalizeBitbucketUuid(options.workspace.uuid);
  const requestTimeoutMs = options.requestTimeoutMs ?? BITBUCKET_REQUEST_TIMEOUT_MS;
  if (
    !workspaceUuid ||
    !isValidBitbucketPathSegment(options.workspace.slug) ||
    options.accessToken === '' ||
    hasNonVisibleAscii(options.accessToken) ||
    !Number.isInteger(requestTimeoutMs) ||
    requestTimeoutMs <= 0 ||
    requestTimeoutMs > BITBUCKET_MAX_REQUEST_TIMEOUT_MS
  ) {
    throw new BitbucketApiError('invalid_request');
  }

  const workspace = { slug: options.workspace.slug, uuid: workspaceUuid };
  const fetchImplementation = options.fetch ?? globalThis.fetch;
  return collectBitbucketWorkspaceRepositories({
    workspace,
    fetchPage: endpoint =>
      fetchRepositoryPage(endpoint, options.accessToken, fetchImplementation, requestTimeoutMs),
    createError: (code: BitbucketRepositoryTraversalErrorCode) => new BitbucketApiError(code),
  });
}
