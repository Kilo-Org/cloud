import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import {
  GITLAB_PROJECT_ACCESS_TOKEN_PERMISSION_MESSAGE,
  REVIEW_SUMMARY_MARKER,
  buildGitLabProjectAccessTokenDisabledMessage,
  buildGitLabProjectAccessTokenGroupPlanMessage,
  buildGitLabProjectAccessTokenMaintainerRoleMessage,
  isGitLabProjectAccessTokenPermissionRefusal,
} from '@kilocode/app-shared/code-review';
import { MAX_INLINE_COMMENT_BODY_CHARS } from '@/lib/code-reviews/core/constants';
import { PLATFORM } from '@/lib/integrations/core/constants';
import { isValidGitLabProjectPath, isValidGitLabUsername } from '@/lib/integrations/core/schemas';
import type { PlatformRepository } from '@/lib/integrations/core/types';
import { getPlatformOAuthCallbackUrl } from '@/lib/integrations/oauth/urls';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import crypto from 'crypto';
import * as http from 'http';
import * as https from 'https';
import {
  buildGitLabUrl,
  DEFAULT_GITLAB_INSTANCE_URL,
  type GitLabResolvedUrl,
  GitLabInstanceUrlError,
  isDefaultGitLabInstanceUrl,
  normalizeGitLabInstanceUrl,
  resolveGitLabUrlSafely,
} from './instance-url';

const GITLAB_CLIENT_ID = process.env.GITLAB_CLIENT_ID;
const GITLAB_REDIRECT_URI = getPlatformOAuthCallbackUrl(PLATFORM.GITLAB);

const DEFAULT_GITLAB_URL = DEFAULT_GITLAB_INSTANCE_URL;
const MAX_GITLAB_REDIRECTS = 5;
export const MAX_GITLAB_RESPONSE_BYTES = 10 * 1024 * 1024;
export const GITLAB_REQUEST_TIMEOUT_MS = 30_000;
export const GITLAB_RESPONSE_TOO_LARGE_MESSAGE = 'GitLab response exceeded size limit';
const GITLAB_RESPONSE_READ_FAILED_MESSAGE = 'GitLab response read failed';

/**
 * A response body exceeded the byte ceiling enforced before buffering. It is a
 * distinct class so callers can classify overflow without matching message text.
 */
export class GitLabResponseTooLargeError extends Error {
  constructor() {
    super(GITLAB_RESPONSE_TOO_LARGE_MESSAGE);
    this.name = 'GitLabResponseTooLargeError';
  }
}

async function readGitLabJson(response: Response, operation: string): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw new Error(`GitLab ${operation} returned an invalid response`);
  }
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readGitLabObject<T>(response: Response, operation: string): Promise<T> {
  const body = await readGitLabJson(response, operation);
  if (!isJsonObject(body)) throw new Error(`GitLab ${operation} returned an invalid response`);
  return body as T;
}

async function readGitLabList<T>(response: Response, operation: string): Promise<T[]> {
  const body = await readGitLabJson(response, operation);
  if (!Array.isArray(body) || !body.every(isJsonObject)) {
    throw new Error(`GitLab ${operation} returned an invalid response`);
  }
  return body as T[];
}

const MAX_GITLAB_PAGINATION_PAGES = 100;
const MAX_GITLAB_PAGINATION_ITEMS = 10_000;

/**
 * Cumulative response bytes one paginated read keeps across its pages. A real page of 100
 * projects is about 90 KiB and a page of 100 branches about 100 KiB on gitlab.com, so
 * MAX_GITLAB_PAGINATION_PAGES full pages come to roughly 10 MiB; 16 MiB leaves headroom for
 * payloads larger than that.
 */
export const MAX_GITLAB_LISTING_BYTES = 16 * 1024 * 1024;

/**
 * Total duration of one paginated read, shared by every page request. A real page answers in
 * well under a second, so the page cap is reached in seconds and this limit applies only to a
 * read far slower than a listing.
 */
export const GITLAB_LISTING_TIMEOUT_MS = 60_000;

/**
 * A listing that reached its total-duration deadline. It is a distinct class so
 * a caller can answer a retry without matching on the message.
 */
export class GitLabListingTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GitLabListingTimeoutError';
  }
}

/**
 * One paginated read's budget: the response bytes it keeps across pages and the single
 * total-duration signal every page request of that read shares. A read that exceeds either
 * limit fails with an error naming the read.
 */
class GitLabListingBudget {
  readonly signal: AbortSignal;
  private readonly controller = new AbortController();
  private readonly context: string;
  private timer: NodeJS.Timeout;
  private retainedBytes = 0;

  constructor(context: string) {
    this.context = context;
    this.signal = this.controller.signal;
    this.timer = this.startTimer();
  }

  private startTimer(): NodeJS.Timeout {
    const timer = setTimeout(() => {
      this.controller.abort(
        new GitLabListingTimeoutError(
          `GitLab pagination limit exceeded: ${this.context} did not finish within ${GITLAB_LISTING_TIMEOUT_MS / 1000} s`
        )
      );
    }, GITLAB_LISTING_TIMEOUT_MS);
    timer.unref?.();
    return timer;
  }

  /**
   * Restarts the total-duration clock. A read that overlaps its first page with an identity
   * lookup restarts the clock once the lookup settles, so the pages keep a full deadline.
   */
  restartDeadline(): void {
    clearTimeout(this.timer);
    this.timer = this.startTimer();
  }

  retain(bytes: number): void {
    this.retainedBytes += bytes;
    if (this.retainedBytes > MAX_GITLAB_LISTING_BYTES) {
      throw new Error(
        `GitLab pagination limit exceeded: ${this.context} returned more than ${MAX_GITLAB_LISTING_BYTES / (1024 * 1024)} MiB`
      );
    }
  }

  abort(reason: unknown = new Error(`GitLab pagination cancelled: ${this.context}`)): void {
    this.controller.abort(reason);
  }

  dispose(): void {
    clearTimeout(this.timer);
  }
}

/**
 * Upper bound on the merge-request note text one read keeps, matching the GitHub
 * adapter's stored review-comment budget. Pagination stops once a read reaches it,
 * so the result is a partial review state rather than a full provider history.
 */
export const MAX_MR_NOTE_BODY_BYTES = 512 * 1024;

/**
 * Enforces the server-side pagination bounds for every paginating helper in this
 * adapter: pagination continues only within MAX_GITLAB_PAGINATION_PAGES pages and
 * MAX_GITLAB_PAGINATION_ITEMS items, and exceeding either bound fails with an error.
 */
function checkGitLabPaginationBounds(page: number, itemCount: number, context: string): void {
  if (page > MAX_GITLAB_PAGINATION_PAGES) {
    throw new Error(
      `GitLab pagination limit exceeded: ${context} returned more than ${MAX_GITLAB_PAGINATION_PAGES} pages`
    );
  }
  if (itemCount > MAX_GITLAB_PAGINATION_ITEMS) {
    throw new Error(
      `GitLab pagination limit exceeded: ${context} returned more than ${MAX_GITLAB_PAGINATION_ITEMS} items`
    );
  }
}

export const GITLAB_USER_CACHE_MAX_ENTRIES = 200;
export const GITLAB_USER_CACHE_TTL_MS = 60_000;
export const GITLAB_USER_INFLIGHT_MAX_ENTRIES = 100;
const GITLAB_MR_INFLIGHT_MAX_ENTRIES = 100;

type GitLabUserCacheEntry = { user: GitLabUser; expiresAt: number };

const gitLabUserCache = new Map<string, GitLabUserCacheEntry>();
const gitLabUserInFlight = new Map<string, Promise<GitLabUser>>();
let gitLabUserCacheGeneration = 0;
const gitLabMergeRequestInFlight = new Map<string, Promise<GitLabMergeRequestDetail>>();

function gitLabTokenFingerprint(accessToken: string): string {
  return crypto.createHash('sha256').update(accessToken).digest('hex');
}

function gitLabUserCacheKey(accessToken: string, instanceUrl?: string): string {
  return `${normalizeGitLabInstanceUrl(instanceUrl)}|${gitLabTokenFingerprint(accessToken)}`;
}

export function invalidateGitLabUserCache(): void {
  gitLabUserCache.clear();
  gitLabUserInFlight.clear();
  gitLabUserCacheGeneration++;
}

function evictGitLabUserCacheEntry(accessToken: string, instanceUrl: string): void {
  const key = gitLabUserCacheKey(accessToken, instanceUrl);
  gitLabUserCache.delete(key);
  gitLabUserInFlight.delete(key);
  gitLabUserCacheGeneration++;
}

function gitLabInstanceUrlFromApiUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    const marker = '/api/v4/';
    const markerIndex = parsed.pathname.indexOf(marker);
    const basePath = markerIndex >= 0 ? parsed.pathname.slice(0, markerIndex) : '';
    return normalizeGitLabInstanceUrl(`${parsed.protocol}//${parsed.host}${basePath}`);
  } catch {
    return null;
  }
}

function evictGitLabUserCacheForResponse(url: string, init?: RequestInit): void {
  const authorization = new Headers(init?.headers).get('authorization');
  if (!authorization) return;
  const match = /^Bearer\s+(.+)$/i.exec(authorization);
  if (!match) return;
  const instanceUrl = gitLabInstanceUrlFromApiUrl(url);
  if (!instanceUrl) return;
  evictGitLabUserCacheEntry(match[1], instanceUrl);
}

async function fetchGitLab(
  url: string,
  init?: RequestInit,
  budget?: GitLabListingBudget,
  redirectCount = 0,
  sameOriginRedirectsOnly = false
): Promise<Response> {
  const response = await fetchGitLabValidated(url, init, { budget });
  if (!isGitLabRedirect(response.status)) {
    if (response.status === 401 || response.status === 403) {
      evictGitLabUserCacheForResponse(url, init);
    }
    return response;
  }

  const location = response.headers.get('location');
  if (!location) {
    return response;
  }

  if (redirectCount >= MAX_GITLAB_REDIRECTS) {
    throw new Error('GitLab request exceeded redirect limit');
  }

  const redirectUrl = new URL(location, url).toString();
  if (sameOriginRedirectsOnly && new URL(redirectUrl).origin !== new URL(url).origin) {
    throw new GitLabInstanceUrlError(
      'The GitLab instance redirects to another host. Enter the final instance URL instead.'
    );
  }
  return fetchGitLab(
    redirectUrl,
    buildRedirectRequestInit(init, response.status, url, redirectUrl),
    budget,
    redirectCount + 1,
    sameOriginRedirectsOnly
  );
}

/**
 * Reads an instance URL that a caller without a stored connection supplied. The
 * read stays on the named origin, so it cannot be steered to other hosts, and
 * `signal` bounds every hop together.
 */
function fetchUntrustedGitLabInstance(
  url: string,
  init: RequestInit & { signal: AbortSignal }
): Promise<Response> {
  return fetchGitLab(url, init, undefined, 0, true);
}

/**
 * Awaits a step that cannot observe the listing signal itself, such as a DNS lookup, so the
 * read still ends at its deadline.
 */
