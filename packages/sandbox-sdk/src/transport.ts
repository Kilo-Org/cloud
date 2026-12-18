import type { z } from 'zod';
import { endpointUrl, type Endpoint, type Query } from './endpoints.js';
import {
  errorEnvelope,
  type ClientOptions,
  type RequestOptions,
  type SandboxV1Scope,
  type WebSocketLike,
} from './types.js';

const kinds: Readonly<Record<number, string>> = {
  400: 'InvalidRequest',
  401: 'Unauthorized',
  402: 'PaymentRequired',
  403: 'Forbidden',
  404: 'NotFound',
  409: 'Conflict',
  413: 'PayloadTooLarge',
  429: 'RateLimited',
  500: 'Internal',
  502: 'Unavailable',
  503: 'Unavailable',
  504: 'Unavailable',
};

export class SandboxError extends Error {
  constructor(
    message: string,
    readonly kind: string,
    readonly code: string,
    readonly status: number | null = null,
    readonly retryable = false,
    readonly details: Record<string, unknown> | null = null,
    readonly retryAfterMs?: number
  ) {
    super(message);
    this.name = 'SandboxError';
  }
}

export function invalidResponse(message: string): SandboxError {
  return new SandboxError(message, 'ProtocolError', 'invalid_response');
}

export function parseResponse<Schema extends z.ZodType>(
  schema: Schema,
  data: unknown
): z.output<Schema> {
  const result = schema.safeParse(data);
  if (!result.success) throw invalidResponse('The sandbox API returned an unexpected response.');
  return result.data;
}

function invalidOption(message: string): never {
  throw new SandboxError(message, 'InvalidRequest', 'invalid_option');
}

export function abortable<T>(signal: AbortSignal, action: () => T | Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    const clean = () => signal.removeEventListener('abort', abort);
    Promise.resolve()
      .then(() => {
        signal.throwIfAborted();
        return action();
      })
      .then(
        value => {
          clean();
          resolve(value);
        },
        (error: unknown) => {
          clean();
          reject(error);
        }
      );
  });
}

export type Operation = {
  signal: AbortSignal;
  run<T>(action: () => T | Promise<T>): Promise<T>;
  sleep(ms: number): Promise<void>;
  dispose(): void;
};

function delay(signal: AbortSignal, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return abortable(
    signal,
    () =>
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, Math.min(ms, 2_147_483_647));
      })
  ).finally(() => clearTimeout(timer));
}

export function operation(options: RequestOptions = {}, defaultTimeoutMs = 120_000): Operation {
  const timeout = options.timeoutMs ?? defaultTimeoutMs;
  if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 2_147_483_647) {
    invalidOption('timeoutMs must be between 1 and 2147483647.');
  }
  // A regular timer keeps the deadline active in Node even when a custom token resolver hangs.
  const controller = new AbortController();
  const timeoutError = new SandboxError(
    'The sandbox operation timed out.',
    'Timeout',
    'deadline_exceeded'
  );
  const deadline = setTimeout(() => controller.abort(timeoutError), timeout);
  const caller = options.signal;
  const cancel = () => controller.abort(caller?.reason);
  if (caller?.aborted) cancel();
  else caller?.addEventListener('abort', cancel, { once: true });
  const active = controller.signal;

  return {
    signal: active,
    run: action => abortable(active, action),
    sleep: ms => delay(active, ms),
    dispose() {
      clearTimeout(deadline);
      caller?.removeEventListener('abort', cancel);
    },
  };
}

/** Creates a branch that is aborted with the parent or independently through `dispose()`. */
export function childOperation(parent: Operation): Operation {
  const controller = new AbortController();
  const cancel = () => controller.abort(parent.signal.reason);
  if (parent.signal.aborted) cancel();
  else parent.signal.addEventListener('abort', cancel, { once: true });
  const active = controller.signal;
  return {
    signal: active,
    run: action => abortable(active, action),
    sleep: ms => delay(active, ms),
    dispose() {
      parent.signal.removeEventListener('abort', cancel);
      controller.abort();
    },
  };
}

export async function within<T>(
  options: RequestOptions,
  action: (op: Operation) => Promise<T>,
  defaultTimeoutMs?: number
): Promise<T> {
  const op = operation(options, defaultTimeoutMs);
  try {
    return await action(op);
  } finally {
    op.dispose();
  }
}

export const maxJsonBytes = 16 * 1024 * 1024;

function bodyTooLarge(): never {
  throw new SandboxError(
    'The body exceeds the size limit.',
    'PayloadTooLarge',
    'payload_too_large'
  );
}

