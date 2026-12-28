import { createHash } from 'node:crypto';
import type { SmokeActorKey, SmokeScope } from './types';

export type SmokeFetchInit = {
  method: string;
  headers: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
};

export type SmokeFetch = (url: string, init: SmokeFetchInit) => Promise<Response>;

export type SmokeRetryMetrics = { retries: number };

export class SmokeHttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string) {
    super(`HTTP ${status} (${code})`);
    this.name = 'SmokeHttpError';
    this.status = status;
    this.code = code;
  }
}

export type SmokeRequestInfo = {
  method: string;
  pathname: string;
  scopeHeader: 'omitted' | 'sent';
  organizationIdSent: string | null;
  idempotencyKeySent: boolean;
};

export type SmokeResponse<T> = {
  status: number;
  headers: Headers;
  body: T;
  retries: number;
};

export type SmokeRequestOptions = {
  method?: 'GET' | 'POST' | 'PATCH' | 'HEAD';
  body?: unknown;
  idempotencyKey?: string;
  query?: Record<string, string | number | boolean | undefined | null>;
  expectedStatus?: number | readonly number[];
  responseType?: 'json' | 'text' | 'bytes' | 'empty';
  headers?: Record<string, string>;
  retry?: boolean;
  omitAuthorization?: boolean;
};

export type SmokeClient = {
  readonly actorKey: SmokeActorKey;
  readonly scope: SmokeScope;
  readonly token: string | null;
  readonly baseUrl: string;
  request<T = unknown>(path: string, options?: SmokeRequestOptions): Promise<SmokeResponse<T>>;
  requestRaw<T = unknown>(
    path: string,
    options: SmokeRequestOptions & { headers: Record<string, string> }
  ): Promise<SmokeResponse<T>>;
  getRequests(): SmokeRequestInfo[];
  resetRequests(): void;
};

function defaultFetch(url: string, init: SmokeFetchInit): Promise<Response> {
  return fetch(url, init);
}

function buildQuery(query: SmokeRequestOptions['query']): string {
  if (!query) return '';
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue;
    params.append(key, String(value));
  }
  const serialized = params.toString();
  return serialized ? `?${serialized}` : '';
}

function expectedStatusList(
  expected: number | readonly number[] | undefined
): readonly number[] | null {
  if (expected === undefined) return null;
  return Array.isArray(expected) ? expected : [expected as number];
}

function isExpectedStatus(status: number, expected: readonly number[] | null): boolean {
  if (expected === null) return status >= 200 && status < 300;
  return expected.includes(status);
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

async function readErrorCode(response: Response): Promise<string> {
  try {
    const text = await response.text();
    if (!text) return 'unexpected_status';
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && 'error' in parsed) {
      const error = (parsed as { error?: unknown }).error;
      if (typeof error === 'string' && /^[a-z0-9_]+$/.test(error)) return error;
    }
    return 'unexpected_status';
  } catch {
    return 'unexpected_status';
  }
}

async function parseResponseBody<T>(
  response: Response,
  responseType: NonNullable<SmokeRequestOptions['responseType']>,
  status: number
): Promise<T> {
  if (responseType === 'empty') {
    await response.arrayBuffer();
    return null as T;
  }
  if (responseType === 'text') {
    return (await response.text()) as T;
  }
  if (responseType === 'bytes') {
    return Buffer.from(await response.arrayBuffer()) as T;
  }
  const text = await response.text();
  if (!text) return null as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new SmokeHttpError(status, 'invalid_json');
  }
}