async function withDeadline<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void work.catch(() => undefined);
    throw signal.reason;
  }

  const { promise, reject } = Promise.withResolvers<never>();
  const onAbort = (): void => {
    void work.catch(() => undefined);
    reject(signal.reason);
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([work, promise]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/**
 * Resolve the URL once (refusing unsafe hosts), then send the request bound
 * to the resolved address. Both transports enforce the supplied response-byte
 * ceiling before buffering the body.
 */
export async function fetchGitLabValidated(
  url: string,
  init?: RequestInit,
  {
    maxResponseBytes = MAX_GITLAB_RESPONSE_BYTES,
    budget,
    preserveReadError = false,
  }: {
    maxResponseBytes?: number;
    budget?: GitLabListingBudget;
    preserveReadError?: boolean;
  } = {}
): Promise<Response> {
  const signal = budget
    ? init?.signal
      ? AbortSignal.any([init.signal, budget.signal])
      : budget.signal
    : init?.signal;
  const requestInit = signal && signal !== init?.signal ? { ...init, signal } : init;
  if (signal?.aborted) {
    throw signal.reason;
  }
  const resolvedUrl = signal
    ? await withDeadline(resolveGitLabUrlSafely(url), signal)
    : await resolveGitLabUrlSafely(url);
  if (!resolvedUrl.address) {
    const requestTimeout = AbortSignal.timeout(GITLAB_REQUEST_TIMEOUT_MS);
    // A caller signal (a listing's total deadline) bounds the whole read; the per-request
    // inactivity bound still applies to the single request.
    const requestSignal = requestInit?.signal
      ? AbortSignal.any([requestInit.signal, requestTimeout])
      : requestTimeout;
    const response = await fetch(url, {
      ...requestInit,
      signal: requestSignal,
      redirect: 'manual',
    });
    return readBoundedGitLabResponse(response, {
      maxResponseBytes,
      budget,
      signal: requestSignal,
      preserveReadError,
    });
  }

  return fetchGitLabBoundToAddress(
    { ...resolvedUrl, address: resolvedUrl.address },
    requestInit,
    maxResponseBytes,
    budget
  );
}

/**
 * Reads a response body up to `maxResponseBytes`, rejecting oversized bodies before
 * buffering them and cancelling the stream on either declared or streamed overflow.
 * Shared by the adapter's fetch fallback and the provider-review plain transport.
 */
export async function readBoundedGitLabResponse(
  response: Response,
  {
    maxResponseBytes = MAX_GITLAB_RESPONSE_BYTES,
    budget,
    signal,
    preserveReadError = false,
  }: {
    maxResponseBytes?: number;
    budget?: GitLabListingBudget;
    signal?: AbortSignal;
    preserveReadError?: boolean;
  } = {}
): Promise<Response> {
  if (!response.body || typeof response.body.getReader !== 'function') {
    return response;
  }

  const contentLength = response.headers.get('content-length');
  const declaredLength = contentLength === null ? Number.NaN : Number(contentLength);
  if (Number.isFinite(declaredLength) && declaredLength > maxResponseBytes) {
    await response.body.cancel().catch(() => undefined);
    throw new GitLabResponseTooLargeError();
  }

  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let responseBytes = 0;
  try {
    for (;;) {
      let result: ReadableStreamReadResult<Uint8Array>;
      try {
        result = await reader.read();
      } catch (error) {
        signal?.throwIfAborted();
        if (preserveReadError) {
          throw error;
        }
        throw new Error(GITLAB_RESPONSE_READ_FAILED_MESSAGE);
      }
      const { done, value } = result;
      if (done) {
        break;
      }
      const buffer = Buffer.isBuffer(value) ? value : Buffer.from(value);
      responseBytes += buffer.byteLength;
      if (responseBytes > maxResponseBytes) {
        const error = new GitLabResponseTooLargeError();
        await reader.cancel(error).catch(() => undefined);
        throw error;
      }
      chunks.push(buffer);
    }
  } finally {
    reader.releaseLock();
  }

  const body = responseStatusForbidsBody(response.status) ? null : Buffer.concat(chunks);
  budget?.retain(responseBytes);
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/**
 * Accumulates streamed chunks up to a byte ceiling for the address-bound transport.
 * `append` reports false once the ceiling is crossed without retaining that chunk.
 */
class GitLabBoundedBody {
  private readonly chunks: Buffer[] = [];
  private responseBytes = 0;

  constructor(private readonly maxResponseBytes: number) {}

  append(buffer: Buffer): boolean {
    this.responseBytes += buffer.byteLength;
    if (this.responseBytes > this.maxResponseBytes) {
      return false;
    }
    this.chunks.push(buffer);
    return true;
  }

  get byteLength(): number {
    return this.responseBytes;
  }

  toBuffer() {
    return Buffer.concat(this.chunks);
  }
}

function isGitLabRedirect(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

function buildRedirectRequestInit(
  init: RequestInit | undefined,
  status: number,
  fromUrl: string,
  toUrl: string
): RequestInit | undefined {
  if (!init) {
    return undefined;
  }

  const headers = new Headers(init.headers);
  const from = new URL(fromUrl);
  const to = new URL(toUrl);
  if (from.protocol === 'https:' && to.protocol === 'http:') {
    throw new Error('GitLab request refused HTTPS-to-HTTP redirect');
  }

  if (from.origin !== to.origin) {
    if ((status === 307 || status === 308) && init.body != null) {
      throw new Error('GitLab request refused cross-origin redirect with request body');
    }

    headers.delete('authorization');
    headers.delete('cookie');
  }

  const method = init.method?.toUpperCase() ?? 'GET';
  if (
    ((status === 301 || status === 302) && method === 'POST') ||
    (status === 303 && method !== 'GET' && method !== 'HEAD')
  ) {
    headers.delete('content-length');
    headers.delete('content-type');
    return { ...init, body: undefined, headers, method: 'GET' };
  }

  return { ...init, headers };
}

export function fetchGitLabBoundToAddress(
  { url, address, family }: GitLabResolvedUrl & { address: string },
  init?: RequestInit,
  maxResponseBytes = MAX_GITLAB_RESPONSE_BYTES,
  budget?: GitLabListingBudget
): Promise<Response> {
  const request = url.protocol === 'https:' ? https.request : http.request;
  const headers = headersInitToRecord(init?.headers);
  const body = bodyInitToBuffer(init?.body);

  if (body && !hasHeader(headers, 'content-length')) {
    headers['content-length'] = String(Buffer.byteLength(body));
  }

  const { promise, resolve, reject } = Promise.withResolvers<Response>();
  // Every request carries an absolute per-request deadline. A caller signal merges with it,
  // so whichever settles first ends the request.
  const requestTimeout = AbortSignal.timeout(GITLAB_REQUEST_TIMEOUT_MS);
  const signal = init?.signal ? AbortSignal.any([init.signal, requestTimeout]) : requestTimeout;
  const onAbort = (): void => {
    req.destroy(signal.reason);
    fail(signal.reason);
  };
  /** Settles the request and drops its deadline listener, so one read keeps one listener. */
  const settle = (value: Response): void => {
    signal.removeEventListener('abort', onAbort);
    resolve(value);
  };
  const fail = (error: unknown): void => {
    signal.removeEventListener('abort', onAbort);
    reject(error);
  };

  const req = request(
    {
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port,
      path: `${url.pathname}${url.search}`,
      method: init?.method ?? 'GET',
      headers,
      family,
      lookup: (_hostname, _options, callback) => callback(null, address, family ?? 0),
      ...(url.protocol === 'https:' ? { servername: url.hostname } : {}),
    },
    response => {
      const accumulated = new GitLabBoundedBody(maxResponseBytes);
      response.on('data', chunk => {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (!accumulated.append(buffer)) {
          const error = new GitLabResponseTooLargeError();
          response.destroy(error);
          req.destroy(error);
          fail(error);
          return;
        }
      });
      response.on('error', () => fail(new Error(GITLAB_RESPONSE_READ_FAILED_MESSAGE)));
      response.on('end', () => {
        try {
          const status = response.statusCode ?? 500;
          const body = responseStatusForbidsBody(status) ? null : accumulated.toBuffer();
          budget?.retain(accumulated.byteLength);
          settle(
            new Response(body, {
              status,
              headers: responseHeadersToHeaders(response.headers),
            })
          );
        } catch (error) {
          fail(error);
        }
      });
    }
  );

  req.on('error', fail);
  req.setTimeout(GITLAB_REQUEST_TIMEOUT_MS, () => {
    const timeout = new Error('GitLab request timed out');
    timeout.name = 'TimeoutError';
    req.destroy(timeout);
  });

  if (signal.aborted) {
    req.destroy(signal.reason);
    fail(signal.reason);
    return promise;
  }

  signal.addEventListener('abort', onAbort, { once: true });

  if (body) {
    req.write(body);
  }
  req.end();

  return promise;
}

function headersInitToRecord(headers: HeadersInit | undefined): Record<string, string> {
  const record: Record<string, string> = {};
  new Headers(headers).forEach((value, key) => {
    record[key] = value;
  });
  return record;
}

function hasHeader(headers: Record<string, string>, header: string): boolean {
  const lowerHeader = header.toLowerCase();
  return Object.keys(headers).some(key => key.toLowerCase() === lowerHeader);
}

function bodyInitToBuffer(body: BodyInit | null | undefined): Buffer | undefined {
  if (body == null) {
    return undefined;
  }

  if (typeof body === 'string') {
    return Buffer.from(body);
  }

  if (body instanceof URLSearchParams) {
    return Buffer.from(body.toString());
  }

  if (body instanceof ArrayBuffer) {
    return Buffer.from(body);
  }

  if (ArrayBuffer.isView(body)) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  }

  throw new Error('Unsupported GitLab request body type');
}

function responseStatusForbidsBody(status: number): boolean {
  return status === 204 || status === 205 || status === 304;
}

function responseHeadersToHeaders(headers: http.IncomingHttpHeaders): Headers {
  const responseHeaders = new Headers();
  for (const [key, value] of Object.entries(headers)) {
    if (Array.isArray(value)) {
      for (const item of value) {
        responseHeaders.append(key, item);
      }
    } else if (value !== undefined) {
      responseHeaders.set(key, value);
    }
  }
  return responseHeaders;
}

export const GITLAB_OAUTH_SCOPES = [
  'api', // Full API access (needed for MR comments, reactions)
  'read_user', // Read user info
  'read_repository', // Read repository contents
  'write_repository', // Push branches
] as const;

export type GitLabUser = {
  id: number;
  username: string;
  name: string;
  email: string;
  avatar_url: string;
  web_url: string;
};

export type GitLabProject = {
  id: number;
  name: string;
  path_with_namespace: string;
  visibility: 'private' | 'internal' | 'public';
  default_branch: string;
  web_url: string;
  archived: boolean;
  marked_for_deletion_on?: string | null;
  marked_for_deletion_at?: string | null;
};

function isActiveGitLabProject(project: GitLabProject): boolean {
  return !project.archived && !project.marked_for_deletion_on && !project.marked_for_deletion_at;
}

export type GitLabBranch = {
  name: string;
  default: boolean;
  protected: boolean;
};

export type GitLabOAuthTokens = {
  access_token: string;
  refresh_token: string;
  token_type: string;
  expires_in: number;
  created_at: number;
  scope: string;
};

export type GitLabOAuthCredentials = {
  clientId: string;
  clientSecret: string;
};

export function buildGitLabOAuthUrl(
  state: string,
  instanceUrl: string = DEFAULT_GITLAB_URL,
  customCredentials?: GitLabOAuthCredentials
): string {
  const normalizedInstanceUrl = normalizeGitLabInstanceUrl(instanceUrl);
  if (!isDefaultGitLabInstanceUrl(normalizedInstanceUrl) && !customCredentials) {
    throw new Error('Custom GitLab OAuth credentials are required for self-hosted instances');
  }

  const clientId = customCredentials?.clientId || GITLAB_CLIENT_ID;

  if (!clientId || !GITLAB_REDIRECT_URI) {
    throw new Error('GitLab OAuth credentials not configured');
  }

  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: GITLAB_REDIRECT_URI,
    response_type: 'code',
    state,
    scope: GITLAB_OAUTH_SCOPES.join(' '),
  });

  return buildGitLabUrl(normalizedInstanceUrl, '/oauth/authorize', Object.fromEntries(params));
}

export async function exchangeGitLabOAuthCode(
  code: string,
  instanceUrl: string = DEFAULT_GITLAB_URL,
  customCredentials?: GitLabOAuthCredentials
): Promise<GitLabOAuthTokens> {
  const normalizedInstanceUrl = normalizeGitLabInstanceUrl(instanceUrl);
  if (!isDefaultGitLabInstanceUrl(normalizedInstanceUrl) && !customCredentials) {
    throw new Error('Custom GitLab OAuth credentials are required for self-hosted instances');
  }

  const clientId = customCredentials?.clientId || GITLAB_CLIENT_ID;
  const clientSecret =
    customCredentials?.clientSecret || (await readServerSecret('GITLAB_CLIENT_SECRET'));

  if (!clientId || !clientSecret || !GITLAB_REDIRECT_URI) {
    throw new Error('GitLab OAuth credentials not configured');
  }

  const response = await fetchGitLab(buildGitLabUrl(normalizedInstanceUrl, '/oauth/token'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      client_id: clientId,
      client_secret: clientSecret,
      code,
      grant_type: 'authorization_code',
      redirect_uri: GITLAB_REDIRECT_URI,
    }),
  });

  if (!response.ok) {
    logExceptInTest('GitLab OAuth token exchange failed:', {
      status: response.status,
    });
    throw new Error(`GitLab OAuth token exchange failed: ${response.status}`);
  }

  const tokens = await readGitLabObject<GitLabOAuthTokens>(response, 'OAuth token exchange');

  logExceptInTest('GitLab OAuth tokens received', {
    hasAccessToken: !!tokens.access_token,
    hasRefreshToken: !!tokens.refresh_token,
    expiresIn: tokens.expires_in,
    scope: tokens.scope,
  });

  return tokens;
}

/**
 * A GitLab API refusal during the bounded review-note observation. `operation`
 * names the endpoint class and `status` is the HTTP status. The response body
 * and the credential never take part, so a log built from this error cannot
 * carry either.
 */
export class GitLabNotesObservationError extends Error {
  constructor(
    readonly operation: 'user' | 'notes',
    readonly status: number
  ) {
    super(`GitLab ${operation === 'user' ? 'user fetch' : 'MR notes fetch'} failed: ${status}`);
    this.name = 'GitLabNotesObservationError';
  }
}

export async function fetchGitLabUser(
  accessToken: string,
  instanceUrl: string = DEFAULT_GITLAB_URL
): Promise<GitLabUser> {
  const key = gitLabUserCacheKey(accessToken, instanceUrl);
  const cached = gitLabUserCache.get(key);
  if (cached) {
    if (cached.expiresAt > Date.now()) {
      gitLabUserCache.delete(key);
      gitLabUserCache.set(key, cached);
      return cached.user;
    }
    gitLabUserCache.delete(key);
  }

  const inFlight = gitLabUserInFlight.get(key);
  if (inFlight) return inFlight;

  const generation = gitLabUserCacheGeneration;
  const request = (async (): Promise<GitLabUser> => {
    const response = await fetchGitLab(buildGitLabUrl(instanceUrl, '/api/v4/user'), {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
      // Bounds the lookup, including a self-hosted host lookup, so one stalled request
      // cannot keep its in-flight entry and credential alive indefinitely.
      signal: AbortSignal.timeout(GITLAB_REQUEST_TIMEOUT_MS),
    });

    if (!response.ok) {
      logExceptInTest('GitLab user fetch failed:', { status: response.status });
      throw new GitLabNotesObservationError('user', response.status);
    }

    const user = await readGitLabObject<GitLabUser>(response, 'user fetch');
    if (!isValidGitLabUsername(user.username)) {
      throw new Error('GitLab user fetch returned an invalid username');
    }
    if (generation === gitLabUserCacheGeneration) {
      gitLabUserCache.delete(key);
      gitLabUserCache.set(key, { user, expiresAt: Date.now() + GITLAB_USER_CACHE_TTL_MS });
      while (gitLabUserCache.size > GITLAB_USER_CACHE_MAX_ENTRIES) {
        const oldestKey = gitLabUserCache.keys().next().value;
        if (oldestKey === undefined) break;
        gitLabUserCache.delete(oldestKey);
      }
    }
    return user;
  })();

  gitLabUserInFlight.set(key, request);
  while (gitLabUserInFlight.size > GITLAB_USER_INFLIGHT_MAX_ENTRIES) {
    const oldestKey = gitLabUserInFlight.keys().next().value;
    if (oldestKey === undefined || oldestKey === key) break;
    gitLabUserInFlight.delete(oldestKey);
  }
  try {
    return await request;
  } finally {
    if (gitLabUserInFlight.get(key) === request) {
      gitLabUserInFlight.delete(key);
    }
  }
}

/**
 * An HTTP refusal from the GitLab projects API. The status is the only provider
 * detail a caller can act on; the response body is never included, so a message
 * built from this error cannot leak a token or a project path.
 */
export class GitLabProjectsFetchError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
    this.name = 'GitLabProjectsFetchError';
  }
}

/**
 * The GitLab projects API answered without a project list. The response body is
 * never included, so a message built from this error cannot leak project data.
 */
export class GitLabProjectsResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GitLabProjectsResponseError';
  }
}

function parseNextGitLabPage(value: string | null, currentPage: number): number | null {
  const nextPage = Number.parseInt(value || '', 10);
  return Number.isInteger(nextPage) && nextPage > currentPage ? nextPage : null;
}

function parseTotalGitLabPages(value: string | null): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const totalPages = Number.parseInt(trimmed, 10);
  return totalPages > 0 ? totalPages : null;
}

