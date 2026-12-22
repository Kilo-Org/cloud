import 'server-only';

import { z } from 'zod';
import { toUnenrolledGitTokenPath } from '@kilocode/worker-utils/git-token-assertion';
import { GIT_TOKEN_SERVICE_API_URL } from '@kilocode/web-shared/lib/config.server';
import { gitTokenServiceAuth } from '../git-token-service-auth';
import {
  gitLabForgeBearer,
  type GitLabCredentialActor,
  type GitLabForgeGrantBearer,
} from './forge-grant';

export type { GitLabCredentialActor };

const GITLAB_CREDENTIAL_RESPONSE_MAX_BYTES = 16_384;
const GITLAB_CREDENTIAL_REQUEST_TIMEOUT_MS = 30_000;
// Read-only credential fetches retry only on transient unavailability so a brief
// broker or token-mint blip recovers within the request without waiting for a manual retry.
const GITLAB_CREDENTIAL_RETRY_DELAYS_MS = [150, 300] as const;
// Cap Retry-After honored within a single request; longer rate-limit windows fail fast so
// callers do not stall or hammer inside an active limit window.
const GITLAB_CREDENTIAL_MAX_RETRY_AFTER_MS = 2_000;

function parseRetryAfterMs(header: string | null, nowMs = Date.now()): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) ? seconds * 1_000 : null;
  }
  const parsedDate = Date.parse(trimmed);
  if (!Number.isFinite(parsedDate)) return null;
  return Math.max(0, parsedDate - nowMs);
}

function isRetryableFetchError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return false;
  if (error instanceof DOMException) {
    return error.name === 'TimeoutError';
  }
  // Inspect error and cause chain for deterministic setup/redirect failures from `redirect: 'error'`
  // or invalid URLs so misconfigured endpoints fail immediately instead of retrying.
  let current: unknown = error;
  for (let depth = 0; depth < 3 && current !== undefined && current !== null; depth++) {
    if (typeof current === 'object') {
      const record = current as { message?: unknown; code?: unknown; cause?: unknown };
      if (typeof record.message === 'string' && /redirect/i.test(record.message)) {
        return false;
      }
      if (
        record.code === 'ERR_INVALID_URL' ||
        record.code === 'ERR_INVALID_ARG_TYPE' ||
        record.code === 'ERR_INVALID_ARG_VALUE'
      ) {
        return false;
      }
      current = record.cause;
    } else {
      break;
    }
  }
  return true;
}

function waitForRetry(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const onAbort = () => {
    clearTimeout(timer);
    resolve(false);
  };
  const timer = setTimeout(() => {
    signal?.removeEventListener('abort', onAbort);
    resolve(true);
  }, ms);
  signal?.addEventListener('abort', onAbort, { once: true });
  return promise;
}

export const GitLabCredentialSelectorSchema = z.discriminatedUnion('credential', [
  z
    .object({
      credential: z.literal('integration'),
      integrationId: z.uuid(),
    })
    .strict(),
  z
    .object({
      credential: z.literal('project-exact'),
      integrationId: z.uuid(),
      projectId: z.string().regex(/^[1-9][0-9]*$/),
    })
    .strict(),
]);

export const GitLabCredentialBrokerResultSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('available'),
      token: z.string().min(1).max(10_000),
      instanceUrl: z.url().max(2048),
      glabIsOAuth2: z.boolean(),
      // The exact credential the broker released, for a project-exact read.
      credentialId: z.uuid().optional(),
      credentialVersion: z.number().int().positive().optional(),
    })
    .strict(),
  z.object({ status: z.literal('invalid_request') }).strict(),
  z.object({ status: z.literal('not_connected') }).strict(),
  z.object({ status: z.literal('reconnect_required') }).strict(),
  z.object({ status: z.literal('temporarily_unavailable') }).strict(),
]);

export type GitLabCredentialSelector = z.infer<typeof GitLabCredentialSelectorSchema>;
export type GitLabCredentialBrokerResult = z.infer<typeof GitLabCredentialBrokerResultSchema>;

