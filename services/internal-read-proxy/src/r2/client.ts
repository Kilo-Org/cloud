import { Buffer } from 'node:buffer';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { withTimeoutSignal } from '@kilocode/worker-utils';
import {
  INTERNAL_READ_PROXY_R2_BUCKETS,
  INTERNAL_READ_PROXY_R2_DEFAULT_GET_LENGTH,
  INTERNAL_READ_PROXY_R2_DEFAULT_LIST_LIMIT,
  isInternalReadProxyR2RestrictedBucket,
  type InternalReadProxyR2Bucket,
  type InternalReadProxyR2GetRequest,
  type InternalReadProxyR2GetResult,
  type InternalReadProxyR2Grant,
  type InternalReadProxyR2HeadRequest,
  type InternalReadProxyR2HeadResult,
  type InternalReadProxyR2ListRequest,
  type InternalReadProxyR2ListResult,
  type InternalReadProxyServiceError,
} from '@kilocode/sts-contracts';
import { AwsClient } from 'aws4fetch';
import type { Env } from '../env';
import type { RouteConnectionRefusal } from '../routes';
import {
  UPSTREAM_UNAVAILABLE,
  mapUpstreamStatus,
  readBoundedResponse,
  readRequiredProxySecrets,
} from '../upstream';
import { parseR2ListXml } from './list-xml';

const ORIGINS = {
  default: 'https://e115e769bcdd4c3d66af59d3332cb394.r2.cloudflarestorage.com',
  eu: 'https://e115e769bcdd4c3d66af59d3332cb394.eu.r2.cloudflarestorage.com',
};
const MAX_UPSTREAM_TIMEOUT_MS = 15_000;
export const MAX_R2_LIST_BYTES = 2 * 1024 * 1024;
export const DEFAULT_R2_LIST_LIMIT = INTERNAL_READ_PROXY_R2_DEFAULT_LIST_LIMIT;
const DEFAULT_CONTENT_TYPE = 'application/octet-stream';
const RANGE_NOT_SATISFIABLE = {
  status: 'invalid_request',
  message: 'offset is outside the object',
} as const;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });

let cachedSigner: { accessKeyId: string; secretAccessKey: string; client: AwsClient } | undefined;

export function awsClientForCredentials(accessKeyId: string, secretAccessKey: string): AwsClient {
  if (
    cachedSigner?.accessKeyId === accessKeyId &&
    cachedSigner?.secretAccessKey === secretAccessKey
  ) {
    return cachedSigner.client;
  }
  const client = new AwsClient({
    accessKeyId,
    secretAccessKey,
    service: 's3',
    region: 'auto',
  });
  cachedSigner = { accessKeyId, secretAccessKey, client };
  return client;
}