export async function fetchGitLabProjects(
  accessToken: string,
  instanceUrl: string = DEFAULT_GITLAB_URL
): Promise<PlatformRepository[]> {
  const budget = new GitLabListingBudget('project listing');
  try {
    const projects: PlatformRepository[] = [];
    const perPage = 100;
    const pageConcurrency = 5;
    const authHeaders = {
      Authorization: `Bearer ${accessToken}`,
    };

    const fetchPage = async (page: number) => {
      const response = await fetchGitLab(
        buildGitLabUrl(instanceUrl, '/api/v4/projects', {
          membership: true,
          per_page: perPage,
          page,
          archived: false,
        }),
        { headers: authHeaders },
        budget
      );

      if (!response.ok) {
        logExceptInTest('GitLab projects fetch failed:', {
          status: response.status,
        });
        throw new GitLabProjectsFetchError(
          response.status,
          `GitLab projects fetch failed: ${response.status}`
        );
      }

      let data: GitLabProject[];
      try {
        data = await readGitLabList<GitLabProject>(response, 'projects fetch');
      } catch {
        throw new GitLabProjectsResponseError('GitLab projects fetch returned an invalid response');
      }

      return {
        nextPage: parseNextGitLabPage(response.headers.get('x-next-page'), page),
        totalPages: parseTotalGitLabPages(response.headers.get('x-total-pages')),
        projects: data
          .filter(
            project =>
              isActiveGitLabProject(project) &&
              Number.isSafeInteger(project.id) &&
              typeof project.name === 'string' &&
              isValidGitLabProjectPath(project.path_with_namespace)
          )
          .map(project => ({
            id: project.id,
            name: project.name,
            full_name: project.path_with_namespace,
            private: project.visibility === 'private',
          })),
      };
    };

    const firstPage = await fetchPage(1);
    const firstNextPage = firstPage.nextPage;
    projects.push(...firstPage.projects);

    if (firstNextPage === null) {
      checkGitLabPaginationBounds(1, projects.length, 'project listing');
    } else if (firstPage.totalPages !== null && firstPage.totalPages >= firstNextPage) {
      const totalPages = firstPage.totalPages;
      checkGitLabPaginationBounds(totalPages, projects.length, 'project listing');

      const pageCount = totalPages - firstNextPage + 1;
      const pageProjects: PlatformRepository[][] = new Array(pageCount);
      let nextToFetch = firstNextPage;
      let failed = false;
      let failure: unknown;

      const workers = Array.from({ length: Math.min(pageConcurrency, pageCount) }, async () => {
        while (!failed) {
          const page = nextToFetch;
          if (page > totalPages) return;
          nextToFetch += 1;
          try {
            const result = await fetchPage(page);
            pageProjects[page - firstNextPage] = result.projects;
          } catch (error) {
            if (!failed) {
              failed = true;
              failure = error;
              budget.abort(error);
            }
            return;
          }
        }
      });
      await Promise.all(workers);
      if (failed) throw failure;

      for (const page of pageProjects) {
        projects.push(...page);
      }
      checkGitLabPaginationBounds(totalPages, projects.length, 'project listing');
    } else {
      checkGitLabPaginationBounds(firstNextPage, projects.length, 'project listing');
      let page = firstNextPage;
      for (;;) {
        const result = await fetchPage(page);
        projects.push(...result.projects);
        checkGitLabPaginationBounds(page, projects.length, 'project listing');
        if (result.nextPage === null) break;
        checkGitLabPaginationBounds(result.nextPage, projects.length, 'project listing');
        page = result.nextPage;
      }
    }

    logExceptInTest('GitLab projects fetched', { count: projects.length });

    return projects;
  } finally {
    budget.dispose();
  }
}

/**
 * An HTTP refusal from the GitLab branches API. The status is the only
 * provider detail a caller can act on; the response body is never included,
 * so a message built from this error cannot leak a token or a project path.
 */
export class GitLabBranchesFetchError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
    this.name = 'GitLabBranchesFetchError';
  }
}

export async function fetchGitLabBranches(
  accessToken: string,
  projectId: string | number,
  instanceUrl: string = DEFAULT_GITLAB_URL
): Promise<GitLabBranch[]> {
  const encodedProjectId =
    typeof projectId === 'string' ? encodeURIComponent(projectId) : projectId;
  const budget = new GitLabListingBudget('branch listing');
  try {
    const branches: GitLabBranch[] = [];
    const perPage = 100;
    const pageConcurrency = 5;
    const authHeaders = {
      Authorization: `Bearer ${accessToken}`,
    };

    const fetchPage = async (page: number) => {
      const response = await fetchGitLab(
        buildGitLabUrl(instanceUrl, `/api/v4/projects/${encodedProjectId}/repository/branches`, {
          per_page: perPage,
          page,
        }),
        { headers: authHeaders },
        budget
      );

      if (!response.ok) {
        logExceptInTest('GitLab branches fetch failed:', { status: response.status });
        throw new GitLabBranchesFetchError(
          response.status,
          `GitLab branches fetch failed: ${response.status}`
        );
      }

      return {
        branches: await readGitLabList<GitLabBranch>(response, 'branches fetch'),
        totalPages: parseTotalGitLabPages(response.headers.get('x-total-pages')) ?? 1,
      };
    };

    const firstPage = await fetchPage(1);
    branches.push(...firstPage.branches);
    const totalPages = firstPage.totalPages;
    checkGitLabPaginationBounds(totalPages, branches.length, 'branch listing');

    if (totalPages > 1) {
      const pageCount = totalPages - 1;
      const pageBranches: GitLabBranch[][] = new Array(pageCount);
      let nextToFetch = 2;
      let failed = false;
      let failure: unknown;

      const workers = Array.from({ length: Math.min(pageConcurrency, pageCount) }, async () => {
        while (!failed) {
          const page = nextToFetch;
          if (page > totalPages) return;
          nextToFetch += 1;
          try {
            const result = await fetchPage(page);
            pageBranches[page - 2] = result.branches;
          } catch (error) {
            if (!failed) {
              failed = true;
              failure = error;
              budget.abort(error);
            }
            return;
          }
        }
      });
      await Promise.all(workers);
      if (failed) throw failure;

      for (const page of pageBranches) {
        branches.push(...page);
      }
      checkGitLabPaginationBounds(totalPages, branches.length, 'branch listing');
    }

    logExceptInTest('GitLab branches fetched', { projectId, count: branches.length });

    return branches;
  } finally {
    budget.dispose();
  }
}

/**
 * The exact remote head of one branch. Unlike the listing, this is a single
 * point read: a missing branch is `null`, never a default-branch success.
 */
export async function fetchGitLabBranchHead(
  accessToken: string,
  projectId: string | number,
  branch: string,
  instanceUrl: string = DEFAULT_GITLAB_URL
): Promise<{ sha: string } | null> {
  const encodedProjectId =
    typeof projectId === 'string' ? encodeURIComponent(projectId) : projectId;
  const budget = new GitLabListingBudget('branch head');
  try {
    const response = await fetchGitLab(
      buildGitLabUrl(
        instanceUrl,
        `/api/v4/projects/${encodedProjectId}/repository/branches/${encodeURIComponent(branch)}`
      ),
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      },
      budget
    );

    if (response.status === 404) return null;
    if (!response.ok) {
      logExceptInTest('GitLab branch head fetch failed:', {
        status: response.status,
      });
      throw new GitLabBranchesFetchError(
        response.status,
        `GitLab branch head fetch failed: ${response.status}`
      );
    }

    const data = await readGitLabObject<{ commit?: { id?: string } }>(
      response,
      'branch head fetch'
    );
    return typeof data.commit?.id === 'string' ? { sha: data.commit.id } : null;
  } finally {
    budget.dispose();
  }
}

/**
 * Fetches a repository root text file at a specific ref.
 * Returns null for missing files and throws for non-404 API failures.
 */
export async function fetchGitLabRootTextFileAtRef(
  accessToken: string,
  projectPath: string,
  filePath: string,
  ref: string,
  instanceUrl: string = DEFAULT_GITLAB_URL
): Promise<string | null> {
  const encodedProjectPath = encodeURIComponent(projectPath);
  const encodedFilePath = encodeURIComponent(filePath);
  const response = await fetchGitLab(
    buildGitLabUrl(
      instanceUrl,
      `/api/v4/projects/${encodedProjectPath}/repository/files/${encodedFilePath}/raw`,
      { ref }
    ),
    {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    }
  );

  if (response.status === 404) {
    return null;
  }

  if (!response.ok) {
    logExceptInTest('GitLab repository file fetch failed:', {
      status: response.status,
      projectPath,
      filePath,
      ref,
    });
    throw new Error(`GitLab repository file fetch failed: ${response.status}`);
  }

  try {
    return await response.text();
  } catch {
    throw new Error('GitLab repository file response read failed');
  }
}

export function calculateTokenExpiry(createdAt: number, expiresIn: number): string {
  const expiresAtMs = (createdAt + expiresIn) * 1000;
  return new Date(expiresAtMs).toISOString();
}

/**
 * GitLab uses a simple secret token comparison (not HMAC like GitHub).
 */
export function verifyGitLabWebhookToken(token: string, expectedToken?: string): boolean {
  if (!expectedToken) {
    logExceptInTest('GitLab webhook secret not configured');
    return false;
  }

  // Use timing-safe comparison to prevent timing attacks
  try {
    return crypto.timingSafeEqual(Buffer.from(token), Buffer.from(expectedToken));
  } catch {
    return false;
  }
}

/**
 * GitLab rejected the credential itself (HTTP 401), before any role or
 * permission check. Callers must send the user to reconnect the integration;
 * role guidance cannot fix it.
 */
export class GitLabAuthenticationError extends Error {
  constructor(
    public projectId: string | number,
    readonly statusCode: number,
    message: string
  ) {
    super(message);
    this.name = 'GitLabAuthenticationError';
  }
}

/**
 * The stored hook no longer exists on the GitLab project (HTTP 404). Callers
 * that update a recorded hook directly can fall back to re-discovering it.
 */
export class GitLabWebhookNotFoundError extends Error {
  constructor(
    public projectId: string | number,
    public hookId: number,
    message: string
  ) {
    super(message);
    this.name = 'GitLabWebhookNotFoundError';
  }
}

/**
 * Custom error class for webhook permission issues
 * Thrown when user doesn't have Maintainer+ role on a project
 */
export class GitLabWebhookPermissionError extends Error {
  constructor(
    public projectId: string | number,
    public statusCode: number,
    message: string
  ) {
    super(message);
    this.name = 'GitLabWebhookPermissionError';
  }
}

export type GitLabWebhook = {
  id: number;
  url: string;
  project_id: number;
  push_events: boolean;
  push_events_branch_filter: string;
  issues_events: boolean;
  confidential_issues_events: boolean;
  merge_requests_events: boolean;
  tag_push_events: boolean;
  note_events: boolean;
  confidential_note_events: boolean;
  job_events: boolean;
  pipeline_events: boolean;
  wiki_page_events: boolean;
  deployment_events: boolean;
  releases_events: boolean;
  subgroup_events: boolean;
  member_events: boolean;
  enable_ssl_verification: boolean;
  created_at: string;
};

/**
 * The event configuration Kilo needs on a project hook. Create and update send
 * the same properties so a project is configured identically either way.
 */
function buildProjectWebhookPayload(webhookUrl: string, webhookSecret: string) {
  return {
    name: 'Kilo Code Reviews',
    description: 'Auto-configured webhook for Kilo AI code reviews',
    url: webhookUrl,
    token: webhookSecret,
    merge_requests_events: true,
    push_events: false,
    issues_events: false,
    confidential_issues_events: false,
    tag_push_events: false,
    note_events: false,
    confidential_note_events: false,
    job_events: false,
    pipeline_events: false,
    wiki_page_events: false,
    deployment_events: false,
    releases_events: false,
    enable_ssl_verification: true,
  };
}

/**
 * Lists all webhooks for a GitLab project
 *
 * @param accessToken - OAuth access token
 * @param projectId - GitLab project ID or path (URL-encoded)
 * @param instanceUrl - GitLab instance URL (defaults to gitlab.com)
 * @throws {GitLabAuthenticationError} When GitLab rejects the credential (HTTP 401)
 * @throws {GitLabWebhookPermissionError} When user doesn't have Maintainer+ role on the project (HTTP 403)
 */
export async function listProjectWebhooks(
  accessToken: string,
  projectId: string | number,
  instanceUrl: string = DEFAULT_GITLAB_URL
): Promise<GitLabWebhook[]> {
  const encodedProjectId =
    typeof projectId === 'string' ? encodeURIComponent(projectId) : projectId;

  const budget = new GitLabListingBudget('project webhook listing');
  try {
    const webhooks: GitLabWebhook[] = [];
    let page = 1;
    const perPage = 100;

    while (true) {
      const response = await fetchGitLab(
        buildGitLabUrl(instanceUrl, `/api/v4/projects/${encodedProjectId}/hooks`, {
          per_page: perPage,
          page,
        }),
        {
          headers: {
            Authorization: `Bearer ${accessToken}`,
          },
        },
        budget
      );

      if (!response.ok) {
        logExceptInTest('GitLab list webhooks failed:', {
          status: response.status,
          projectId,
        });

        if (response.status === 401) {
          throw new GitLabAuthenticationError(
            projectId,
            401,
            `GitLab rejected the credential while listing webhooks for project ${projectId} (HTTP 401). Reconnect the GitLab integration and try again.`
          );
        }

        if (response.status === 403) {
          throw new GitLabWebhookPermissionError(
            projectId,
            response.status,
            `Insufficient permissions to manage webhooks for project ${projectId}. Requires Maintainer role or higher.`
          );
        }

        throw new Error(`GitLab list webhooks failed: ${response.status}`);
      }

      webhooks.push(...(await readGitLabList<GitLabWebhook>(response, 'list webhooks')));

      const nextPage = Number.parseInt(response.headers.get('x-next-page') || '', 10);
      if (Number.isInteger(nextPage) && nextPage > page) {
        checkGitLabPaginationBounds(nextPage, webhooks.length, 'project webhook listing');
        page = nextPage;
        continue;
      }

      checkGitLabPaginationBounds(page, webhooks.length, 'project webhook listing');
      break;
    }

    return webhooks;
  } finally {
    budget.dispose();
  }
}

/**
 * Creates a webhook for a GitLab project
 *
 * @param accessToken - OAuth access token (requires Maintainer+ role)
 * @param projectId - GitLab project ID or path (URL-encoded)
 * @param webhookUrl - URL to receive webhook events
 * @param webhookSecret - Secret token for webhook verification
 * @param instanceUrl - GitLab instance URL (defaults to gitlab.com)
 * @throws {GitLabAuthenticationError} When GitLab rejects the credential (HTTP 401)
 * @throws {GitLabWebhookPermissionError} When user doesn't have Maintainer+ role on the project (HTTP 403)
 */
export async function createProjectWebhook(
  accessToken: string,
  projectId: string | number,
  webhookUrl: string,
  webhookSecret: string,
  instanceUrl: string = DEFAULT_GITLAB_URL
): Promise<GitLabWebhook> {
  const encodedProjectId =
    typeof projectId === 'string' ? encodeURIComponent(projectId) : projectId;

  const response = await fetchGitLab(
    buildGitLabUrl(instanceUrl, `/api/v4/projects/${encodedProjectId}/hooks`),
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(buildProjectWebhookPayload(webhookUrl, webhookSecret)),
    }
  );

  if (!response.ok) {
    logExceptInTest('GitLab create webhook failed:', {
      status: response.status,
      projectId,
    });

    if (response.status === 401) {
      throw new GitLabAuthenticationError(
        projectId,
        401,
        `GitLab rejected the credential while creating a webhook for project ${projectId} (HTTP 401). Reconnect the GitLab integration and try again.`
      );
    }

    if (response.status === 403) {
      throw new GitLabWebhookPermissionError(
        projectId,
        response.status,
        `Insufficient permissions to create webhook for project ${projectId}. Requires Maintainer role or higher.`
      );
    }

    throw new Error(`GitLab create webhook failed: ${response.status}`);
  }

  const webhook = await readGitLabObject<GitLabWebhook>(response, 'create webhook');

  logExceptInTest('[createProjectWebhook] Created webhook', {
    projectId,
    webhookId: webhook.id,
    url: webhookUrl,
  });

  return webhook;
}

/**
 * Updates an existing webhook for a GitLab project
 *
 * @param accessToken - OAuth access token (requires Maintainer+ role)
 * @param projectId - GitLab project ID or path (URL-encoded)
 * @param hookId - ID of the webhook to update
 * @param webhookUrl - URL to receive webhook events
 * @param webhookSecret - Secret token for webhook verification
 * @param instanceUrl - GitLab instance URL (defaults to gitlab.com)
 * @throws {GitLabAuthenticationError} When GitLab rejects the credential (HTTP 401)
 * @throws {GitLabWebhookPermissionError} When user doesn't have Maintainer+ role on the project (HTTP 403)
 */