async function readBoundedJson(response: Response): Promise<unknown> {
  if (!response.body) throw new Error('invalid_response');
  const contentType = response.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase();
  if (contentType !== 'application/json') throw new Error('invalid_response');
  const contentLength = response.headers.get('Content-Length');
  if (
    contentLength &&
    (!/^[0-9]+$/.test(contentLength) ||
      Number(contentLength) > GITLAB_CREDENTIAL_RESPONSE_MAX_BYTES)
  ) {
    throw new Error('invalid_response');
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (!(chunk.value instanceof Uint8Array)) throw new Error('invalid_response');
      totalBytes += chunk.value.byteLength;
      if (totalBytes > GITLAB_CREDENTIAL_RESPONSE_MAX_BYTES) {
        try {
          await reader.cancel();
        } catch {
          // The response remains rejected when cancellation itself fails.
        }
        throw new Error('invalid_response');
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
}

async function fetchGitLabCredentialOnce(
  actor: GitLabCredentialActor,
  selector: GitLabCredentialSelector,
  purpose: 'runtime' | 'enrollment',
  signal?: AbortSignal,
  resolvedBearer?: GitLabForgeGrantBearer
): Promise<{ result: GitLabCredentialBrokerResult; retryable: boolean; retryDelayMs?: number }> {
  const path = '/internal/gitlab/credentials';
  const body = JSON.stringify(selector);

  let response: Response;
  let utsBearer: string | undefined;
  let unenrolledFallback = false;
  const enrollment = purpose === 'enrollment';
  try {
    let sender = actor;
    if (purpose === 'runtime' && selector.credential === 'project-exact') {
      const bearer =
        resolvedBearer ??
        (await gitLabForgeBearer(actor, selector.integrationId, selector.projectId));
      if (bearer.kind === 'refused') {
        return { result: { status: 'reconnect_required' }, retryable: false };
      }
      if (bearer.kind === 'unavailable') {
        return { result: { status: 'temporarily_unavailable' }, retryable: true };
      }
      // An unenrolled connection keeps the caller as the sender and sends no UTS bearer, so the
      // call rides the Web STS caller token plus the Ed25519 web user assertion. The header lets
      // the receiver fence that fallback; an older receiver ignores it.
      if (bearer.kind === 'token') {
        sender = bearer.actor;
        utsBearer = bearer.token;
      } else {
        unenrolledFallback = true;
      }
    }
    let headers: Record<string, string>;
    try {
      ({ headers } = await gitTokenServiceAuth(
        path,
        sender.userId,
        sender.organizationId,
        body,
        utsBearer,
        { unenrolledFallback, enrollment }
      ));
    } catch {
      return { result: { status: 'temporarily_unavailable' }, retryable: false };
    }
    response = await fetch(
      `${GIT_TOKEN_SERVICE_API_URL}${unenrolledFallback ? toUnenrolledGitTokenPath(path) : path}`,
      {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          ...headers,
          'Content-Type': 'application/json',
          // Older receivers omit the identity fields; ask for them so the caller can bind the
          // exact released credential.
          'x-kilo-include-credential-identity': '1',
        },
        body,
        redirect: 'error',
        signal:
          signal === undefined
            ? AbortSignal.timeout(GITLAB_CREDENTIAL_REQUEST_TIMEOUT_MS)
            : AbortSignal.any([AbortSignal.timeout(GITLAB_CREDENTIAL_REQUEST_TIMEOUT_MS), signal]),
      }
    );
  } catch (error) {
    return {
      result: { status: 'temporarily_unavailable' },
      retryable: isRetryableFetchError(error, signal),
    };
  }
  // A refused workflow token (revoked grant, wrong tenant, project or account) is final.
  if (utsBearer !== undefined && (response.status === 401 || response.status === 403)) {
    return { result: { status: 'reconnect_required' }, retryable: false };
  }
  // An older worker answers the prefixed fallback route with 404 before admitting or dispatching.
  // Only 429 and 5xx indicate transient upstream unavailability worth retrying; when Retry-After
  // is present, honor it up to the request-budget cap and fail fast if it exceeds the cap.
  if (!response.ok || response.redirected) {
    if (response.redirected || (response.status !== 429 && response.status < 500)) {
      return { result: { status: 'temporarily_unavailable' }, retryable: false };
    }
    const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
    if (retryAfterMs !== null && retryAfterMs > GITLAB_CREDENTIAL_MAX_RETRY_AFTER_MS) {
      return { result: { status: 'temporarily_unavailable' }, retryable: false };
    }
    return {
      result: { status: 'temporarily_unavailable' },
      retryable: true,
      retryDelayMs: retryAfterMs ?? undefined,
    };
  }

  try {
    const parsedResult = GitLabCredentialBrokerResultSchema.safeParse(
      await readBoundedJson(response)
    );
    if (!parsedResult.success) {
      return { result: { status: 'temporarily_unavailable' }, retryable: false };
    }
    return {
      result: parsedResult.data,
      retryable: parsedResult.data.status === 'temporarily_unavailable',
    };
  } catch {
    return { result: { status: 'temporarily_unavailable' }, retryable: false };
  }
}

export async function fetchGitLabCredential(
  actor: GitLabCredentialActor,
  selector: GitLabCredentialSelector,
  purpose: 'runtime' | 'enrollment' = 'runtime',
  signal?: AbortSignal,
  resolvedBearer?: GitLabForgeGrantBearer
): Promise<GitLabCredentialBrokerResult> {
  const parsedSelector = GitLabCredentialSelectorSchema.safeParse(selector);
  if (!parsedSelector.success) return { status: 'invalid_request' };
  if (!GIT_TOKEN_SERVICE_API_URL) return { status: 'temporarily_unavailable' };

  for (let attempt = 0; ; attempt++) {
    const { result, retryable, retryDelayMs } = await fetchGitLabCredentialOnce(
      actor,
      parsedSelector.data,
      purpose,
      signal,
      resolvedBearer
    );
    if (!retryable || attempt >= GITLAB_CREDENTIAL_RETRY_DELAYS_MS.length) {
      return result;
    }
    const delayMs =
      retryDelayMs !== undefined
        ? Math.max(GITLAB_CREDENTIAL_RETRY_DELAYS_MS[attempt], retryDelayMs)
        : GITLAB_CREDENTIAL_RETRY_DELAYS_MS[attempt];
    const waited = await waitForRetry(delayMs, signal);
    if (!waited) return result;
  }
}