export async function readBytes(
  op: Operation,
  body: ReadableStream<Uint8Array> | null,
  limit: number
): Promise<Uint8Array<ArrayBuffer>> {
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  let completed = false;
  try {
    return await op.run(async () => {
      for (;;) {
        const part = await reader.read();
        op.signal.throwIfAborted();
        if (part.done) {
          completed = true;
          break;
        }
        bytes += part.value.byteLength;
        if (bytes > limit) bodyTooLarge();
        chunks.push(part.value);
      }
      if (chunks.length === 0) return new Uint8Array(0);
      if (chunks.length === 1) {
        const only = chunks[0];
        const buffer = only.buffer;
        if (
          buffer instanceof ArrayBuffer &&
          only.byteOffset === 0 &&
          only.byteLength === buffer.byteLength
        ) {
          return new Uint8Array(buffer);
        }
      }
      const result = new Uint8Array(bytes);
      let offset = 0;
      for (const chunk of chunks) {
        result.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return result;
    });
  } finally {
    if (!completed) void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export async function bufferBody(
  op: Operation,
  body: ReadableStream<Uint8Array> | null,
  limit: number
): Promise<Blob> {
  if (!body) return new Blob();
  return new Blob([await readBytes(op, body, limit)]);
}

export async function readText(
  op: Operation,
  body: ReadableStream<Uint8Array> | null,
  limit: number
): Promise<string> {
  if (!body) return '';
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const parts: string[] = [];
  let bytes = 0;
  let completed = false;
  try {
    return await op.run(async () => {
      for (;;) {
        const part = await reader.read();
        op.signal.throwIfAborted();
        if (part.done) {
          completed = true;
          break;
        }
        bytes += part.value.byteLength;
        if (bytes > limit) bodyTooLarge();
        parts.push(decoder.decode(part.value, { stream: true }));
      }
      parts.push(decoder.decode());
      return parts.join('');
    });
  } finally {
    if (!completed) void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export function pollInterval(value = 1_000): number {
  if (!Number.isFinite(value) || value <= 0) invalidOption('pollIntervalMs must be positive.');
  return value;
}

function apiOrigin(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    invalidOption('Use a valid sandbox API origin.');
  }
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !['/', '/v1', '/v1/'].includes(url.pathname) ||
    (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
  ) {
    invalidOption('Use an HTTPS origin or a loopback HTTP origin.');
  }
  return url.origin;
}

const defaultUrl = 'https://cloud-agent.kiloapps.ai';

type WireRequest = {
  params?: Record<string, string>;
  query?: Query;
  json?: unknown;
  raw?: string | Blob | ArrayBuffer | Uint8Array<ArrayBuffer>;
  idempotencyKey?: string;
  scope?: SandboxV1Scope;
  accept?: string;
  acceptsDeferred?: boolean;
};

function retryDelay(header: string | null): number | undefined {
  if (header === null) return undefined;
  if (/^\d+$/.test(header)) return Number(header) * 1_000;
  const when = Date.parse(header);
  if (Number.isFinite(when)) return Math.max(0, when - Date.now());
}

async function httpError(response: Response, op: Operation): Promise<SandboxError> {
  let value: unknown;
  try {
    value = JSON.parse(await readText(op, response.body, maxJsonBytes));
  } catch {
    op.signal.throwIfAborted();
  }
  const parsed = errorEnvelope.safeParse(value);
  const retryAfterMs = retryDelay(response.headers.get('retry-after'));
  if (parsed.success) {
    const { message, kind, code, retryable, details } = parsed.data.error;
    return new SandboxError(
      message,
      kind,
      code,
      response.status,
      retryable,
      details ?? null,
      retryAfterMs
    );
  }
  const status = response.status;
  const retryable = status === 429 || status === 502 || status === 503 || status === 504;
  return new SandboxError(
    `Sandbox API returned HTTP ${status}.`,
    kinds[status] ?? 'HttpError',
    'http_error',
    status,
    retryable,
    null,
    retryAfterMs
  );
}

export function isWakeRefusal(error: SandboxError): boolean {
  return (
    error.details?.dispatched !== true &&
    ((error.status === 409 && error.code === 'sandbox_not_running') ||
      (error.status === 503 && error.code === 'sandbox_starting'))
  );
}

export function validateInput<Schema extends z.ZodType>(
  schema: Schema,
  value: z.input<Schema>
): z.output<Schema> {
  const result = schema.safeParse(value);
  if (!result.success) {
    const location = result.error.issues[0]?.path.map(String).join('.');
    invalidOption(location ? `Invalid value for ${location}.` : 'Invalid request input.');
  }
  return result.data;
}

export function createTransport(options: ClientOptions) {
  const origin = apiOrigin(options.url ?? globalThis.process?.env?.KILO_SANDBOX_URL ?? defaultUrl);
  const http = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const credential = options.token;
  const organizationId = options.organizationId;
  const openSocket =
    options.webSocket ??
    ((url: string, headers: Record<string, string>): WebSocketLike => {
      // Node 22+, Bun and Deno accept headers in the second argument; a browser does not.
      const Socket = globalThis.WebSocket as unknown as new (
        url: string,
        init: { headers: Record<string, string> }
      ) => WebSocketLike;
      return new Socket(url, { headers });
    });

  async function credentialHeaders(
    op: Operation,
    route: Endpoint,
    scopePreference: SandboxV1Scope | undefined
  ): Promise<Record<string, string>> {
    const preferred = scopePreference ?? options.scope;
    const scope =
      preferred !== undefined && route.scopes.includes(preferred) ? preferred : route.scopes[0];
    const token =
      typeof credential === 'string' ? credential : await op.run(() => credential(scope));
    if (!token.trim())
      throw new SandboxError('A sandbox credential is required.', 'Unauthorized', 'missing_token');
    return {
      authorization: `Bearer ${token}`,
      ...(organizationId ? { 'x-kilocode-organizationid': organizationId } : {}),
    };
  }

  async function send<T>(
    op: Operation,
    route: Endpoint,
    args: WireRequest,
    read: (response: Response) => T | Promise<T>
  ): Promise<T> {
    const url = endpointUrl(origin, route, args.params, args.query);
    const headers = new Headers({
      accept: args.accept ?? 'application/json',
      ...(await credentialHeaders(op, route, args.scope)),
    });
    if (args.idempotencyKey !== undefined) {
      if (
        !route.idempotency ||
        !/^[ -~]{1,255}$/.test(args.idempotencyKey) ||
        args.idempotencyKey.trim() !== args.idempotencyKey
      ) {
        invalidOption(
          'Use a printable Idempotency-Key of up to 255 characters without surrounding spaces.'
        );
      }
      headers.set('idempotency-key', args.idempotencyKey);
    }
    const body = args.raw ?? (args.json === undefined ? undefined : JSON.stringify(args.json));
    if (body !== undefined) {
      headers.set(
        'content-type',
        args.raw !== undefined ? 'application/octet-stream' : 'application/json'
      );
    }

    const safe = args.idempotencyKey !== undefined || route.method === 'GET';
    for (let attempt = 0; ; attempt++) {
      try {
        let response: Response;
        try {
          response = await op.run(() =>
            http(url, {
              method: route.method,
              headers,
              body,
              signal: op.signal,
              redirect: 'error',
            })
          );
        } catch {
          op.signal.throwIfAborted();
          throw new SandboxError(
            'Could not reach the sandbox API.',
            'Unavailable',
            'network_error',
            null,
            true
          );
        }
        if (!response.ok) throw await httpError(response, op);
        if (response.status === 202 && !args.acceptsDeferred) {
          void response.body?.cancel().catch(() => undefined);
          throw invalidResponse('The sandbox API deferred a data operation.');
        }
        return await read(response);
      } catch (error) {
        const retry =
          error instanceof SandboxError &&
          error.retryable &&
          !isWakeRefusal(error) &&
          (error.code === 'network_error' ||
            error.code === 'idempotency_in_progress' ||
            [429, 502, 503, 504].includes(error.status ?? 0));
        if (!safe || !retry || attempt >= 3) throw error;
        await op.sleep(error.retryAfterMs ?? 250 * (attempt + 1));
      }
    }
  }

  function request(op: Operation, route: Endpoint, args: WireRequest = {}): Promise<Response> {
    return send(op, route, args, response => response);
  }

  function json<Schema extends z.ZodType>(
    op: Operation,
    route: Endpoint,
    schema: Schema,
    args: WireRequest = {}
  ): Promise<z.output<Schema>> {
    return send(op, route, args, response => readJson(op, response, schema));
  }

  /** Opens a WebSocket to one route with the same credential headers as a request. */
  async function socket(
    op: Operation,
    route: Endpoint,
    args: Pick<WireRequest, 'params' | 'scope'> = {}
  ): Promise<WebSocketLike> {
    const url = endpointUrl(origin, route, args.params).toString().replace(/^http/, 'ws');
    const headers = await credentialHeaders(op, route, args.scope);
    try {
      return openSocket(url, headers);
    } catch {
      throw new SandboxError(
        'This runtime cannot open an authenticated WebSocket. Pass the webSocket client option.',
        'InvalidRequest',
        'websocket_unsupported'
      );
    }
  }

  return { request, json, socket };
}

async function readJson<Schema extends z.ZodType>(
  op: Operation,
  response: Response,
  schema: Schema
): Promise<z.output<Schema>> {
  if (response.status === 204) return parseResponse(schema, undefined);
  let text: string;
  try {
    text = await readText(op, response.body, maxJsonBytes);
  } catch (error) {
    op.signal.throwIfAborted();
    if (error instanceof SandboxError && error.code === 'payload_too_large') throw error;
    throw new SandboxError(
      'The sandbox API response body could not be read.',
      'Unavailable',
      'network_error',
      response.status,
      true
    );
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw invalidResponse('The sandbox API returned invalid JSON.');
  }
  return parseResponse(schema, data);
}

export type Transport = ReturnType<typeof createTransport>;