export async function updateProjectWebhook(
  accessToken: string,
  projectId: string | number,
  hookId: number,
  webhookUrl: string,
  webhookSecret: string,
  instanceUrl: string = DEFAULT_GITLAB_URL
): Promise<GitLabWebhook> {
  const encodedProjectId =
    typeof projectId === 'string' ? encodeURIComponent(projectId) : projectId;

  const response = await fetchGitLab(
    buildGitLabUrl(instanceUrl, `/api/v4/projects/${encodedProjectId}/hooks/${hookId}`),
    {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(buildProjectWebhookPayload(webhookUrl, webhookSecret)),
    }
  );

  if (!response.ok) {
    logExceptInTest('GitLab update webhook failed:', {
      status: response.status,
      projectId,
      hookId,
    });

    if (response.status === 401) {
      throw new GitLabAuthenticationError(
        projectId,
        401,
        `GitLab rejected the credential while updating a webhook for project ${projectId} (HTTP 401). Reconnect the GitLab integration and try again.`
      );
    }

    if (response.status === 403) {
      throw new GitLabWebhookPermissionError(
        projectId,
        response.status,
        `Insufficient permissions to update webhook for project ${projectId}. Requires Maintainer role or higher.`
      );
    }

    if (response.status === 404) {
      throw new GitLabWebhookNotFoundError(
        projectId,
        hookId,
        `GitLab update webhook failed: ${response.status}`
      );
    }

    throw new Error(`GitLab update webhook failed: ${response.status}`);
  }

  const webhook = await readGitLabObject<GitLabWebhook>(response, 'update webhook');

  logExceptInTest('[updateProjectWebhook] Updated webhook', {
    projectId,
    webhookId: webhook.id,
    url: webhookUrl,
  });

  return webhook;
}

/**
 * Deletes a webhook from a GitLab project
 *
 * @param accessToken - OAuth access token (requires Maintainer+ role)
 * @param projectId - GitLab project ID or path (URL-encoded)
 * @param hookId - ID of the webhook to delete
 * @param instanceUrl - GitLab instance URL (defaults to gitlab.com)
 */
export async function deleteProjectWebhook(
  accessToken: string,
  projectId: string | number,
  hookId: number,
  instanceUrl: string = DEFAULT_GITLAB_URL
): Promise<void> {
  const encodedProjectId =
    typeof projectId === 'string' ? encodeURIComponent(projectId) : projectId;

  const response = await fetchGitLab(
    buildGitLabUrl(instanceUrl, `/api/v4/projects/${encodedProjectId}/hooks/${hookId}`),
    {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    }
  );

  // 404 means webhook already deleted, which is fine
  if (!response.ok && response.status !== 404) {
    logExceptInTest('GitLab delete webhook failed:', {
      status: response.status,
      projectId,
      hookId,
    });
    throw new Error(`GitLab delete webhook failed: ${response.status}`);
  }

  logExceptInTest('[deleteProjectWebhook] Deleted webhook', {
    projectId,
    hookId,
    wasAlreadyDeleted: response.status === 404,
  });
}

function normalizeUrlForComparison(url: string): string {
  try {
    const decoded = decodeURIComponent(url);
    const parsed = new URL(decoded);
    return parsed.toString();
  } catch {
    return url;
  }
}

export async function findKiloWebhook(
  accessToken: string,
  projectId: string | number,
  kiloWebhookUrl: string,
  instanceUrl: string = DEFAULT_GITLAB_URL,
  previousWebhookUrl?: string
): Promise<GitLabWebhook | null> {
  const webhooks = await listProjectWebhooks(accessToken, projectId, instanceUrl);

  const normalizedTargetUrl = normalizeUrlForComparison(kiloWebhookUrl);

  const previousUrl = previousWebhookUrl && normalizeUrlForComparison(previousWebhookUrl);
  const kiloWebhook =
    webhooks.find(hook => normalizeUrlForComparison(hook.url) === normalizedTargetUrl) ??
    (previousUrl
      ? webhooks.find(hook => normalizeUrlForComparison(hook.url) === previousUrl)
      : undefined);

  if (kiloWebhook) {
    logExceptInTest('[findKiloWebhook] Found existing Kilo webhook', {
      projectId,
      webhookId: kiloWebhook.id,
    });
  } else {
    logExceptInTest('[findKiloWebhook] No existing Kilo webhook found', {
      projectId,
      totalWebhooks: webhooks.length,
    });
  }

  return kiloWebhook || null;
}

const GITLAB_COMMIT_SHA_PATTERN = /^[0-9a-f]{7,64}$/i;

/**
 * Validates and URL-encodes a commit SHA for interpolation into a GitLab API path.
 * Returns null when the value is not a 7-64 character hexadecimal commit SHA.
 */
function encodeGitLabCommitSha(sha: string): string | null {
  if (!GITLAB_COMMIT_SHA_PATTERN.test(sha)) return null;
  return encodeURIComponent(sha);
}

/**
 * Checks whether a commit is a merge commit (has 2+ parent IDs).
 * Used to skip code reviews triggered by "merge base into feature" pushes.
 * Returns false if the API call fails so the review proceeds (fail-open).
 */
export async function isMergeCommit(
  accessToken: string,
  projectId: string | number,
  commitSha: string,
  instanceUrl: string = DEFAULT_GITLAB_URL
): Promise<boolean> {
  try {
    const encodedSha = encodeGitLabCommitSha(commitSha);
    if (!encodedSha) return false;

    const encodedProjectId =
      typeof projectId === 'string' ? encodeURIComponent(projectId) : projectId;

    const response = await fetchGitLab(
      buildGitLabUrl(
        instanceUrl,
        `/api/v4/projects/${encodedProjectId}/repository/commits/${encodedSha}`
      ),
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      }
    );

    if (!response.ok) {
      logExceptInTest('[isMergeCommit] GitLab commit fetch failed, proceeding with review:', {
        status: response.status,
        projectId,
        sha: commitSha.substring(0, 8),
      });
      return false;
    }

    const data = await readGitLabObject<{ parent_ids?: string[] }>(response, 'commit fetch');
    const result = Array.isArray(data.parent_ids) && data.parent_ids.length > 1;

    logExceptInTest('[isMergeCommit] Checked commit parents', {
      projectId,
      sha: commitSha.substring(0, 8),
      parentCount: data.parent_ids?.length ?? 0,
      isMergeCommit: result,
    });

    return result;
  } catch {
    logExceptInTest('[isMergeCommit] Failed to check commit parents, proceeding with review');
    return false;
  }
}

export type GitLabNote = {
  id: number;
  body: string;
  author: {
    id: number;
    username: string;
    name: string;
  };
  created_at: string;
  updated_at: string;
  system: boolean;
  noteable_id: number;
  noteable_type: string;
  noteable_iid: number;
  resolvable: boolean;
  resolved?: boolean;
  resolved_by?: {
    id: number;
    username: string;
    name: string;
  };
  position?: {
    base_sha: string;
    start_sha: string;
    head_sha: string;
    old_path: string;
    new_path: string;
    position_type: string;
    old_line: number | null;
    new_line: number | null;
  };
};

export type GitLabDiscussion = {
  id: string;
  individual_note: boolean;
  notes: GitLabNote[];
};

export type GitLabMergeRequest = {
  id: number;
  iid: number;
  title: string;
  description: string | null;
  state: 'opened' | 'closed' | 'merged' | 'locked';
  draft?: boolean;
  work_in_progress?: boolean;
  source_branch: string;
  target_branch: string;
  sha: string;
  diff_refs: {
    base_sha: string;
    head_sha: string;
    start_sha: string;
  };
  web_url: string;
  author: {
    id: number;
    username: string;
    name: string;
  };
};

export type GitLabMergeRequestDetail = Omit<GitLabMergeRequest, 'diff_refs'> & {
  created_at?: string;
  updated_at?: string;
  project_id?: number;
  source_project_id?: number;
  target_project_id?: number;
  has_conflicts?: boolean;
  merge_status?: string;
  merge_when_pipeline_succeeds?: boolean;
  force_remove_source_branch?: boolean;
  head_pipeline?: {
    id: number;
    sha: string;
    ref: string;
    status: string;
    web_url: string;
    project_id?: number;
  } | null;
  references?: { full?: string };
  // Empty while computing; capped totals have a trailing `+` (for example `1000+`).
  changes_count?: string | null;
  // GitLab can omit or null these when the merge request has no diff.
  diff_refs?: GitLabMergeRequest['diff_refs'] | null;
};

export async function fetchGitLabMergeRequest(params: {
  accessToken: string;
  projectId: string | number;
  mrIid: number;
  instanceUrl?: string;
}): Promise<GitLabMergeRequestDetail> {
  const instanceUrl = params.instanceUrl ?? DEFAULT_GITLAB_URL;
  const key = [
    normalizeGitLabInstanceUrl(instanceUrl),
    String(params.projectId),
    String(params.mrIid),
    gitLabTokenFingerprint(params.accessToken),
  ].join('|');

  const inFlight = gitLabMergeRequestInFlight.get(key);
  if (inFlight) return inFlight;

  const request = (async (): Promise<GitLabMergeRequestDetail> => {
    const encodedProjectId =
      typeof params.projectId === 'string'
        ? encodeURIComponent(params.projectId)
        : params.projectId;

    const response = await fetchGitLab(
      buildGitLabUrl(
        instanceUrl,
        `/api/v4/projects/${encodedProjectId}/merge_requests/${params.mrIid}`
      ),
      {
        headers: {
          Authorization: `Bearer ${params.accessToken}`,
        },
      }
    );

    if (!response.ok) {
      logExceptInTest('GitLab MR fetch failed:', { status: response.status });
      throw new Error(`GitLab MR fetch failed: ${response.status}`);
    }

    return readGitLabObject<GitLabMergeRequestDetail>(response, 'MR fetch');
  })();

  gitLabMergeRequestInFlight.set(key, request);
  while (gitLabMergeRequestInFlight.size > GITLAB_MR_INFLIGHT_MAX_ENTRIES) {
    const oldestKey = gitLabMergeRequestInFlight.keys().next().value;
    if (oldestKey === undefined || oldestKey === key) break;
    gitLabMergeRequestInFlight.delete(oldestKey);
  }

  try {
    return await request;
  } finally {
    if (gitLabMergeRequestInFlight.get(key) === request) {
      gitLabMergeRequestInFlight.delete(key);
    }
  }
}

export type GitLabMergeRequestPipeline = {
  id: number;
  sha: string;
  ref: string;
  status?: string;
};

/**
 * The pipelines GitLab associates with a merge request, newest first. A merge
 * request keeps pipelines for earlier commits, which is how a status for a
 * superseded commit finds the ref its own pipeline ran on.
 */
export async function fetchGitLabMergeRequestPipelines(params: {
  accessToken: string;
  projectId: string | number;
  mrIid: number;
  instanceUrl?: string;
}): Promise<GitLabMergeRequestPipeline[]> {
  const encodedProjectId =
    typeof params.projectId === 'string' ? encodeURIComponent(params.projectId) : params.projectId;
  const instanceUrl = params.instanceUrl ?? DEFAULT_GITLAB_URL;

  const response = await fetchGitLab(
    buildGitLabUrl(
      instanceUrl,
      `/api/v4/projects/${encodedProjectId}/merge_requests/${params.mrIid}/pipelines`,
      { per_page: 100 }
    ),
    {
      headers: {
        Authorization: `Bearer ${params.accessToken}`,
      },
    }
  );

  if (!response.ok) {
    logExceptInTest('GitLab MR pipelines fetch failed:', { status: response.status });
    throw new Error(`GitLab MR pipelines fetch failed: ${response.status}`);
  }

  return readGitLabList<GitLabMergeRequestPipeline>(response, 'MR pipelines fetch');
}

/**
 * Looks for the canonical Kilo review summary marker in MR notes.
 *
 * Only notes authored by the GitLab account that owns the access token are
 * candidates, so the note Kilo reuses is always one it can attribute to its
 * own posting identity. The identity follows the credential in use: when a
 * project token is replaced, the next lookup matches notes from the new
 * identity and the pipeline composes a fresh summary note; later lookups
 * update that note as usual.
 *
 * The read keeps only the candidate notes and stops paging at
 * MAX_MR_NOTE_BODY_BYTES, so a note history cannot make one lookup hold more
 * than that budget. A note found before the stop is still returned.
 */
export async function findKiloReviewNote(
  accessToken: string,
  projectId: string | number,
  mrIid: number,
  instanceUrl: string = DEFAULT_GITLAB_URL
): Promise<{ noteId: number; body: string } | null> {
  const { trustedNotes, notesRead, complete } = await scanKiloReviewNotes(
    accessToken,
    projectId,
    mrIid,
    instanceUrl,
    { stopAtFirstTrustedNote: true }
  );

  logExceptInTest('[findKiloReviewNote] Fetched notes', {
    projectId,
    mrIid,
    totalNotes: notesRead,
    candidateNotes: trustedNotes.length,
    complete,
  });

  const latestNote = trustedNotes[0];
  if (latestNote !== undefined) {
    logExceptInTest('[findKiloReviewNote] Found note with marker', {
      projectId,
      mrIid,
      noteId: latestNote.noteId,
      markedNotesCount: trustedNotes.length,
    });
    return { noteId: latestNote.noteId, body: latestNote.body };
  }

  if (!complete) throw new Error('GitLab MR note listing was incomplete');

  logExceptInTest('[findKiloReviewNote] No existing Kilo review note found', {
    projectId,
    mrIid,
    totalNotes: notesRead,
  });

  return null;
}

type ScannedKiloReviewNote = { noteId: number; body: string; updatedAt: string };

type KiloReviewNotesScan = {
  complete: boolean;
  /** Current-credential-author marker notes, newest first. */
  trustedNotes: ScannedKiloReviewNote[];
  /** A non-system note by another author carried the canonical marker. */
  otherAuthorMarker: boolean;
  /** Every note row read, for the caller's diagnostic. */
  notesRead: number;
};

function nextNotesPage(
  headers: Headers,
  page: number,
  pageFull: boolean
): number | 'end' | 'incomplete' {
  const nextHeader = headers.get('x-next-page')?.trim();
  const links = headers.get('link');
  const nextLink = links?.match(/<([^>]+)>\s*;\s*rel\s*=\s*"?next"?(?=\s*(?:[,;]|$))/i);
  if (nextHeader || nextLink) {
    const linkedPage =
      nextLink && URL.parse(nextLink[1], DEFAULT_GITLAB_URL)?.searchParams.get('page');
    const next = page + 1;
    if ((nextHeader && nextHeader !== String(next)) || (nextLink && linkedPage !== String(next))) {
      return 'incomplete';
    }
    return next;
  }

  const totalHeader = headers.get('x-total-pages');
  if (totalHeader !== null) {
    if (!/^\d+$/.test(totalHeader)) return 'incomplete';
    return page < Number(totalHeader) ? page + 1 : 'end';
  }
  if (nextHeader === '' || links?.match(/<[^>]+>\s*;\s*rel\s*=\s*"?(?:prev|first|last)"?/i)) {
    return 'end';
  }
  return pageFull || links ? 'incomplete' : 'end';
}

