import { CONTROL_LOG_ARCHIVE_NAME } from '../../../src/shared/control-diagnostics.js';

export const SANDBOX_TRANSFER_DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_ATTEMPTS = 3;
const DEFAULT_BASE_DELAY_MS = 250;
const DEFAULT_MAX_DELAY_MS = 4_000;
const RETRYABLE_STATUS_CODES = new Set([429]);
const NO_BODY_STATUS_CODES = new Set([204, 205, 304]);
const REQUEST_GRANT_RETRY_DELAY_MS = 30_000;
const MIN_RENEWAL_DELAY_MS = 1_000;
const SHORT_RENEWAL_BACKOFF_BASE_MS = 1_000;
const SHORT_RENEWAL_BACKOFF_MAX_MS = 30_000;
const MAX_SHORT_RENEWAL_BACKOFF_EXPONENT = 30;
const CANCELLED = Symbol('sandbox-transfer-cancelled');
type Cancelled = typeof CANCELLED;

export type SandboxTransferGrant = {
  grant: string;
  expiresAt: number;
};

export type SandboxTransferBody = BodyInit | (() => BodyInit | Promise<BodyInit>);

export type SandboxTransferPutInput = {
  body: SandboxTransferBody;
  contentLength?: number;
  contentType?: string;
  sha256?: string;
  headers?: Record<string, string>;
  signal?: AbortSignal;
};

export type SandboxTransferDeleteInput = {
  headers?: Record<string, string>;
  signal?: AbortSignal;
};

export type SandboxTransferUnavailableReason = 'timeout' | 'network' | 'aborted';

export type SandboxTransferResult =
  | { status: 'ok'; statusCode: number; body?: unknown }
  | { status: 'rejected'; statusCode: number; body?: unknown; grant?: string }
  | { status: 'unavailable'; statusCode?: number; reason: SandboxTransferUnavailableReason };

export type SandboxTransferClientOptions = {
  /** Base URL the route paths are appended to. */
  baseUrl: string;
  /**
   * Launch-time grant. Omit it when the launch identity may not match this
   * process; the first request then waits for `renewGrant`.
   */
  grant?: string;
  /** Expiry of the launch-time grant, parsed from its JWT when omitted. */
  expiresAt?: number;
  /** Renewal callback; only called while `setConnected(true)`. */
  renewGrant?: () => Promise<SandboxTransferGrant>;
  /**
   * Launch-time route and grant used when the current grant is absent and
   * renewal is unavailable, for example while connecting or against a Worker
   * that predates `transferGrants`.
   */
  fallback?: { baseUrl: string; grant: string };
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  timeoutMs?: number;
  attempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  now?: () => number;
  setTimeout?: typeof setTimeout;
  clearTimeout?: typeof clearTimeout;
  log?: (message: string) => void;
};

export type SandboxTransferClient = {
  put(path: string, input: SandboxTransferPutInput): Promise<SandboxTransferResult>;
  delete(path: string, input?: SandboxTransferDeleteInput): Promise<SandboxTransferResult>;
  setConnected(connected: boolean): void;
  currentGrant(): SandboxTransferGrant | undefined;
  stop(): void;
};

export function sandboxTransferPath(prefix: string | undefined, name: string): string {
  const cleanPrefix = (prefix ?? '').replace(/^\/+|\/+$/g, '');
  return cleanPrefix === '' ? name : `${cleanPrefix}/${name}`;
}

export function sandboxTransferArchivePath(prefix: string | undefined): string {
  return sandboxTransferPath(prefix, CONTROL_LOG_ARCHIVE_NAME);
}

function grantExpiryFromToken(grant: string): number | undefined {
  const parts = grant.split('.');
  if (parts.length !== 3) return undefined;
  try {
    const payload: unknown = JSON.parse(Buffer.from(parts[1] ?? '', 'base64url').toString('utf8'));
    if (typeof payload !== 'object' || payload === null) return undefined;
    const exp = (payload as { exp?: unknown }).exp;
    return typeof exp === 'number' && Number.isFinite(exp) ? exp * 1000 : undefined;
  } catch {
    return undefined;
  }
}