function objectPath(key: string): string {
  return (
    '/' +
    key
      .split('/')
      .map(segment =>
        encodeURIComponent(segment).replace(
          /[!'()*]/g,
          char => '%' + char.charCodeAt(0).toString(16).toUpperCase()
        )
      )
      .join('/')
  );
}

function parseByteCount(value: string | null | undefined): number {
  if (value === undefined || value === null || !/^\d+$/.test(value)) return NaN;
  const count = Number(value);
  return Number.isSafeInteger(count) ? count : NaN;
}

function readError(
  kind: 'response_too_large' | 'timeout' | 'unavailable'
): InternalReadProxyServiceError {
  return kind === 'unavailable' ? UPSTREAM_UNAVAILABLE : { status: kind };
}

const PREFIX_NOT_ALLOWED: InternalReadProxyServiceError = {
  status: 'forbidden',
  reason: 'prefix_not_allowed',
};

/**
 * A key (or list prefix) is inside a token's grant for its bucket only when it starts with a
 * granted prefix; the whole-bucket prefix `''` admits every key. Ancestor prefixes fail this
 * test, so a scoped token can never list above its grant and leak sibling prefixes.
 */
export function isKeyAllowedByPrefixes(key: string, prefixes: readonly string[]): boolean {
  return prefixes.some(prefix => prefix === '' || key.startsWith(prefix));
}

export async function connectR2(
  env: Env,
  fetchImpl: typeof fetch,
  bucket: InternalReadProxyR2Bucket,
  allowedGrants: readonly InternalReadProxyR2Grant[] | undefined,
  ctx: SecretsExecutionContext
): Promise<R2Client | RouteConnectionRefusal> {
  // Restricted export/audit buckets are denied on the ordinary path even for a token minted
  // before their exclusion and even if a grant still names one. A token without grants
  // (absent binding) fails closed as an ungranted bucket.
  const grant = allowedGrants?.find(candidate => candidate.bucket === bucket);
  if (isInternalReadProxyR2RestrictedBucket(bucket) || grant === undefined) {
    return { status: 'forbidden', reason: 'bucket_not_allowed', target: bucket };
  }
  try {
    const [accessKey, secretKey] = await readRequiredProxySecrets(
      env,
      ['IRP_R2_ACCESS_KEY_ID', 'IRP_R2_SECRET_ACCESS_KEY'],
      ctx
    );
    if (accessKey === undefined || !accessKey.ok)
      return accessKey?.refusal ?? { status: 'not_configured' };
    if (secretKey === undefined || !secretKey.ok)
      return secretKey?.refusal ?? { status: 'not_configured' };
    return new R2Client(
      awsClientForCredentials(accessKey.value, secretKey.value),
      fetchImpl,
      `${ORIGINS[INTERNAL_READ_PROXY_R2_BUCKETS[bucket].jurisdiction]}/${bucket}`,
      grant.prefixes
    );
  } catch {
    return UPSTREAM_UNAVAILABLE;
  }
}

export class R2Client {
  constructor(
    private readonly signer: AwsClient,
    private readonly fetchImpl: typeof fetch,
    private readonly bucketUrl: string,
    private readonly allowedPrefixes: readonly string[]
  ) {}

  private async request<Result>(
    url: string | URL,
    method: 'GET' | 'HEAD',
    deadlineMs: number,
    read: (response: Response) => Promise<Result> | Result,
    range?: string
  ): Promise<Result | InternalReadProxyServiceError> {
    const timeoutMs = Math.min(MAX_UPSTREAM_TIMEOUT_MS, deadlineMs - Date.now() - 1);
    if (timeoutMs <= 0) return { status: 'timeout' };
    return await withTimeoutSignal(timeoutMs, signal =>
      this.requestWithSignal(url, method, deadlineMs, read, range, signal)
    );
  }

  private async requestWithSignal<Result>(
    url: string | URL,
    method: 'GET' | 'HEAD',
    deadlineMs: number,
    read: (response: Response) => Promise<Result> | Result,
    range: string | undefined,
    signal: AbortSignal
  ): Promise<Result | InternalReadProxyServiceError> {
    try {
      const signed = await this.signer.sign(url.toString(), {
        method,
        ...(range === undefined ? {} : { headers: { range, 'accept-encoding': 'identity' } }),
        redirect: 'manual',
        signal,
      });
      signal.throwIfAborted();
      const { fetchImpl } = this;
      const response = await fetchImpl(signed);
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        if (response.status !== 416 || range === undefined) {
          return mapUpstreamStatus(response.status, response.headers.get('retry-after'));
        }
      }
      const result = await read(response);
      return signal.aborted ? { status: 'timeout' } : result;
    } catch {
      return signal.aborted ? { status: 'timeout' } : UPSTREAM_UNAVAILABLE;
    }
  }

  async list(
    body: InternalReadProxyR2ListRequest,
    deadlineMs: number
  ): Promise<InternalReadProxyR2ListResult> {
    // Refuse before any upstream fetch: an absent or ancestor prefix would enumerate
    // siblings outside the grant.
    if (!isKeyAllowedByPrefixes(body.prefix ?? '', this.allowedPrefixes)) {
      return PREFIX_NOT_ALLOWED;
    }
    const start = Date.now();
    const url = new URL(this.bucketUrl);
    const limit = body.limit ?? INTERNAL_READ_PROXY_R2_DEFAULT_LIST_LIMIT;
    url.searchParams.set('list-type', '2');
    url.searchParams.set('max-keys', String(limit));
    if (body.prefix !== undefined) url.searchParams.set('prefix', body.prefix);
    if (body.delimiter !== undefined) url.searchParams.set('delimiter', body.delimiter);
    if (body.cursor !== undefined) url.searchParams.set('continuation-token', body.cursor);
    return await this.request(url, 'GET', deadlineMs, async response => {
      const read = await readBoundedResponse(response, MAX_R2_LIST_BYTES, deadlineMs);
      if (!read.ok) return readError(read.kind);
      const listing = parseR2ListXml(decoder.decode(read.bytes), limit);
      // Filter skew/evil upstream rows (and cursor replays) to the grant: the requested
      // prefix check alone cannot stop a continuation page from widening scope.
      return {
        status: 'ok' as const,
        bucket: body.bucket,
        objects: listing.objects.filter(object =>
          isKeyAllowedByPrefixes(object.key, this.allowedPrefixes)
        ),
        prefixes: listing.prefixes.filter(prefix =>
          isKeyAllowedByPrefixes(prefix, this.allowedPrefixes)
        ),
        nextCursor: listing.nextCursor,
        truncated: listing.truncated,
        durationMs: Date.now() - start,
      };
    });
  }

  async head(
    body: InternalReadProxyR2HeadRequest,
    deadlineMs: number
  ): Promise<InternalReadProxyR2HeadResult> {
    if (!isKeyAllowedByPrefixes(body.key, this.allowedPrefixes)) {
      return PREFIX_NOT_ALLOWED;
    }
    const start = Date.now();
    return await this.request(
      this.bucketUrl + objectPath(body.key),
      'HEAD',
      deadlineMs,
      response => {
        const size = parseByteCount(response.headers.get('content-length'));
        const etag = response.headers.get('etag');
        const uploaded = Date.parse(response.headers.get('last-modified') ?? '');
        if (!Number.isFinite(size) || !etag || !Number.isFinite(uploaded))
          return UPSTREAM_UNAVAILABLE;
        return {
          status: 'ok' as const,
          bucket: body.bucket,
          key: body.key,
          size,
          etag,
          uploaded: new Date(uploaded).toISOString(),
          contentType: response.headers.get('content-type') ?? DEFAULT_CONTENT_TYPE,
          durationMs: Date.now() - start,
        };
      }
    );
  }

  async get(
    body: InternalReadProxyR2GetRequest,
    deadlineMs: number
  ): Promise<InternalReadProxyR2GetResult> {
    if (!isKeyAllowedByPrefixes(body.key, this.allowedPrefixes)) {
      return PREFIX_NOT_ALLOWED;
    }
    const start = Date.now();
    const offset = body.offset ?? 0;
    const length = body.length ?? INTERNAL_READ_PROXY_R2_DEFAULT_GET_LENGTH;
    const inclusiveEnd = BigInt(offset) + BigInt(length) - 1n;
    const url = this.bucketUrl + objectPath(body.key);
    return await this.request(
      url,
      'GET',
      deadlineMs,
      async response => {
        if (response.status === 416) {
          if (offset !== 0) return RANGE_NOT_SATISFIABLE;
          const contentRange = response.headers.get('content-range');
          let contentType = DEFAULT_CONTENT_TYPE;
          if (contentRange === null) {
            const probe = await this.request(url, 'HEAD', deadlineMs, head =>
              head.status === 200 && head.headers.get('content-length') === '0'
                ? ({
                    empty: true,
                    contentType: head.headers.get('content-type') ?? DEFAULT_CONTENT_TYPE,
                  } as const)
                : ({ empty: false } as const)
            );
            if ('status' in probe) return probe;
            if (!probe.empty) return RANGE_NOT_SATISFIABLE;
            contentType = probe.contentType;
          } else if (!/^bytes\s+\*\/0$/i.test(contentRange)) {
            return RANGE_NOT_SATISFIABLE;
          }
          return {
            status: 'ok' as const,
            bucket: body.bucket,
            key: body.key,
            size: 0,
            offset,
            length: 0,
            contentType,
            bodyBase64: '',
            durationMs: Date.now() - start,
          };
        }
        const read = await readBoundedResponse(response, length + 1024, deadlineMs);
        if (!read.ok) return readError(read.kind);
        let bytes = read.bytes;
        let size = bytes.byteLength;
        if (response.status === 206) {
          const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(
            response.headers.get('content-range') ?? ''
          );
          const startByte = parseByteCount(range?.[1]);
          const endByte = parseByteCount(range?.[2]);
          size = parseByteCount(range?.[3]);
          if (
            startByte !== offset ||
            !Number.isFinite(size) ||
            size <= offset ||
            endByte !== offset + Math.min(length, size - offset) - 1 ||
            bytes.byteLength !== endByte - offset + 1
          ) {
            return UPSTREAM_UNAVAILABLE;
          }
        } else if (response.status === 200) {
          const responseLength = response.headers.get('content-length');
          if (responseLength !== null && parseByteCount(responseLength) !== size)
            return UPSTREAM_UNAVAILABLE;
          if (offset >= size && (offset !== 0 || size !== 0)) return RANGE_NOT_SATISFIABLE;
          bytes = bytes.subarray(offset, offset + length);
        } else {
          return UPSTREAM_UNAVAILABLE;
        }
        return {
          status: 'ok' as const,
          bucket: body.bucket,
          key: body.key,
          size,
          offset,
          length: bytes.byteLength,
          contentType: response.headers.get('content-type') ?? DEFAULT_CONTENT_TYPE,
          bodyBase64: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString(
            'base64'
          ),
          durationMs: Date.now() - start,
        };
      },
      `bytes=${offset}-${inclusiveEnd}`
    );
  }
}