/**
 * The one bounded notes scan shared by {@link findKiloReviewNote} and
 * {@link observeKiloReviewNotes}. Only notes by the GitLab account that owns
 * the access token and carrying the canonical marker are retained, so the
 * provider's other note text never enters web memory, and the read stops at
 * MAX_MR_NOTE_BODY_BYTES. It throws on a user or notes lookup failure.
 */
async function scanKiloReviewNotes(
  accessToken: string,
  projectId: string | number,
  mrIid: number,
  instanceUrl: string,
  options: { stopAtFirstTrustedNote?: boolean } = {}
): Promise<KiloReviewNotesScan> {
  const encodedProjectId =
    typeof projectId === 'string' ? encodeURIComponent(projectId) : projectId;
  const perPage = 100;
  const budget = new GitLabListingBudget('MR note listing');
  const notesUrl = (page: number): string =>
    buildGitLabUrl(
      instanceUrl,
      `/api/v4/projects/${encodedProjectId}/merge_requests/${mrIid}/notes`,
      { per_page: perPage, page, order_by: 'updated_at', sort: 'desc' }
    );
  const requestHeaders = { Authorization: `Bearer ${accessToken}` };

  const tokenUserPromise = fetchGitLabUser(accessToken, instanceUrl);
  void tokenUserPromise.catch(() => undefined);

  const trustedNotes: ScannedKiloReviewNote[] = [];
  let otherAuthorMarker = false;
  let retainedNoteBytes = 0;
  let notesRead = 0;
  let complete = true;

  try {
    const firstPagePromise = fetchGitLab(notesUrl(1), { headers: requestHeaders }, budget);
    void firstPagePromise.catch(() => undefined);
    const tokenUser = await withDeadline(tokenUserPromise, budget.signal);
    budget.restartDeadline();
    let page = 1;
    let response = await firstPagePromise;

    while (true) {
      if (!response.ok) {
        logExceptInTest('GitLab MR notes fetch failed:', { status: response.status });
        throw new GitLabNotesObservationError('notes', response.status);
      }

      const data = await readGitLabList<GitLabNote>(response, 'MR notes fetch');
      notesRead += data.length;
      if (notesRead > MAX_GITLAB_PAGINATION_ITEMS) {
        complete = false;
        break;
      }

      let trustedOnPage = false;
      for (const note of data) {
        if (note.system) continue;
        if (!note.body?.includes(REVIEW_SUMMARY_MARKER)) continue;
        if (note.author.id !== tokenUser.id) {
          otherAuthorMarker = true;
          continue;
        }

        // The body is written back to this note when Kilo updates the summary, so it stays
        // whole; only its size counts against the read budget.
        retainedNoteBytes += Buffer.byteLength(note.body);
        trustedNotes.push({ noteId: note.id, body: note.body, updatedAt: note.updated_at });
        trustedOnPage = true;
        if (retainedNoteBytes >= MAX_MR_NOTE_BODY_BYTES) {
          complete = false;
          break;
        }
      }

      if (!complete) break;
      if (options.stopAtFirstTrustedNote && trustedOnPage) break;
      const next = nextNotesPage(response.headers, page, data.length >= perPage);
      const totalPages = Number(response.headers.get('x-total-pages'));
      if (totalPages > MAX_GITLAB_PAGINATION_PAGES) {
        complete = false;
        break;
      }
      if (next === 'end') break;
      if (next === 'incomplete' || next > MAX_GITLAB_PAGINATION_PAGES) {
        complete = false;
        break;
      }
      page = next;
      response = await fetchGitLab(notesUrl(page), { headers: requestHeaders }, budget);
    }
  } catch (error) {
    budget.abort();
    throw error;
  } finally {
    budget.dispose();
  }

  trustedNotes.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
  return { complete, trustedNotes, otherAuthorMarker, notesRead };
}

/**
 * Bounded read of a merge request's notes for the web publication gate.
 *
 * The richer view over {@link scanKiloReviewNotes}: it keeps the same byte
 * budget and page bounds, and additionally reports who authored each marker
 * note and whether the scan finished. An incomplete scan must not be read as
 * absence. It throws on a user or notes lookup failure; the caller treats a
 * throw as an unverifiable publication,
 * never as a confirmed missing one.
 */
export type GitLabKiloReviewNotesObservation = {
  complete: boolean;
  /** Current-credential-author marker notes, newest first. */
  trustedNotes: ScannedKiloReviewNote[];
  /** A non-system note by another author carried the canonical marker. */
  otherAuthorMarker: boolean;
};

export async function observeKiloReviewNotes(
  accessToken: string,
  projectId: string | number,
  mrIid: number,
  instanceUrl: string = DEFAULT_GITLAB_URL
): Promise<GitLabKiloReviewNotesObservation> {
  const { complete, trustedNotes, otherAuthorMarker, notesRead } = await scanKiloReviewNotes(
    accessToken,
    projectId,
    mrIid,
    instanceUrl
  );

  logExceptInTest('[observeKiloReviewNotes] Fetched notes', {
    projectId,
    mrIid,
    totalNotes: notesRead,
    trustedNotes: trustedNotes.length,
    otherAuthorMarker,
    complete,
  });

  return {
    complete,
    trustedNotes,
    otherAuthorMarker,
  };
}

export async function updateKiloReviewNote(
  accessToken: string,
  projectId: string | number,
  mrIid: number,
  noteId: number,
  body: string,
  instanceUrl: string = DEFAULT_GITLAB_URL
): Promise<void> {
  const encodedProjectId =
    typeof projectId === 'string' ? encodeURIComponent(projectId) : projectId;

  const response = await fetchGitLab(
    buildGitLabUrl(
      instanceUrl,
      `/api/v4/projects/${encodedProjectId}/merge_requests/${mrIid}/notes/${noteId}`
    ),
    {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ body }),
    }
  );

  if (!response.ok) {
    logExceptInTest('GitLab MR note update failed:', {
      status: response.status,
      projectId,
      mrIid,
      noteId,
    });
    throw new Error(`GitLab MR note update failed: ${response.status}`);
  }

  logExceptInTest('[updateKiloReviewNote] Updated note', {
    projectId,
    mrIid,
    noteId,
  });
}

export async function createMRNote(
  accessToken: string,
  projectId: string | number,
  mrIid: number,
  body: string,
  instanceUrl: string = DEFAULT_GITLAB_URL
): Promise<void> {
  const encodedProjectId =
    typeof projectId === 'string' ? encodeURIComponent(projectId) : projectId;

  const response = await fetchGitLab(
    buildGitLabUrl(
      instanceUrl,
      `/api/v4/projects/${encodedProjectId}/merge_requests/${mrIid}/notes`
    ),
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ body }),
    }
  );

  if (!response.ok) {
    logExceptInTest('GitLab MR note creation failed:', {
      status: response.status,
      projectId,
      mrIid,
    });
    throw new Error(`GitLab MR note creation failed: ${response.status}`);
  }

  logExceptInTest('[createMRNote] Created note', { projectId, mrIid });
}

/**
 * Checks whether a note containing the given marker already exists on a GitLab MR.
 * Only notes authored by the GitLab account that owns the access token count.
 * Paginates through all notes (consistent with findKiloReviewNote).
 */
export async function hasMRNoteWithMarker(
  accessToken: string,
  projectId: string | number,
  mrIid: number,
  marker: string,
  instanceUrl: string = DEFAULT_GITLAB_URL
): Promise<boolean> {
  const encodedProjectId =
    typeof projectId === 'string' ? encodeURIComponent(projectId) : projectId;
  const perPage = 100;
  const budget = new GitLabListingBudget('MR note marker search');
  const notesUrl = (page: number): string =>
    buildGitLabUrl(
      instanceUrl,
      `/api/v4/projects/${encodedProjectId}/merge_requests/${mrIid}/notes`,
      { per_page: perPage, page }
    );
  const requestHeaders = { Authorization: `Bearer ${accessToken}` };

  const tokenUserPromise = fetchGitLabUser(accessToken, instanceUrl);
  void tokenUserPromise.catch(() => undefined);

  try {
    const firstPagePromise = fetchGitLab(notesUrl(1), { headers: requestHeaders }, budget);
    void firstPagePromise.catch(() => undefined);
    const tokenUser = await withDeadline(tokenUserPromise, budget.signal);
    budget.restartDeadline();
    let page = 1;
    let response = await firstPagePromise;

    while (true) {
      if (!response.ok) {
        logExceptInTest('GitLab MR notes fetch failed:', {
          status: response.status,
          projectId,
          mrIid,
          page,
        });
        throw new Error(`GitLab MR notes fetch failed: ${response.status}`);
      }

      const notes = await readGitLabList<{ body: string; author: { id: number } }>(
        response,
        'MR notes fetch'
      );
      if (notes.some(n => n.body?.includes(marker) && n.author.id === tokenUser.id)) {
        return true;
      }

      const parsedTotalPages = parseInt(response.headers.get('x-total-pages') || '1', 10);
      const totalPages = Number.isFinite(parsedTotalPages) ? parsedTotalPages : 1;
      checkGitLabPaginationBounds(totalPages, page * perPage, 'MR note marker search');
      if (page >= totalPages) break;
      page++;
      response = await fetchGitLab(notesUrl(page), { headers: requestHeaders }, budget);
    }
  } catch (error) {
    budget.abort();
    throw error;
  } finally {
    budget.dispose();
  }

  return false;
}

/**
 * Used to detect duplicates and track outdated inline comments.
 *
 * `authoredByKilo` reports whether the user behind the access token that reads the MR wrote
 * the note (the Project Access Token bot user).
 *
 * Each retained body is sliced to the rendered length and counted against
 * MAX_MR_NOTE_BODY_BYTES; paging stops when that budget is reached, so the
 * result is the newest comments within the budget rather than the full history,
 * ordered newest first like the GitHub adapter.
 */
export async function fetchMRInlineComments(
  accessToken: string,
  projectId: string | number,
  mrIid: number,
  instanceUrl: string = DEFAULT_GITLAB_URL
): Promise<
  Array<{
    id: number;
    discussionId: string;
    path: string;
    line: number | null;
    body: string;
    isOutdated: boolean;
    authoredByKilo: boolean;
    user: { username: string };
  }>
> {
  const encodedProjectId =
    typeof projectId === 'string' ? encodeURIComponent(projectId) : projectId;

  // Positioned notes are retained as each page arrives, with each body sliced to the rendered
  // length, and paging stops once the retained bytes reach MAX_MR_NOTE_BODY_BYTES.
  const positionedNotes: Array<{
    id: number;
    discussionId: string;
    path: string;
    line: number | null;
    body: string;
    isOutdated: boolean;
    authorId: number;
    authorUsername: string;
  }> = [];
  let retainedNoteBytes = 0;
  let discussionsRead = 0;
  let reachedByteLimit = false;
  let totalPages = 1;
  const perPage = 100;
  const budget = new GitLabListingBudget('MR discussion listing');
  let kiloUserIdPromise: Promise<number | null> | null = null;

  // Attribution is best-effort: a failed lookup leaves the comments unattributed for this
  // run so the surrounding review state (summary, incremental mode, diff refs) is preserved.
  function startUserLookup(): void {
    if (kiloUserIdPromise) return;
    kiloUserIdPromise = fetchGitLabUser(accessToken, instanceUrl)
      .then(user => user.id)
      .catch(error => {
        logExceptInTest(
          '[fetchMRInlineComments] Token user lookup failed; comments stay unattributed',
          {
            projectId,
            mrIid,
            error: error instanceof Error ? error.message : String(error),
          }
        );
        return null;
      });
  }

  async function readDiscussionPage(page: number): Promise<GitLabDiscussion[]> {
    const response = await fetchGitLab(
      buildGitLabUrl(
        instanceUrl,
        `/api/v4/projects/${encodedProjectId}/merge_requests/${mrIid}/discussions`,
        { per_page: perPage, page }
      ),
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      },
      budget
    );

    if (!response.ok) {
      logExceptInTest('GitLab MR discussions fetch failed:', {
        status: response.status,
      });
      throw new Error(`GitLab MR discussions fetch failed: ${response.status}`);
    }

    const data = await readGitLabList<GitLabDiscussion>(response, 'MR discussions fetch');
    if (page === 1) {
      const parsedTotalPages = parseInt(response.headers.get('x-total-pages') || '1', 10);
      totalPages = Number.isFinite(parsedTotalPages) ? parsedTotalPages : 1;
    }
    return data;
  }

  function retainDiscussions(data: GitLabDiscussion[]): void {
    discussionsRead += data.length;
    checkGitLabPaginationBounds(totalPages, discussionsRead, 'MR discussion listing');

    for (const discussion of data) {
      if (discussion.individual_note) continue;

      for (const note of discussion.notes) {
        if (!note.position) continue;

        const body = note.body.slice(0, MAX_INLINE_COMMENT_BODY_CHARS);
        retainedNoteBytes += Buffer.byteLength(body);
        positionedNotes.push({
          id: note.id,
          discussionId: discussion.id,
          path: note.position.new_path || note.position.old_path,
          line: note.position.new_line ?? note.position.old_line,
          body,
          // In GitLab, resolved discussions are considered "outdated" for our purposes
          isOutdated: note.resolved === true,
          authorId: note.author.id,
          authorUsername: note.author.username,
        });
        startUserLookup();

        if (retainedNoteBytes >= MAX_MR_NOTE_BODY_BYTES) {
          reachedByteLimit = true;
          break;
        }
      }

      if (reachedByteLimit) break;
    }
  }

  // GitLab lists merge-request discussions oldest first and accepts no ordering parameter, so the
  // read starts at the last page and walks back, consuming each page newest first. Pages are read
  // one at a time so the retained-byte budget is enforced on every response before the next page
  // is requested, which keeps the read from buffering pages past the budget. That keeps the
  // newest comments when the budget ends the read, as the GitHub adapter does with its
  // newest-first request, and the returned comments are ordered newest first.
  try {
    const oldestPage = await readDiscussionPage(1);
    checkGitLabPaginationBounds(totalPages, oldestPage.length, 'MR discussion listing');
    for (let page = totalPages; page >= 2 && !reachedByteLimit; page--) {
      const data = await readDiscussionPage(page);
      retainDiscussions([...data].reverse());
    }
    if (!reachedByteLimit) {
      retainDiscussions([...oldestPage].reverse());
    }
  } catch (error) {
    budget.abort();
    throw error;
  } finally {
    budget.dispose();
  }

  if (positionedNotes.length > 0) startUserLookup();
  const kiloUserId = kiloUserIdPromise === null ? null : await kiloUserIdPromise;
  const inlineComments = positionedNotes.map(({ authorId, authorUsername, ...comment }) => ({
    ...comment,
    authoredByKilo: kiloUserId !== null && authorId === kiloUserId,
    user: { username: authorUsername },
  }));

  logExceptInTest('[fetchMRInlineComments] Fetched inline comments', {
    projectId,
    mrIid,
    totalDiscussions: discussionsRead,
    inlineComments: inlineComments.length,
    reachedByteLimit,
  });

  return inlineComments;
}

export async function getMRHeadCommit(
  accessToken: string,
  projectId: string | number,
  mrIid: number,
  instanceUrl: string = DEFAULT_GITLAB_URL
): Promise<string> {
  const mr = await fetchGitLabMergeRequest({ accessToken, projectId, mrIid, instanceUrl });

  logExceptInTest('[getMRHeadCommit] Got HEAD commit', {
    projectId,
    mrIid,
    headSha: mr.sha.substring(0, 8),
  });

  return mr.sha;
}