function reusableBody(body: SandboxTransferBody): boolean {
  return typeof body === 'function' || !(body instanceof ReadableStream);
}

function requestHeaders(
  grant: string,
  input: {
    contentType?: string;
    contentLength?: number;
    sha256?: string;
    headers?: Record<string, string>;
  }
): Record<string, string> {
  const headers: Record<string, string> = { ...input.headers, Authorization: `Bearer ${grant}` };
  if (input.contentType !== undefined) headers['Content-Type'] = input.contentType;
  if (input.contentLength !== undefined) headers['Content-Length'] = String(input.contentLength);
  if (input.sha256 !== undefined) headers['X-Content-SHA256'] = input.sha256;
  return headers;
}

async function cancelBody(response: Response | undefined): Promise<void> {
  try {
    await response?.body?.cancel();
  } catch {
    // Cancellation is best effort; the response may already be disturbed or closed.
  }
}

async function responseBody(
  response: Response,
  onReader?: (reader: ReadableStreamDefaultReader<Uint8Array> | undefined) => void
): Promise<unknown> {
  if (NO_BODY_STATUS_CODES.has(response.status)) {
    await cancelBody(response);
    return undefined;
  }
  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.includes('application/json')) {
    await cancelBody(response);
    return undefined;
  }
  const body = response.body;
  if (body === null) return await response.json();
  const reader = body.getReader();
  onReader?.(reader);
  try {
    const decoder = new TextDecoder();
    let text = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value !== undefined) text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return JSON.parse(text);
  } catch (error) {
    try {
      await reader.cancel();
    } catch {
      // Cancellation is best effort; the stream may already be errored or closed.
    }
    throw error;
  } finally {
    onReader?.(undefined);
    try {
      reader.releaseLock();
    } catch {
      // The reader may already be released.
    }
  }
}

