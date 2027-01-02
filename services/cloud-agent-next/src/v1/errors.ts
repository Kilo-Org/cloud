import type { z } from 'zod';
import { readBoundedStream } from '@kilocode/worker-utils/bounded-stream-reader';

/**
 * The public `/v1` error envelope. Every refusal has one stable `code`, a `retryable` flag that
 * says whether the same request may succeed later, and optional `details` that never carry
 * credentials, prompts or internal identifiers.
 */
export type V1ErrorKind =
  | 'InvalidRequest'
  | 'Unauthorized'
  | 'PaymentRequired'
  | 'Forbidden'
  | 'NotFound'
  | 'Conflict'
  | 'PayloadTooLarge'
  | 'RateLimited'
  | 'Unavailable'
  | 'ClientClosed'
  | 'Internal';

const KIND_BY_STATUS: Readonly<Record<number, V1ErrorKind>> = {
  400: 'InvalidRequest',
  401: 'Unauthorized',
  402: 'PaymentRequired',
  403: 'Forbidden',
  404: 'NotFound',
  409: 'Conflict',
  413: 'PayloadTooLarge',
  429: 'RateLimited',
  499: 'ClientClosed',
  503: 'Unavailable',
  500: 'Internal',
};

const RETRYABLE_BY_STATUS: Readonly<Record<number, boolean>> = {
  429: true,
  503: true,
};

/** The spec requires `Retry-After` on every 429 and 503; a caller's own value wins. */
const DEFAULT_RETRY_AFTER_BY_STATUS: Readonly<Record<number, number>> = {
  429: 2,
  503: 2,
};

export type V1ErrorOptions = {
  retryable?: boolean;
  retryAfterSeconds?: number;
  details?: Record<string, unknown>;
  /** The exact RFC 6750 challenge produced by the auth gate, when there is one. */
  wwwAuthenticate?: string;
};

export function v1Error(
  status: number,
  code: string,
  message: string,
  options: V1ErrorOptions = {}
): Response {
  const headers = new Headers({ 'cache-control': 'no-store' });
  const retryAfter = options.retryAfterSeconds ?? DEFAULT_RETRY_AFTER_BY_STATUS[status];
  if (retryAfter !== undefined) headers.set('retry-after', String(retryAfter));
  const wwwAuthenticate =
    options.wwwAuthenticate ??
    (status === 401
      ? 'Bearer error="invalid_token"'
      : status === 403 && code === 'insufficient_scope'
        ? 'Bearer error="insufficient_scope"'
        : undefined);
  if (wwwAuthenticate !== undefined) headers.set('www-authenticate', wwwAuthenticate);
  return Response.json(
    {
      error: {
        kind: KIND_BY_STATUS[status] ?? 'Internal',
        code,
        message,
        retryable: options.retryable ?? RETRYABLE_BY_STATUS[status] ?? false,
        details: options.details ?? null,
      },
    },
    { status, headers }
  );
}

/** A failure a handler throws; the route answers it with the public envelope and logs it once. */
export class V1Failure extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly options: V1ErrorOptions = {}
  ) {
    super(message);
    this.name = 'V1Failure';
  }

  response(): Response {
    return v1Error(this.status, this.code, this.message, this.options);
  }
}

export const unauthorized = (
  message = 'Authentication is required',
  options: V1ErrorOptions = {}
) => new V1Failure(401, 'unauthorized', message, options);

export const forbidden = (code: string, message: string) => new V1Failure(403, code, message);

export const notFound = (message = 'Not found') => new V1Failure(404, 'not_found', message);

export const conflict = (code: string, message: string) => new V1Failure(409, code, message);

export const invalid = (code: string, message: string, details?: Record<string, unknown>) =>
  new V1Failure(400, code, message, details === undefined ? {} : { details });

/** A credential check that could not run, such as an unreachable revocation feed or secret. */
export const authenticationUnavailable = (retryAfterSeconds?: number) =>
  unavailable('authentication_unavailable', 'Authentication is unavailable', retryAfterSeconds);

export const unavailable = (code: string, message: string, retryAfterSeconds?: number) =>
  new V1Failure(503, code, message, {
    retryable: true,
    ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
  });

/** A JSON body read with a byte bound; a larger body is `413`, not an unbounded read. */
export async function readJsonBody(request: Request, limitBytes: number): Promise<unknown> {
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > limitBytes) {
    throw new V1Failure(413, 'payload_too_large', 'The request body is too large');
  }
  if (request.body === null) return undefined;
  const read = await readBoundedStream(request.body, limitBytes);
  if (!read.ok) {
    throw new V1Failure(413, 'payload_too_large', 'The request body is too large');
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(read.bytes);
    if (text.trim() === '') return undefined;
    return JSON.parse(text);
  } catch {
    throw invalid('invalid_json', 'The request body is not JSON');
  }
}

/** A strict schema parse: an unknown field or a bad value is always `400 invalid_request`. */
export function parseBody<Schema extends z.ZodType>(
  schema: Schema,
  value: unknown
): z.output<Schema> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw invalid('invalid_request', 'The request body does not match the schema', {
      issues: parsed.error.issues.slice(0, 8).map(issue => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    });
  }
  return parsed.data;
}

export function parseQuery<Schema extends z.ZodType>(schema: Schema, url: URL): z.output<Schema> {
  const entries: Record<string, string> = {};
  for (const [key, value] of url.searchParams) {
    if (Object.hasOwn(entries, key)) {
      throw invalid('invalid_request', `The query parameter ${key} appears twice`);
    }
    entries[key] = value;
  }
  return parseBody(schema, entries);
}