/**
 * The diff refs are required for creating inline comments.
 */
export async function getMRDiffRefs(
  accessToken: string,
  projectId: string | number,
  mrIid: number,
  instanceUrl: string = DEFAULT_GITLAB_URL
): Promise<{ baseSha: string; headSha: string; startSha: string }> {
  const mr = await fetchGitLabMergeRequest({ accessToken, projectId, mrIid, instanceUrl });
  if (!mr.diff_refs?.base_sha || !mr.diff_refs.head_sha || !mr.diff_refs.start_sha) {
    throw new Error('GitLab merge request has no diff refs');
  }

  logExceptInTest('[getMRDiffRefs] Got diff refs', {
    projectId,
    mrIid,
    baseSha: mr.diff_refs.base_sha.substring(0, 8),
    headSha: mr.diff_refs.head_sha.substring(0, 8),
    startSha: mr.diff_refs.start_sha.substring(0, 8),
  });

  return {
    baseSha: mr.diff_refs.base_sha,
    headSha: mr.diff_refs.head_sha,
    startSha: mr.diff_refs.start_sha,
  };
}

/**
 * Best common ancestor of two commits, or null when GitLab reports none.
 *
 * A reviewed head that is not the merge base is not an ancestor of the listed
 * head, so a force-pushed branch cannot be treated as a fast-forward for fix
 * evidence. The compare endpoint itself reports a diff either way.
 */
export async function fetchGitLabMergeBaseSha(params: {
  accessToken: string;
  projectPath: string;
  fromSha: string;
  toSha: string;
  instanceUrl?: string;
}): Promise<string | null> {
  const instanceUrl = params.instanceUrl ?? DEFAULT_GITLAB_URL;
  const encodedProjectId = encodeURIComponent(params.projectPath);
  const baseUrl = buildGitLabUrl(
    instanceUrl,
    `/api/v4/projects/${encodedProjectId}/repository/merge_base`
  );
  const url = `${baseUrl}?refs%5B%5D=${encodeURIComponent(params.fromSha)}&refs%5B%5D=${encodeURIComponent(params.toSha)}`;
  const response = await fetchGitLab(url, {
    headers: { Authorization: `Bearer ${params.accessToken}` },
  });
  if (response.status === 404) return null;
  if (!response.ok) {
    throw new Error(`GitLab merge base fetch failed: ${response.status}`);
  }
  const data = await readGitLabObject<{ id: string }>(response, 'merge base fetch');
  return data.id;
}

/**
 * Used to show that Kilo is reviewing an MR (e.g., 👀 eyes reaction).
 */
export async function addReactionToMR(
  accessToken: string,
  projectId: string | number,
  mrIid: number,
  emoji: string,
  instanceUrl: string = DEFAULT_GITLAB_URL
): Promise<void> {
  const encodedProjectId =
    typeof projectId === 'string' ? encodeURIComponent(projectId) : projectId;

  const response = await fetchGitLab(
    buildGitLabUrl(
      instanceUrl,
      `/api/v4/projects/${encodedProjectId}/merge_requests/${mrIid}/award_emoji`
    ),
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: emoji }),
    }
  );

  if (!response.ok) {
    // 404 might mean the emoji already exists, which is fine
    if (response.status === 404) {
      logExceptInTest('[addReactionToMR] Emoji may already exist or MR not found', {
        projectId,
        mrIid,
        emoji,
      });
      return;
    }

    logExceptInTest('GitLab add reaction failed:', { status: response.status });
    throw new Error(`GitLab add reaction failed: ${response.status}`);
  }

  logExceptInTest('[addReactionToMR] Added reaction', {
    projectId,
    mrIid,
    emoji,
  });
}

export async function fetchGitLabRepositorySize(
  accessToken: string,
  projectPath: string,
  instanceUrl: string = DEFAULT_GITLAB_URL
): Promise<string | null> {
  const encodedPath = encodeURIComponent(projectPath);

  const response = await fetchGitLab(
    buildGitLabUrl(instanceUrl, `/api/v4/projects/${encodedPath}`, { statistics: true }),
    {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    }
  );

  if (!response.ok) {
    logExceptInTest('GitLab project repository size fetch failed:', {
      status: response.status,
    });
    throw new Error(`GitLab project repository size fetch failed: ${response.status}`);
  }

  const repositorySizeBytes = readGitLabRepositorySizeBytes(
    await readGitLabJson(response, 'project repository size fetch')
  );
  if (repositorySizeBytes === null) {
    return null;
  }

  return `${Math.round(repositorySizeBytes / (1024 * 1024))} MiB`;
}

function readGitLabRepositorySizeBytes(data: unknown): number | null {
  if (typeof data !== 'object' || data === null || !('statistics' in data)) {
    return null;
  }

  const { statistics } = data;
  if (typeof statistics !== 'object' || statistics === null || !('repository_size' in statistics)) {
    return null;
  }

  const { repository_size: repositorySize } = statistics;
  return typeof repositorySize === 'number' ? repositorySize : null;
}

/**
 * The access level the caller's own credential holds on one project, or null
 * when the project is not visible to it. `GITLAB_ACCESS_LEVELS` names the
 * values; Developer and above may write.
 *
 * @throws {GitLabAuthenticationError} When GitLab rejects the credential (HTTP 401 or 403)
 */
export async function fetchGitLabProjectAccessLevel(
  accessToken: string,
  projectPath: string,
  instanceUrl: string = DEFAULT_GITLAB_URL,
  signal?: AbortSignal
): Promise<number | null> {
  const encodedPath = encodeURIComponent(projectPath);

  const response = await fetchGitLab(
    buildGitLabUrl(instanceUrl, `/api/v4/projects/${encodedPath}`, {
      min_access_level: GITLAB_ACCESS_LEVELS.GUEST,
    }),
    {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
      ...(signal === undefined ? {} : { signal }),
    }
  );

  if (response.status === 404) {
    return null;
  }

  if (!response.ok) {
    logExceptInTest('GitLab project access level fetch failed:', {
      status: response.status,
    });
    if (response.status === 401 || response.status === 403) {
      throw new GitLabAuthenticationError(
        projectPath,
        response.status,
        `GitLab rejected the credential while reading the access level of project ${projectPath} (HTTP ${response.status}). Reconnect the GitLab integration and try again.`
      );
    }
    throw new GitLabProjectAccessTokenRequestError(
      projectPath,
      response.status,
      `GitLab project access level fetch failed: ${response.status}`
    );
  }

  return readGitLabAccessLevel(await readGitLabJson(response, 'project access level fetch'));
}

function readGitLabAccessLevel(data: unknown): number | null {
  if (typeof data !== 'object' || data === null || !('permissions' in data)) {
    return null;
  }

  const { permissions } = data;
  if (typeof permissions !== 'object' || permissions === null) {
    return null;
  }

  const levels: number[] = [];
  if ('project_access' in permissions) {
    const { project_access: projectAccess } = permissions;
    if (
      typeof projectAccess === 'object' &&
      projectAccess !== null &&
      'access_level' in projectAccess
    ) {
      const { access_level: accessLevel } = projectAccess;
      if (typeof accessLevel === 'number') {
        levels.push(accessLevel);
      }
    }
  }
  if ('group_access' in permissions) {
    const { group_access: groupAccess } = permissions;
    if (typeof groupAccess === 'object' && groupAccess !== null && 'access_level' in groupAccess) {
      const { access_level: accessLevel } = groupAccess;
      if (typeof accessLevel === 'number') {
        levels.push(accessLevel);
      }
    }
  }

  return levels.length === 0 ? null : Math.max(...levels);
}

export type GitLabVersion = {
  version: string;
  revision: string;
  kas: {
    enabled: boolean;
    externalUrl: string | null;
    version: string | null;
  };
  enterprise: boolean;
};

export type GitLabInstanceValidationResult = {
  valid: boolean;
  version?: string;
  revision?: string;
  enterprise?: boolean;
  error?: string;
};

/**
 * Uses the public /api/v4/version endpoint which doesn't require authentication.
 * This allows users to verify their self-hosted GitLab URL before attempting OAuth.
 */
export async function validateGitLabInstance(
  instanceUrl: string
): Promise<GitLabInstanceValidationResult> {
  let normalizedUrl: string;
  try {
    normalizedUrl = normalizeGitLabInstanceUrl(instanceUrl);
  } catch (error) {
    return {
      valid: false,
      error: error instanceof GitLabInstanceUrlError ? error.message : 'Invalid URL format.',
    };
  }

  try {
    const response = await fetchUntrustedGitLabInstance(
      buildGitLabUrl(normalizedUrl, '/api/v4/version'),
      {
        method: 'GET',
        headers: {
          Accept: 'application/json',
        },
        redirect: 'manual',
        signal: AbortSignal.timeout(10000),
      }
    );

    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        logExceptInTest(
          '[validateGitLabInstance] Version endpoint requires auth, but instance is valid',
          {
            instanceUrl: normalizedUrl,
            status: response.status,
          }
        );
        return {
          valid: true,
          error: 'GitLab instance found, but version info requires authentication.',
        };
      }

      logExceptInTest('[validateGitLabInstance] Invalid response from instance', {
        instanceUrl: normalizedUrl,
        status: response.status,
      });

      return {
        valid: false,
        error: `GitLab instance returned status ${response.status}. Please verify the URL.`,
      };
    }

    const data = await readGitLabJson(response, 'instance version fetch');

    if (
      !isJsonObject(data) ||
      typeof data.version !== 'string' ||
      !data.version ||
      (data.revision !== undefined && typeof data.revision !== 'string') ||
      (data.enterprise !== undefined && typeof data.enterprise !== 'boolean')
    ) {
      return {
        valid: false,
        error: 'Response does not appear to be from a GitLab instance.',
      };
    }

    logExceptInTest('[validateGitLabInstance] Valid GitLab instance found', {
      instanceUrl: normalizedUrl,
      version: data.version,
      enterprise: data.enterprise,
    });

    return {
      valid: true,
      version: data.version,
      revision: data.revision,
      enterprise: data.enterprise,
    };
  } catch (error) {
    if (error instanceof GitLabInstanceUrlError) {
      return {
        valid: false,
        error: error.message,
      };
    }

    if (
      (error instanceof Error || error instanceof DOMException) &&
      error.name === 'TimeoutError'
    ) {
      return {
        valid: false,
        error: 'Connection timed out. Please verify the URL is accessible.',
      };
    }

    if (error instanceof TypeError && error.message.includes('fetch')) {
      return {
        valid: false,
        error: 'Could not connect to the GitLab instance. Please verify the URL is accessible.',
      };
    }

    logExceptInTest('[validateGitLabInstance] Error validating instance', {
      instanceUrl: normalizedUrl,
    });

    return {
      valid: false,
      error: 'Failed to validate GitLab instance. Please verify the URL is correct and accessible.',
    };
  }
}

/**
 * GitLab access level constants
 * @see https://docs.gitlab.com/ee/api/members.html#valid-access-levels
 */
export const GITLAB_ACCESS_LEVELS = {
  NO_ACCESS: 0,
  MINIMAL_ACCESS: 5,
  GUEST: 10,
  REPORTER: 20,
  DEVELOPER: 30,
  MAINTAINER: 40,
  OWNER: 50,
} as const;

/**
 * GitLab Project Access Token type
 * @see https://docs.gitlab.com/ee/api/project_access_tokens.html
 */
export type GitLabProjectAccessToken = {
  id: number;
  name: string;
  /** Only present on creation - must be stored immediately */
  token?: string;
  expires_at: string;
  scopes: string[];
  access_level: number;
  active: boolean;
  revoked: boolean;
  created_at: string;
  last_used_at: string | null;
  user_id: number;
};

/**
 * Custom error class for Project Access Token permission issues
 * Thrown when user doesn't have Maintainer+ role on a project
 */
export class GitLabProjectAccessTokenPermissionError extends Error {
  constructor(
    public projectId: string | number,
    public statusCode: number,
    message: string
  ) {
    super(message);
    this.name = 'GitLabProjectAccessTokenPermissionError';
  }
}

/**
 * Thrown when a GitLab project-token or access-level request fails with an HTTP
 * status other than an explicit auth or permission refusal. Carries the status
 * so callers can separate permanent project errors (400/404) from rate limits
 * (429) and server errors (5xx) without parsing error text.
 */
export class GitLabProjectAccessTokenRequestError extends Error {
  constructor(
    public projectId: string | number,
    public statusCode: number,
    message: string
  ) {
    super(message);
    this.name = 'GitLabProjectAccessTokenRequestError';
  }
}

/**
 * Thrown when GitLab does not confirm a Project Access Token revocation.
 * Carries the response status so callers can record it and choose when to retry.
 */
export class GitLabProjectAccessTokenRevocationError extends Error {
  constructor(
    public projectId: string | number,
    public status: number,
    message: string
  ) {
    super(message);
    this.name = 'GitLabProjectAccessTokenRevocationError';
  }
}

/**
 * The `message` field of a GitLab error body, or null when the body carries no
 * readable message. A body that cannot be read must not change how the refusal
 * is reported.
 */
async function readGitLabErrorResponseMessage(response: Response): Promise<string | null> {
  try {
    const body: unknown = await response.json();
    if (!isJsonObject(body)) return null;
    const { message } = body;
    return typeof message === 'string' && message.length > 0 ? message : null;
  } catch {
    return null;
  }
}

/**
 * Creates a Project Access Token for a GitLab project
 *
 * Project Access Tokens allow bot-like access to a project without using a user's credentials.
 * Comments made with a PrAT appear as "project_XXX_bot" or the custom name.
 *
 * Requirements:
 * - User must have Maintainer+ role on the project
 * - A project in a personal namespace, or a group project whose plan and group settings
 *   allow project access tokens (GitLab.com requires a paid tier for group projects)
 * - Token expires in max 1 year
 *
 * @param accessToken - OAuth access token (requires Maintainer+ role)
 * @param projectId - GitLab project ID or path (URL-encoded)
 * @param tokenName - Name for the token (e.g., "Kilo Code Review Bot")
 * @param expiresAt - Expiration date in YYYY-MM-DD format (max 1 year from now)
 * @param scopes - Token scopes (default: ['api', 'self_rotate'])
 * @param accessLevel - Access level for the token (default: DEVELOPER = 30)
 * @param instanceUrl - GitLab instance URL (defaults to gitlab.com)
 * @throws {GitLabAuthenticationError} When GitLab rejects the credential (HTTP 401)
 * @throws {GitLabProjectAccessTokenPermissionError} When GitLab refuses the token
 *   creation (HTTP 400 or 403)
 *
 * @see https://docs.gitlab.com/ee/api/project_access_tokens.html#create-a-project-access-token
 */