export function createSmokeClient(options: {
  baseUrl: string;
  token: string | null;
  actorKey: SmokeActorKey;
  scope: SmokeScope;
  fetchImpl?: SmokeFetch;
  maxRetries?: number;
  metrics?: SmokeRetryMetrics;
  retryDelayMs?: number;
  onRequest?: (info: SmokeRequestInfo) => void;
}): SmokeClient {
  const fetchImpl = options.fetchImpl ?? defaultFetch;
  const maxRetries = options.maxRetries ?? 1;
  const retryDelayMs = options.retryDelayMs ?? 100;
  const requests: SmokeRequestInfo[] = [];

  async function execute<T>(
    path: string,
    requestOptions: SmokeRequestOptions,
    rawHeaders: Record<string, string>,
    scopeHeader: 'omitted' | 'sent'
  ): Promise<SmokeResponse<T>> {
    if (!path.startsWith('/')) {
      throw new Error('Smoke client paths must start with /');
    }
    const method = requestOptions.method ?? 'GET';
    const responseType = requestOptions.responseType ?? (method === 'HEAD' ? 'empty' : 'json');
    const expected = expectedStatusList(requestOptions.expectedStatus);
    const retryAllowed =
      requestOptions.retry ??
      (method === 'GET' || method === 'HEAD' || !!requestOptions.idempotencyKey);
    const url = `${options.baseUrl}${path}${buildQuery(requestOptions.query)}`;
    const headers: Record<string, string> = { ...rawHeaders };
    if (options.token && !requestOptions.omitAuthorization && !('authorization' in headers)) {
      headers.authorization = `Bearer ${options.token}`;
    }
    const info: SmokeRequestInfo = {
      method,
      pathname: path,
      scopeHeader,
      organizationIdSent:
        scopeHeader === 'sent' && options.scope.kind === 'organization'
          ? options.scope.organizationId
          : null,
      idempotencyKeySent: !!requestOptions.idempotencyKey,
    };
    requests.push(info);
    options.onRequest?.(info);

    let attempt = 0;
    let retries = 0;
    for (;;) {
      attempt += 1;
      let response: Response;
      try {
        response = await fetchImpl(url, {
          method,
          headers,
          ...(requestOptions.body !== undefined
            ? { body: JSON.stringify(requestOptions.body) }
            : {}),
        });
      } catch (error) {
        if (retryAllowed && attempt <= maxRetries) {
          retries += 1;
          if (options.metrics) options.metrics.retries += 1;
          if (retryDelayMs > 0) await new Promise(resolve => setTimeout(resolve, retryDelayMs));
          continue;
        }
        throw new Error(
          `Network request failed (${error instanceof Error ? error.name : 'unknown'})`
        );
      }

      if (isExpectedStatus(response.status, expected)) {
        const body = await parseResponseBody<T>(response, responseType, response.status);
        return { status: response.status, headers: response.headers, body, retries };
      }
      if (retryAllowed && attempt <= maxRetries && isRetryableStatus(response.status)) {
        await response.body?.cancel().catch(() => undefined);
        retries += 1;
        if (options.metrics) options.metrics.retries += 1;
        if (retryDelayMs > 0) await new Promise(resolve => setTimeout(resolve, retryDelayMs));
        continue;
      }
      throw new SmokeHttpError(response.status, await readErrorCode(response));
    }
  }

  function baseHeaders(extraHeaders: Record<string, string> | undefined): Record<string, string> {
    const headers: Record<string, string> = {};
    if (options.token) headers.authorization = `Bearer ${options.token}`;
    if (extraHeaders) Object.assign(headers, extraHeaders);
    return headers;
  }

  function scopedHeaders(
    path: string,
    requestOptions: SmokeRequestOptions
  ): { headers: Record<string, string>; scopeHeader: 'omitted' | 'sent' } {
    const headers = baseHeaders(requestOptions.headers);
    if (requestOptions.body !== undefined) headers['content-type'] = 'application/json';
    if (requestOptions.idempotencyKey) headers['idempotency-key'] = requestOptions.idempotencyKey;
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === 'x-kiloCode-organizationid'.toLowerCase()) delete headers[key];
    }
    if (options.scope.kind === 'organization') {
      headers['X-KiloCode-OrganizationId'] = options.scope.organizationId;
      return { headers, scopeHeader: 'sent' };
    }
    return { headers, scopeHeader: 'omitted' };
  }

  return {
    actorKey: options.actorKey,
    scope: options.scope,
    token: options.token,
    baseUrl: options.baseUrl,
    request<T = unknown>(path: string, requestOptions: SmokeRequestOptions = {}) {
      const { headers, scopeHeader } = scopedHeaders(path, requestOptions);
      return execute<T>(path, requestOptions, headers, scopeHeader);
    },
    requestRaw<T = unknown>(
      path: string,
      requestOptions: SmokeRequestOptions & { headers: Record<string, string> }
    ) {
      const headers = { ...requestOptions.headers };
      if (options.token && !requestOptions.omitAuthorization && !('authorization' in headers)) {
        headers.authorization = `Bearer ${options.token}`;
      }
      const hasScopeHeader = Object.keys(headers).some(
        key => key.toLowerCase() === 'x-kilocode-organizationid'
      );
      const scopeHeader = hasScopeHeader ? 'sent' : 'omitted';
      return execute<T>(path, requestOptions, headers, scopeHeader);
    },
    getRequests() {
      return [...requests];
    },
    resetRequests() {
      requests.length = 0;
    },
  };
}

export type SmokeContentComparison = {
  matched: boolean;
  expectedBytes: number;
  actualBytes: number;
  expectedSha256: string;
  actualSha256: string;
};

function toBuffer(value: string | Uint8Array): Buffer {
  return typeof value === 'string' ? Buffer.from(value, 'utf8') : Buffer.from(value);
}

function sha256(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

export function compareSmokeContent(
  expected: string | Uint8Array,
  actual: string | Uint8Array
): SmokeContentComparison {
  const expectedBuffer = toBuffer(expected);
  const actualBuffer = toBuffer(actual);
  return {
    matched: expectedBuffer.equals(actualBuffer),
    expectedBytes: expectedBuffer.length,
    actualBytes: actualBuffer.length,
    expectedSha256: sha256(expectedBuffer),
    actualSha256: sha256(actualBuffer),
  };
}

export function smokeIdempotencyKey(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}`;
}