export function createSandboxTransferClient(
  options: SandboxTransferClientOptions
): SandboxTransferClient {
  const fetchImpl = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? SANDBOX_TRANSFER_DEFAULT_TIMEOUT_MS;
  const attempts = Math.max(1, options.attempts ?? DEFAULT_ATTEMPTS);
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
  const sleepOption = options.sleep;
  const random = options.random ?? Math.random;
  const now = options.now ?? Date.now;
  const setTimer = options.setTimeout ?? setTimeout;
  const clearTimer = options.clearTimeout ?? clearTimeout;
  const log = options.log ?? ((): void => undefined);
  const base = options.baseUrl.replace(/\/+$/, '');
  const fallback =
    options.fallback === undefined
      ? undefined
      : {
          baseUrl: options.fallback.baseUrl.replace(/\/+$/, ''),
          grant: options.fallback.grant,
        };

  let current: SandboxTransferGrant | undefined =
    options.grant === undefined
      ? undefined
      : {
          grant: options.grant,
          expiresAt: options.expiresAt ?? grantExpiryFromToken(options.grant) ?? now(),
        };
  let connected = false;
  let stopped = false;
  const stopController = new AbortController();
  let renewalTimer: ReturnType<typeof setTimeout> | undefined;
  let renewing: Promise<boolean> | undefined;
  let shortRenewalBackoff = 0;

  function isAborted(signal: AbortSignal | undefined): boolean {
    return stopped || stopController.signal.aborted || signal?.aborted === true;
  }

  function cancellable<T>(
    work: () => Promise<T>,
    signal: AbortSignal | undefined
  ): Promise<T | Cancelled> {
    return new Promise((resolve, reject) => {
      if (isAborted(signal)) {
        resolve(CANCELLED);
        return;
      }
      let settled = false;
      const cleanup = (): void => {
        signal?.removeEventListener('abort', onAbort);
        stopController.signal.removeEventListener('abort', onAbort);
      };
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(CANCELLED);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      stopController.signal.addEventListener('abort', onAbort, { once: true });
      let pending: Promise<T>;
      try {
        pending = work();
      } catch (error) {
        settled = true;
        cleanup();
        reject(error);
        return;
      }
      pending.then(
        value => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(value);
        },
        error => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        }
      );
    });
  }

  function waitBackoff(ms: number, signal: AbortSignal | undefined): Promise<boolean> {
    if (sleepOption !== undefined) {
      return cancellable(() => sleepOption(ms), signal).then(result => result !== CANCELLED);
    }
    return new Promise(resolve => {
      if (isAborted(signal)) {
        resolve(false);
        return;
      }
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = (): void => {
        signal?.removeEventListener('abort', onAbort);
        stopController.signal.removeEventListener('abort', onAbort);
      };
      const finish = (completed: boolean): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) {
          clearTimer(timer);
          timer = undefined;
        }
        cleanup();
        resolve(completed);
      };
      const onAbort = (): void => finish(false);
      signal?.addEventListener('abort', onAbort, { once: true });
      stopController.signal.addEventListener('abort', onAbort, { once: true });
      timer = setTimer(() => finish(true), ms);
    });
  }

  function clearRenewalTimer(): void {
    if (renewalTimer !== undefined) {
      clearTimer(renewalTimer);
      renewalTimer = undefined;
    }
  }

  function shortRenewalBackoffDelay(): number {
    const exponent = Math.max(
      0,
      Math.min(MAX_SHORT_RENEWAL_BACKOFF_EXPONENT, shortRenewalBackoff - 1)
    );
    const baseDelay = Math.min(
      SHORT_RENEWAL_BACKOFF_MAX_MS,
      SHORT_RENEWAL_BACKOFF_BASE_MS * 2 ** exponent
    );
    return baseDelay + Math.floor(random() * SHORT_RENEWAL_BACKOFF_BASE_MS);
  }

  function scheduleRenewalAfterDelay(delay: number): void {
    renewalTimer = setTimer(() => {
      renewalTimer = undefined;
      void renew().then(renewed => {
        if (!renewed && connected) scheduleRenewalRetry();
      });
    }, delay);
    renewalTimer.unref?.();
  }

  function scheduleRenewal(source: 'connect' | 'renew'): void {
    clearRenewalTimer();
    if (stopped || !connected || options.renewGrant === undefined || renewing !== undefined) return;
    const activeGrant = current;
    if (activeGrant === undefined) {
      if (source === 'connect') {
        void renew().then(renewed => {
          if (!renewed && connected) scheduleRenewalRetry();
        });
        return;
      }
      shortRenewalBackoff = Math.min(shortRenewalBackoff + 1, MAX_SHORT_RENEWAL_BACKOFF_EXPONENT);
      scheduleRenewalAfterDelay(shortRenewalBackoffDelay());
      return;
    }
    const remaining = activeGrant.expiresAt - now();
    const halfLife = Math.floor(remaining / 2);
    const healthy = Number.isFinite(remaining) && remaining > 0 && halfLife >= MIN_RENEWAL_DELAY_MS;
    if (healthy) {
      shortRenewalBackoff = 0;
      scheduleRenewalAfterDelay(halfLife);
      return;
    }
    if (source === 'connect' && shortRenewalBackoff === 0 && remaining <= 0) {
      void renew().then(renewed => {
        if (!renewed && connected) scheduleRenewalRetry();
      });
      return;
    }
    if (source === 'renew' || shortRenewalBackoff === 0) {
      shortRenewalBackoff = Math.min(shortRenewalBackoff + 1, MAX_SHORT_RENEWAL_BACKOFF_EXPONENT);
    }
    scheduleRenewalAfterDelay(shortRenewalBackoffDelay());
  }

  function scheduleRenewalRetry(): void {
    clearRenewalTimer();
    if (stopped || !connected || options.renewGrant === undefined) return;
    renewalTimer = setTimer(() => {
      renewalTimer = undefined;
      void renew().then(renewed => {
        if (!renewed && connected) scheduleRenewalRetry();
      });
    }, REQUEST_GRANT_RETRY_DELAY_MS);
    renewalTimer.unref?.();
  }

  function renew(): Promise<boolean> {
    if (stopped || !connected || options.renewGrant === undefined) return Promise.resolve(false);
    if (renewing !== undefined) return renewing;
    let pending: Promise<SandboxTransferGrant>;
    try {
      pending = options.renewGrant();
    } catch (error) {
      log(
        `sandbox transfer grant renewal failed: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
      return Promise.resolve(false);
    }
    let renewed = false;
    renewing = pending
      .then(
        next => {
          current = next;
          renewed = true;
          return true;
        },
        error => {
          log(
            `sandbox transfer grant renewal failed: ${
              error instanceof Error ? error.message : String(error)
            }`
          );
          return false;
        }
      )
      .finally(() => {
        renewing = undefined;
        if (renewed) scheduleRenewal('renew');
      });
    return renewing;
  }

  async function sendAttempt(
    method: 'PUT' | 'DELETE',
    url: string,
    headers: Record<string, string>,
    body: BodyInit | undefined,
    signal: AbortSignal | undefined
  ): Promise<{ result: SandboxTransferResult; hadResponse: boolean }> {
    if (isAborted(signal)) {
      return { result: { status: 'unavailable', reason: 'aborted' }, hadResponse: false };
    }
    const controller = new AbortController();
    let timedOut = false;
    let activeResponse: Response | undefined;
    let activeReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let rejectInterrupted: ((error: Error) => void) | undefined;
    const interruption = new Promise<never>((_resolve, reject) => {
      rejectInterrupted = reject;
    });
    const cancelActive = (): void => {
      const reader = activeReader;
      activeReader = undefined;
      if (reader !== undefined) {
        void reader.cancel().catch(() => undefined);
      }
      void cancelBody(activeResponse);
    };
    const onAbort = (): void => {
      controller.abort();
      cancelActive();
      rejectInterrupted?.(new Error('Control transfer request aborted'));
    };
    const onTimeout = (): void => {
      timedOut = true;
      controller.abort();
      cancelActive();
      rejectInterrupted?.(new Error('Control transfer request timed out'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    stopController.signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimer(onTimeout, timeoutMs);
    if (isAborted(signal)) onAbort();
    const attemptPromise = (async () => {
      if (isAborted(signal) || controller.signal.aborted) {
        throw new Error('Control transfer request interrupted');
      }
      const response = await fetchImpl(url, {
        method,
        headers,
        ...(body === undefined ? {} : { body }),
        redirect: 'error',
        signal: controller.signal,
      });
      activeResponse = response;
      if (controller.signal.aborted) {
        await cancelBody(response);
        throw new Error('Control transfer request interrupted');
      }
      let parsed: unknown;
      try {
        parsed = await responseBody(response, reader => {
          activeReader = reader;
        });
      } catch (error) {
        if (!response.ok && !controller.signal.aborted && !isAborted(signal) && !timedOut) {
          await cancelBody(response);
          return { response, parsed: undefined };
        }
        throw error;
      }
      return { response, parsed };
    })();
    try {
      const { response, parsed } = await Promise.race([attemptPromise, interruption]);
      const result: SandboxTransferResult = response.ok
        ? {
            status: 'ok',
            statusCode: response.status,
            ...(parsed === undefined ? {} : { body: parsed }),
          }
        : {
            status: 'rejected',
            statusCode: response.status,
            ...(parsed === undefined ? {} : { body: parsed }),
          };
      return { result, hadResponse: true };
    } catch {
      cancelActive();
      return {
        result: {
          status: 'unavailable',
          reason: isAborted(signal) ? 'aborted' : timedOut ? 'timeout' : 'network',
        },
        hadResponse: false,
      };
    } finally {
      clearTimer(timer);
      signal?.removeEventListener('abort', onAbort);
      stopController.signal.removeEventListener('abort', onAbort);
    }
  }

  async function request(
    method: 'PUT' | 'DELETE',
    path: string,
    input: {
      body?: SandboxTransferBody;
      contentLength?: number;
      contentType?: string;
      sha256?: string;
      headers?: Record<string, string>;
      signal?: AbortSignal;
    }
  ): Promise<SandboxTransferResult> {
    const requestPath = path.replace(/^\/+/, '');
    let attemptsUsed = 0;
    let renewed = false;
    let skipBackoff = false;
    while (true) {
      if (isAborted(input.signal)) return { status: 'unavailable', reason: 'aborted' };
      let activeGrant: { grant: string } | undefined = current;
      let requestBase = base;
      if (activeGrant === undefined) {
        if (connected && options.renewGrant !== undefined) {
          const renewResult = await cancellable(() => renew(), input.signal);
          if (renewResult === CANCELLED) {
            return { status: 'unavailable', reason: 'aborted' };
          }
          if (renewResult) activeGrant = current;
        }
        if (activeGrant === undefined) {
          if (isAborted(input.signal)) {
            return { status: 'unavailable', reason: 'aborted' };
          }
          if (fallback !== undefined) {
            activeGrant = fallback;
            requestBase = fallback.baseUrl;
          }
        }
        if (activeGrant === undefined) {
          return { status: 'unavailable', reason: 'network' };
        }
      }
      if (attemptsUsed > 0 && !skipBackoff) {
        const slept = await waitBackoff(backoff(attemptsUsed), input.signal);
        if (!slept) return { status: 'unavailable', reason: 'aborted' };
      }
      skipBackoff = false;
      if (isAborted(input.signal)) return { status: 'unavailable', reason: 'aborted' };
      attemptsUsed += 1;
      let body: BodyInit | undefined;
      try {
        if (input.body === undefined) {
          body = undefined;
        } else if (typeof input.body === 'function') {
          const factory = input.body;
          const produced = await cancellable(async () => factory(), input.signal);
          if (produced === CANCELLED) {
            return { status: 'unavailable', reason: 'aborted' };
          }
          body = produced;
        } else {
          body = input.body;
        }
      } catch {
        return {
          status: 'unavailable',
          reason: isAborted(input.signal) ? 'aborted' : 'network',
        };
      }
      const attempt = await sendAttempt(
        method,
        `${requestBase}/${requestPath}`,
        requestHeaders(activeGrant.grant, input),
        body,
        input.signal
      );
      const result = attempt.result;
      if (
        result.status === 'rejected' &&
        result.statusCode === 401 &&
        !renewed &&
        connected &&
        options.renewGrant !== undefined &&
        reusableBody(input.body ?? '')
      ) {
        if (isAborted(input.signal)) {
          return { status: 'unavailable', reason: 'aborted' };
        }
        renewed = true;
        const renewResult = await cancellable(() => renew(), input.signal);
        if (renewResult === CANCELLED) {
          return { status: 'unavailable', reason: 'aborted' };
        }
        if (renewResult) {
          skipBackoff = true;
          continue;
        }
      }
      if (result.status === 'rejected') {
        const retryable = RETRYABLE_STATUS_CODES.has(result.statusCode) || result.statusCode >= 500;
        if (retryable && attemptsUsed < attempts && reusableBody(input.body ?? '')) continue;
      }
      if (result.status === 'unavailable' && result.reason === 'network') {
        if (attemptsUsed < attempts && reusableBody(input.body ?? '')) continue;
      }
      return result.status === 'rejected' ? { ...result, grant: activeGrant.grant } : result;
    }

    function backoff(used: number): number {
      const baseDelay = Math.min(maxDelayMs, baseDelayMs * 2 ** Math.max(0, used - 1));
      return baseDelay + Math.floor(random() * Math.max(1, baseDelayMs));
    }
  }

  return {
    put(path, input) {
      return request('PUT', path, input);
    },
    delete(path, input = {}) {
      return request('DELETE', path, input);
    },
    setConnected(next) {
      if (next) {
        if (connected) return;
        connected = true;
        scheduleRenewal('connect');
      } else {
        connected = false;
        clearRenewalTimer();
      }
    },
    currentGrant() {
      return current;
    },
    stop() {
      stopped = true;
      if (!stopController.signal.aborted) stopController.abort();
      clearRenewalTimer();
    },
  };
}