export async function createProjectAccessToken(
  accessToken: string,
  projectId: string | number,
  tokenName: string,
  expiresAt: string,
  scopes: string[] = ['api', 'self_rotate'],
  accessLevel: number = GITLAB_ACCESS_LEVELS.DEVELOPER,
  instanceUrl: string = DEFAULT_GITLAB_URL,
  signal?: AbortSignal
): Promise<GitLabProjectAccessToken> {
  const encodedProjectId =
    typeof projectId === 'string' ? encodeURIComponent(projectId) : projectId;

  const response = await fetchGitLab(
    buildGitLabUrl(instanceUrl, `/api/v4/projects/${encodedProjectId}/access_tokens`),
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: tokenName,
        scopes,
        access_level: accessLevel,
        expires_at: expiresAt,
      }),
      ...(signal === undefined ? {} : { signal }),
    }
  );

  if (!response.ok) {
    // A 400 can carry a permanent permission refusal, so read its message instead of
    // reporting every 400 as an unexpected failure the caller may retry.
    const gitlabMessage =
      response.status === 400 ? await readGitLabErrorResponseMessage(response) : null;
    const permissionRefusal =
      gitlabMessage !== null && isGitLabProjectAccessTokenPermissionRefusal(gitlabMessage);

    logExceptInTest('[createProjectAccessToken] Failed:', {
      status: response.status,
      projectId,
      // A self-managed instance or its proxy can put anything in the body, so a 400 logs
      // the known permission message as a fixed value or a safe category, never raw text.
      ...(response.status === 400
        ? {
            gitlabMessage: permissionRefusal
              ? GITLAB_PROJECT_ACCESS_TOKEN_PERMISSION_MESSAGE
              : 'unrecognized',
          }
        : {}),
    });

    if (response.status === 401) {
      throw new GitLabAuthenticationError(
        projectId,
        401,
        `GitLab rejected the credential while creating a Project Access Token for project ${projectId} (HTTP 401). Reconnect the GitLab integration and try again.`
      );
    }

    if (response.status === 403) {
      throw new GitLabProjectAccessTokenPermissionError(
        projectId,
        response.status,
        buildGitLabProjectAccessTokenMaintainerRoleMessage(projectId)
      );
    }

    // 404 might mean the project doesn't exist or feature is disabled
    if (response.status === 404) {
      throw new GitLabProjectAccessTokenRequestError(
        projectId,
        404,
        buildGitLabProjectAccessTokenDisabledMessage(projectId)
      );
    }

    if (permissionRefusal) {
      throw new GitLabProjectAccessTokenPermissionError(
        projectId,
        response.status,
        buildGitLabProjectAccessTokenGroupPlanMessage(projectId)
      );
    }

    throw new GitLabProjectAccessTokenRequestError(
      projectId,
      response.status,
      `GitLab create Project Access Token failed: ${response.status}`
    );
  }

  const token = await readGitLabObject<GitLabProjectAccessToken>(
    response,
    'create Project Access Token'
  );

  logExceptInTest('[createProjectAccessToken] Created token', {
    projectId,
    tokenId: token.id,
    tokenName: token.name,
    expiresAt: token.expires_at,
    // Note: token.token is only available on creation and should be stored securely
    hasToken: !!token.token,
  });

  return token;
}

/**
 * Lists all Project Access Tokens for a GitLab project
 *
 * @param accessToken - OAuth access token (requires Maintainer+ role)
 * @param projectId - GitLab project ID or path (URL-encoded)
 * @param instanceUrl - GitLab instance URL (defaults to gitlab.com)
 * @throws {GitLabAuthenticationError} When GitLab rejects the credential (HTTP 401)
 * @throws {GitLabProjectAccessTokenPermissionError} When user doesn't have Maintainer+ role (HTTP 403)
 *
 * @see https://docs.gitlab.com/ee/api/project_access_tokens.html#list-project-access-tokens
 */
export async function listProjectAccessTokens(
  accessToken: string,
  projectId: string | number,
  instanceUrl: string = DEFAULT_GITLAB_URL,
  signal?: AbortSignal
): Promise<GitLabProjectAccessToken[]> {
  const encodedProjectId =
    typeof projectId === 'string' ? encodeURIComponent(projectId) : projectId;

  const budget = new GitLabListingBudget('project access token listing');
  try {
    const tokens: GitLabProjectAccessToken[] = [];
    let page = 1;
    const perPage = 100;

    while (true) {
      const response = await fetchGitLab(
        buildGitLabUrl(instanceUrl, `/api/v4/projects/${encodedProjectId}/access_tokens`, {
          per_page: perPage,
          page,
        }),
        {
          headers: {
            Authorization: `Bearer ${accessToken}`,
          },
          ...(signal === undefined ? {} : { signal }),
        },
        budget
      );

      if (!response.ok) {
        logExceptInTest('[listProjectAccessTokens] Failed:', {
          status: response.status,
          projectId,
        });

        if (response.status === 401) {
          throw new GitLabAuthenticationError(
            projectId,
            401,
            `GitLab rejected the credential while listing Project Access Tokens for project ${projectId} (HTTP 401). Reconnect the GitLab integration and try again.`
          );
        }

        if (response.status === 403) {
          throw new GitLabProjectAccessTokenPermissionError(
            projectId,
            response.status,
            `Insufficient permissions to list Project Access Tokens for project ${projectId}. Requires Maintainer role or higher.`
          );
        }

        throw new Error(`GitLab list Project Access Tokens failed: ${response.status}`);
      }

      tokens.push(
        ...(await readGitLabList<GitLabProjectAccessToken>(response, 'list Project Access Tokens'))
      );

      const nextPage = Number.parseInt(response.headers.get('x-next-page') || '', 10);
      if (Number.isInteger(nextPage) && nextPage > page) {
        checkGitLabPaginationBounds(nextPage, tokens.length, 'project access token listing');
        page = nextPage;
        continue;
      }

      checkGitLabPaginationBounds(page, tokens.length, 'project access token listing');
      break;
    }

    logExceptInTest('[listProjectAccessTokens] Listed tokens', {
      projectId,
      count: tokens.length,
    });

    return tokens;
  } finally {
    budget.dispose();
  }
}

/**
 * Gets a specific Project Access Token by ID
 *
 * @param accessToken - OAuth access token (requires Maintainer+ role)
 * @param projectId - GitLab project ID or path (URL-encoded)
 * @param tokenId - ID of the Project Access Token
 * @param instanceUrl - GitLab instance URL (defaults to gitlab.com)
 *
 * @see https://docs.gitlab.com/ee/api/project_access_tokens.html#get-a-project-access-token
 */
export async function getProjectAccessToken(
  accessToken: string,
  projectId: string | number,
  tokenId: number,
  instanceUrl: string = DEFAULT_GITLAB_URL,
  signal?: AbortSignal
): Promise<GitLabProjectAccessToken | null> {
  const encodedProjectId =
    typeof projectId === 'string' ? encodeURIComponent(projectId) : projectId;

  const response = await fetchGitLab(
    buildGitLabUrl(instanceUrl, `/api/v4/projects/${encodedProjectId}/access_tokens/${tokenId}`),
    {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
      ...(signal === undefined ? {} : { signal }),
    }
  );

  if (!response.ok) {
    if (response.status === 404) {
      logExceptInTest('[getProjectAccessToken] Token not found', {
        projectId,
        tokenId,
      });
      return null;
    }

    logExceptInTest('[getProjectAccessToken] Failed:', {
      status: response.status,
      projectId,
      tokenId,
    });

    throw new Error(`GitLab get Project Access Token failed: ${response.status}`);
  }

  return readGitLabObject<GitLabProjectAccessToken>(response, 'get Project Access Token');
}

/**
 * Rotates (refreshes) a Project Access Token
 *
 * This creates a new token with a new expiration date and revokes the old one.
 * The new token value is returned and must be stored immediately.
 *
 * @param accessToken - OAuth access token (requires Maintainer+ role)
 * @param projectId - GitLab project ID or path (URL-encoded)
 * @param tokenId - ID of the Project Access Token to rotate
 * @param expiresAt - New expiration date in YYYY-MM-DD format (max 1 year from now)
 * @param instanceUrl - GitLab instance URL (defaults to gitlab.com)
 * @throws {GitLabAuthenticationError} When GitLab rejects the credential (HTTP 401)
 * @throws {GitLabProjectAccessTokenPermissionError} When user doesn't have Maintainer+ role (HTTP 403)
 *
 * @see https://docs.gitlab.com/ee/api/project_access_tokens.html#rotate-a-project-access-token
 */
export async function rotateProjectAccessToken(
  accessToken: string,
  projectId: string | number,
  tokenId: number,
  expiresAt: string,
  instanceUrl: string = DEFAULT_GITLAB_URL,
  signal?: AbortSignal
): Promise<GitLabProjectAccessToken> {
  const encodedProjectId =
    typeof projectId === 'string' ? encodeURIComponent(projectId) : projectId;

  const response = await fetchGitLab(
    buildGitLabUrl(
      instanceUrl,
      `/api/v4/projects/${encodedProjectId}/access_tokens/${tokenId}/rotate`
    ),
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        expires_at: expiresAt,
      }),
      ...(signal === undefined ? {} : { signal }),
    }
  );

  if (!response.ok) {
    logExceptInTest('[rotateProjectAccessToken] Failed:', {
      status: response.status,
      projectId,
      tokenId,
    });

    if (response.status === 401) {
      throw new GitLabAuthenticationError(
        projectId,
        401,
        `GitLab rejected the credential while rotating a Project Access Token for project ${projectId} (HTTP 401). Reconnect the GitLab integration and try again.`
      );
    }

    if (response.status === 403) {
      throw new GitLabProjectAccessTokenPermissionError(
        projectId,
        response.status,
        `Insufficient permissions to rotate Project Access Token for project ${projectId}. Requires Maintainer role or higher.`
      );
    }

    if (response.status === 404) {
      throw new GitLabProjectAccessTokenRequestError(
        projectId,
        404,
        `Project Access Token ${tokenId} not found in project ${projectId}.`
      );
    }

    throw new GitLabProjectAccessTokenRequestError(
      projectId,
      response.status,
      `GitLab rotate Project Access Token failed: ${response.status}`
    );
  }

  const token = await readGitLabObject<GitLabProjectAccessToken>(
    response,
    'rotate Project Access Token'
  );

  logExceptInTest('[rotateProjectAccessToken] Rotated token', {
    projectId,
    oldTokenId: tokenId,
    newTokenId: token.id,
    expiresAt: token.expires_at,
    hasToken: !!token.token,
  });

  return token;
}

/**
 * Revokes (deletes) a Project Access Token
 *
 * @param accessToken - OAuth access token (requires Maintainer+ role)
 * @param projectId - GitLab project ID or path (URL-encoded)
 * @param tokenId - ID of the Project Access Token to revoke
 * @param instanceUrl - GitLab instance URL (defaults to gitlab.com)
 * @throws {GitLabAuthenticationError} When GitLab rejects the credential (HTTP 401)
 * @throws {GitLabProjectAccessTokenPermissionError} When user doesn't have Maintainer+ role (HTTP 403)
 *
 * `signal` carries a caller's deadline, so a settlement that has spent its
 * budget does not keep one revocation open for the per-request timeout.
 *
 * @see https://docs.gitlab.com/ee/api/project_access_tokens.html#revoke-a-project-access-token
 */
export async function revokeProjectAccessToken(
  accessToken: string,
  projectId: string | number,
  tokenId: number,
  instanceUrl: string = DEFAULT_GITLAB_URL,
  signal?: AbortSignal
): Promise<void> {
  const encodedProjectId =
    typeof projectId === 'string' ? encodeURIComponent(projectId) : projectId;

  const response = await fetchGitLab(
    buildGitLabUrl(instanceUrl, `/api/v4/projects/${encodedProjectId}/access_tokens/${tokenId}`),
    {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
      ...(signal === undefined ? {} : { signal }),
    }
  );

  if (!response.ok) {
    logExceptInTest('[revokeProjectAccessToken] Failed:', {
      status: response.status,
      projectId,
      tokenId,
    });

    if (response.status === 401) {
      throw new GitLabAuthenticationError(
        projectId,
        401,
        `GitLab rejected the credential while revoking a Project Access Token for project ${projectId} (HTTP 401). Reconnect the GitLab integration and try again.`
      );
    }

    if (response.status === 403) {
      throw new GitLabProjectAccessTokenPermissionError(
        projectId,
        response.status,
        `Insufficient permissions to revoke Project Access Token for project ${projectId}. Requires Maintainer role or higher.`
      );
    }

    if (response.status === 404) {
      // GitLab also returns 404 when the credential cannot see the project.
      // Only treat the token as already revoked when the caller still has
      // Maintainer+ access on the project; otherwise callers must retain the
      // handle so a later, authorized retry can revoke the live token.
      const accessLevel = await fetchGitLabProjectAccessLevel(
        accessToken,
        String(projectId),
        instanceUrl,
        signal
      );
      if (accessLevel === null || accessLevel < GITLAB_ACCESS_LEVELS.MAINTAINER) {
        throw new GitLabProjectAccessTokenRevocationError(
          projectId,
          404,
          `GitLab revoke Project Access Token failed: 404 (project is not accessible with Maintainer role or higher)`
        );
      }
    } else {
      throw new GitLabProjectAccessTokenRevocationError(
        projectId,
        response.status,
        `GitLab revoke Project Access Token failed: ${response.status}`
      );
    }
  }

  logExceptInTest('[revokeProjectAccessToken] Revoked token', {
    projectId,
    tokenId,
    wasAlreadyRevoked: response.status === 404,
  });
}

/**
 * Finds an existing Kilo Code Review Bot token on a GitLab project
 *
 * @param accessToken - OAuth access token (requires Maintainer+ role)
 * @param projectId - GitLab project ID or path (URL-encoded)
 * @param tokenName - Name of the token to find (default: "Kilo Code Review Bot")
 * @param instanceUrl - GitLab instance URL (defaults to gitlab.com)
 */
export async function findKiloProjectAccessToken(
  accessToken: string,
  projectId: string | number,
  tokenName: string = 'Kilo Code Review Bot',
  instanceUrl: string = DEFAULT_GITLAB_URL,
  signal?: AbortSignal
): Promise<GitLabProjectAccessToken | null> {
  const tokens = await listProjectAccessTokens(accessToken, projectId, instanceUrl, signal);

  const kiloToken = tokens.find(t => t.name === tokenName && t.active && !t.revoked);

  if (kiloToken) {
    logExceptInTest('[findKiloProjectAccessToken] Found existing token', {
      projectId,
      tokenId: kiloToken.id,
      expiresAt: kiloToken.expires_at,
    });
  } else {
    logExceptInTest('[findKiloProjectAccessToken] No existing token found', {
      projectId,
      totalTokens: tokens.length,
    });
  }

  return kiloToken || null;
}

/**
 * GitLab allows max 1 year expiration.
 */
export function calculateProjectAccessTokenExpiry(daysFromNow: number = 365): string {
  const maxDays = 365;
  const days = Math.min(daysFromNow, maxDays);

  const expiryDate = new Date();
  expiryDate.setDate(expiryDate.getDate() + days);

  return expiryDate.toISOString().split('T')[0];
}

export function isProjectAccessTokenExpiringSoon(
  expiresAt: string,
  withinDays: number = 7
): boolean {
  const expiryDate = new Date(expiresAt);
  const now = new Date();
  const daysUntilExpiry = Math.floor(
    (expiryDate.getTime() - now.getTime()) / (1000 * 60 * 60 * 24)
  );

  return daysUntilExpiry <= withinDays;
}

export type GitLabProjectAccessTokenValidation =
  | { status: 'valid' }
  | { status: 'invalid'; reason: 'unauthorized' | 'forbidden'; httpStatus: number }
  | {
      status: 'unverified';
      reason: 'instance-url' | 'transport' | 'http-error';
      httpStatus?: number;
    };

/**
 * Checks whether a stored token is still valid on GitLab
 * (e.g., it might have been manually revoked by the user).
 *
 * Reports the authenticated probe outcome for the caller's credential policy.
 */
export async function validateProjectAccessToken(
  token: string,
  instanceUrl: string = DEFAULT_GITLAB_URL,
  signal?: AbortSignal
): Promise<GitLabProjectAccessTokenValidation> {
  let userUrl: string;
  try {
    userUrl = buildGitLabUrl(instanceUrl, '/api/v4/user');
  } catch (error) {
    logExceptInTest('[validateProjectAccessToken] Invalid GitLab instance URL', {
      error: error instanceof Error ? error.message : String(error),
    });
    return { status: 'unverified', reason: 'instance-url' };
  }

  let response: Response;
  try {
    response = await fetchGitLab(userUrl, {
      headers: {
        Authorization: `Bearer ${token}`,
      },
      ...(signal === undefined ? {} : { signal }),
    });
  } catch (error) {
    logExceptInTest('[validateProjectAccessToken] Token validation request failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    // A rejected URL is stored configuration and stays rejected; temporary name
    // resolution failures and transport errors can clear on their own.
    if (error instanceof GitLabInstanceUrlError && !error.transient) {
      return { status: 'unverified', reason: 'instance-url' };
    }
    return { status: 'unverified', reason: 'transport' };
  }

  if (response.ok) {
    logExceptInTest('[validateProjectAccessToken] Token is valid');
    return { status: 'valid' };
  }

  if (response.status === 401) {
    logExceptInTest('[validateProjectAccessToken] Token is invalid (401)');
    return { status: 'invalid', reason: 'unauthorized', httpStatus: 401 };
  }

  if (response.status === 403) {
    logExceptInTest('[validateProjectAccessToken] Token is denied (403)');
    return { status: 'invalid', reason: 'forbidden', httpStatus: 403 };
  }

  logExceptInTest('[validateProjectAccessToken] Token health is unconfirmed', {
    status: response.status,
  });
  return { status: 'unverified', reason: 'http-error', httpStatus: response.status };
}

/**
 * Required scopes for PAT-based authentication
 * - api: Full API access (needed for webhooks, MR comments, PrAT creation)
 *
 * We always require 'api' scope as it covers all needed operations:
 * - Creating webhooks
 * - Posting MR comments
 * - Creating Project Access Tokens
 * - Reading repositories
 */
export const GITLAB_PAT_REQUIRED_SCOPES = ['api'] as const;

/**
 * GitLab Personal Access Token info response type
 * @see https://docs.gitlab.com/ee/api/personal_access_tokens.html#get-single-personal-access-token
 */
export type GitLabPersonalAccessTokenInfo = {
  id: number;
  name: string;
  revoked: boolean;
  created_at: string;
  scopes: string[];
  user_id: number;
  last_used_at: string | null;
  active: boolean;
  expires_at: string | null;
};

export type GitLabPATValidationResult = {
  valid: boolean;
  user?: GitLabUser;
  tokenInfo?: {
    id: number;
    name: string;
    scopes: string[];
    expiresAt: string | null;
    active: boolean;
    lastUsedAt: string | null;
  };
  error?: string;
  missingScopes?: string[];
  warnings?: string[];
};

function patValidationFetchFailure(
  error: unknown,
  deadline: AbortSignal
): GitLabPATValidationResult {
  if (error instanceof GitLabInstanceUrlError) return { valid: false, error: error.message };
  // The transport can report an elapsed deadline as an AbortError, so ask the signal.
  if (deadline.aborted) {
    return {
      valid: false,
      error: 'Connection timed out. Please verify the URL is accessible.',
    };
  }
  throw error;
}

export async function validatePersonalAccessToken(
  token: string,
  instanceUrl: string = DEFAULT_GITLAB_URL
): Promise<GitLabPATValidationResult> {
  const warnings: string[] = [];

  let tokenInfoUrl: string;
  let userUrl: string;
  try {
    tokenInfoUrl = buildGitLabUrl(instanceUrl, '/api/v4/personal_access_tokens/self');
    userUrl = buildGitLabUrl(instanceUrl, '/api/v4/user');
  } catch (error) {
    return {
      valid: false,
      error: error instanceof GitLabInstanceUrlError ? error.message : 'Invalid URL format.',
    };
  }

  // One deadline covers both reads and every redirect hop.
  const signal = AbortSignal.timeout(GITLAB_REQUEST_TIMEOUT_MS);

  // /api/v4/personal_access_tokens/self requires GitLab 14.0+
  let tokenInfoResponse: Response;
  try {
    tokenInfoResponse = await fetchUntrustedGitLabInstance(tokenInfoUrl, {
      headers: {
        Authorization: `Bearer ${token}`,
      },
      signal,
    });
  } catch (error) {
    return patValidationFetchFailure(error, signal);
  }

  if (!tokenInfoResponse.ok) {
    if (tokenInfoResponse.status === 401) {
      logExceptInTest('[validatePersonalAccessToken] Invalid token (401)');
      return {
        valid: false,
        error: 'Invalid Personal Access Token. Please check the token and try again.',
      };
    }

    if (tokenInfoResponse.status === 404) {
      logExceptInTest('[validatePersonalAccessToken] Endpoint not found (404) - GitLab < 14.0?');
      return {
        valid: false,
        error:
          'GitLab 14.0 or higher is required for PAT authentication. Please use OAuth instead or upgrade your GitLab instance.',
      };
    }

    logExceptInTest('[validatePersonalAccessToken] Token info fetch failed', {
      status: tokenInfoResponse.status,
    });
    return {
      valid: false,
      error: `Failed to validate token: ${tokenInfoResponse.status}`,
    };
  }

  const tokenInfo = await readGitLabObject<GitLabPersonalAccessTokenInfo>(
    tokenInfoResponse,
    'Personal Access Token info fetch'
  );

  if (tokenInfo.revoked || !tokenInfo.active) {
    logExceptInTest('[validatePersonalAccessToken] Token is revoked or inactive', {
      revoked: tokenInfo.revoked,
      active: tokenInfo.active,
    });
    return {
      valid: false,
      error: 'This Personal Access Token has been revoked or is inactive.',
    };
  }
  if (!Array.isArray(tokenInfo.scopes)) {
    throw new Error('GitLab Personal Access Token info fetch returned an invalid response');
  }

  const missingScopes = GITLAB_PAT_REQUIRED_SCOPES.filter(
    scope => !tokenInfo.scopes.includes(scope)
  );

  if (missingScopes.length > 0) {
    logExceptInTest('[validatePersonalAccessToken] Missing required scopes', {
      required: GITLAB_PAT_REQUIRED_SCOPES,
      missing: missingScopes,
    });
    return {
      valid: false,
      error: `Token is missing required scope(s): ${missingScopes.join(', ')}. Please create a new token with the 'api' scope.`,
      missingScopes: [...missingScopes],
    };
  }

  if (tokenInfo.expires_at) {
    const expiresAt = new Date(tokenInfo.expires_at);
    const now = new Date();
    const daysUntilExpiry = Math.floor(
      (expiresAt.getTime() - now.getTime()) / (1000 * 60 * 60 * 24)
    );

    if (daysUntilExpiry < 0) {
      logExceptInTest('[validatePersonalAccessToken] Token has expired', {
        expiresAt: tokenInfo.expires_at,
      });
      return {
        valid: false,
        error: 'This Personal Access Token has expired. Please create a new token.',
      };
    }

    if (daysUntilExpiry <= 30) {
      warnings.push(
        `Token expires in ${daysUntilExpiry} day${daysUntilExpiry === 1 ? '' : 's'}. Consider creating a new token with a longer expiration.`
      );
    }
  }

  let userResponse: Response;
  try {
    userResponse = await fetchUntrustedGitLabInstance(userUrl, {
      headers: {
        Authorization: `Bearer ${token}`,
      },
      signal,
    });
  } catch (error) {
    return patValidationFetchFailure(error, signal);
  }

  if (!userResponse.ok) {
    logExceptInTest('[validatePersonalAccessToken] User fetch failed', {
      status: userResponse.status,
    });
    return {
      valid: false,
      error: `Failed to fetch user info: ${userResponse.status}`,
    };
  }

  const user = await readGitLabObject<GitLabUser>(userResponse, 'Personal Access Token user fetch');

  logExceptInTest('[validatePersonalAccessToken] Token validated successfully', {
    userId: user.id,
    username: user.username,
    tokenId: tokenInfo.id,
    tokenName: tokenInfo.name,
    scopes: tokenInfo.scopes,
    expiresAt: tokenInfo.expires_at,
    warnings,
  });

  return {
    valid: true,
    user,
    tokenInfo: {
      id: tokenInfo.id,
      name: tokenInfo.name,
      scopes: tokenInfo.scopes,
      expiresAt: tokenInfo.expires_at,
      active: tokenInfo.active,
      lastUsedAt: tokenInfo.last_used_at,
    },
    warnings: warnings.length > 0 ? warnings : undefined,
  };
}

/**
 * GitLab commit status states.
 * @see https://docs.gitlab.com/ee/api/commits.html#set-the-pipeline-status-of-a-commit
 */
export type GitLabCommitStatusState = 'pending' | 'running' | 'success' | 'failed' | 'canceled';

/**
 * GitLab refused to update the pipeline that carries the commit status.
 *
 * This is a permission boundary of the connected project, not a defect in the
 * request: GitLab resolves the commit to a ref and denies the pipeline update
 * (HTTP 403) when the token cannot manage that ref, which happens when the
 * project protects the branch for a higher role than the token holds. Kilo's
 * project access tokens hold the Developer role, so a branch protected for
 * Maintainers refuses every status. Callers that report unexpected failures
 * must record this as the expected outcome it is and keep the review running.
 */
export class GitLabCommitStatusPermissionError extends Error {
  constructor(
    readonly projectId: string | number,
    readonly sha: string,
    readonly state: GitLabCommitStatusState,
    readonly requestPath: string,
    readonly reason: GitLabCommitStatusFailureReason,
    readonly statusCode: number
  ) {
    super(
      `GitLab rejected the commit status: POST ${requestPath} returned ${statusCode}. ` +
        "GitLab denies a pipeline update when the token cannot manage the commit's ref, " +
        'typically because the project protects that branch for a higher role than the token holds.'
    );
    this.name = 'GitLabCommitStatusPermissionError';
  }
}

/**
 * A local classification of a failed status request, for the log line. The
 * provider's response body is deliberately not used: a self-managed instance
 * or an intermediate proxy can return arbitrary content, and the status plus
 * this reason are all the diagnostic a caller needs.
 */
export type GitLabCommitStatusFailureReason =
  | 'credential_rejected'
  | 'permission_denied'
  | 'not_found'
  | 'request_failed';

function gitLabCommitStatusFailureReason(status: number): GitLabCommitStatusFailureReason {
  switch (status) {
    case 401:
      return 'credential_rejected';
    case 403:
      return 'permission_denied';
    case 404:
      return 'not_found';
    default:
      return 'request_failed';
  }
}

/**
 * GitLab's own message for a repeated `running` post. Its CommitStatus run
 * event allows only pending -> running, so the existing running status cannot
 * transition again.
 */
const GITLAB_RUNNING_TRANSITION_ERROR = /cannot transition status via :run from :running/i;

function readGitLabErrorMessage(body: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(body);
    if (isJsonObject(parsed) && typeof parsed.message === 'string') return parsed.message;
  } catch {
    // Not JSON. The caller falls back to the raw body for the duplicate check.
  }
  return undefined;
}

/**
 * Outcome of a commit status post. GitLab answers 400 to a repeated
 * `running` state because its run event only moves pending -> running, so the
 * adapter reports that accepted duplicate instead of failing.
 */
export type SetCommitStatusResult = 'set' | 'already-running';

/**
 * GitLab commit statuses are idempotent by (sha, name) while the new state can
 * be applied: posting the same name+sha combination updates the existing
 * status rather than creating a duplicate. A repeated `running` state is the
 * exception because GitLab has no running -> running transition. This means we
 * don't need to track a status ID like GitHub.
 *
 * The status appears in the MR pipeline widget and can be configured as
 * a required external approval in merge request approval rules.
 *
 * `ref` names the ref whose pipeline carries the status. Without it GitLab
 * resolves the ref from an existing pipeline for the commit or from the first
 * branch that contains it, so a commit that is also reachable from a protected
 * default branch can route the status to that protected pipeline, where the
 * Developer-role project token is refused (403). Callers use
 * `resolveGitLabCommitStatusRef` so the status names the merge request's head
 * pipeline and stays on the pipeline the merge request displays.
 */
export async function setCommitStatus(
  accessToken: string,
  projectId: string | number,
  sha: string,
  state: GitLabCommitStatusState,
  options: {
    targetUrl?: string;
    description?: string;
    ref?: string;
  } = {},
  instanceUrl: string = DEFAULT_GITLAB_URL
): Promise<SetCommitStatusResult> {
  const encodedSha = encodeGitLabCommitSha(sha);
  if (!encodedSha) {
    throw new Error('Invalid GitLab commit SHA');
  }

  const encodedProjectId =
    typeof projectId === 'string' ? encodeURIComponent(projectId) : projectId;
  const requestPath = `/api/v4/projects/${encodedProjectId}/statuses/${encodedSha}`;
  const ref = options.ref?.trim();

  const response = await fetchGitLab(buildGitLabUrl(instanceUrl, requestPath), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      state,
      name: 'kilo/code-review',
      ...(ref ? { ref } : {}),
      ...(options.targetUrl ? { target_url: options.targetUrl } : {}),
      ...(options.description ? { description: options.description } : {}),
    }),
  });

  if (!response.ok) {
    if (state === 'running' && response.status === 400) {
      const body = await response.text().catch(() => '');
      const gitlabMessage = readGitLabErrorMessage(body);
      // GitLab resolves the second 'running' post to the external status that
      // is already running, then refuses the transition. The visible status is
      // already what the caller asked for, so the duplicate is accepted.
      if (GITLAB_RUNNING_TRANSITION_ERROR.test(gitlabMessage ?? body)) {
        logExceptInTest('[setCommitStatus] Commit status already running', {
          projectId,
          sha: sha.substring(0, 8),
          state,
        });
        return 'already-running';
      }
    }

    // The response body belongs to the provider and can carry anything a
    // self-managed instance or an intermediate proxy chooses to return, so it
    // never reaches a log line or an error. The status, the request and a
    // locally derived reason are the whole diagnostic.
    const reason = gitLabCommitStatusFailureReason(response.status);
    logExceptInTest('[setCommitStatus] Failed to set commit status', {
      status: response.status,
      reason,
      projectId,
      sha: sha.substring(0, 8),
      state,
    });

    if (response.status === 403) {
      throw new GitLabCommitStatusPermissionError(
        projectId,
        sha,
        state,
        requestPath,
        reason,
        response.status
      );
    }

    throw new Error(
      `GitLab set commit status failed: POST ${requestPath} returned ${response.status}`
    );
  }

  logExceptInTest('[setCommitStatus] Set commit status', {
    projectId,
    sha: sha.substring(0, 8),
    state,
    description: options.description,
  });

  return 'set';
}
