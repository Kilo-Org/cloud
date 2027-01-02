import { MANAGER_LOGIN_PATH, ManagerLoginResponseSchema } from '@kilocode/sts-contracts';
import { fetchWithTimeout } from '@kilocode/worker-utils';
import { z } from 'zod';
import type { ManagerLoginJwtResult } from '../dos/UtsManagerAuthDO';
import { readBoundedText } from '../request-body';
import { IDENTITY_STORE_FOLDER, RotationSecretNameSchema, type ManagerConfig } from './config';

/** One manager request; the rotation job retries on its next run, so a call never waits long. */
const MANAGER_FETCH_TIMEOUT_MS = 10_000;

/** A login access token is reused until this long before it expires (it lives 10 minutes). */
const TOKEN_EXPIRY_MARGIN_MS = 60_000;

/**
 * https://infisical.com/docs/api-reference/endpoints/secrets/create: the created secret, or, when
 * a change policy covers the folder, the approval request that waits for a secret admin.
 */
const CreateResponseSchema = z.union([
  z.object({ secret: z.object({ id: z.string().min(1) }) }),
  z.object({ approval: z.record(z.string(), z.unknown()) }),
]);

export type ManagerFailure =
  /** A timeout, a transport failure, 429 or 5xx: the next run tries again. */
  | {
      status: 'unreachable';
      detail: string;
      retryAfterMs: number | null;
      /** The manager may have applied the create POST before the answer was lost. */
      mayHaveMutated?: true;
    }
  /** A refused login, a missing permission or a malformed answer: a configuration error. */
  | { status: 'refused'; detail: string; mayHaveMutated?: true };

export type SecretWrite = { status: 'created' } | { status: 'approval_pending' } | ManagerFailure;

export type SecretDescription = { status: 'present' } | { status: 'missing' } | ManagerFailure;

class ManagerError extends Error {
  constructor(readonly failure: ManagerFailure) {
    super(failure.detail);
    this.name = 'ManagerError';
  }
}

function retryAfterMs(response: Response): number | null {
  const seconds = Number(response.headers.get('retry-after'));
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null;
}

/** Cancels an unread body so its timeout timer clears and the connection is released. */
async function cancelBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

/** A timeout or transport failure, preserving whether the request timed out. */
function transportError(error: unknown, action?: 'login' | 'create'): ManagerError {
  const timedOut =
    (error instanceof Error || error instanceof DOMException) && error.name === 'TimeoutError';
  const source = action === undefined ? 'manager' : `manager ${action}`;
  return new ManagerError({
    status: 'unreachable',
    detail: timedOut ? `${source} request timed out` : `${source} request failed`,
    retryAfterMs: null,
    ...(action === 'create' ? { mayHaveMutated: true as const } : {}),
  });
}

/**
 * A manager JSON answer read to a byte cap, so a faulty upstream cannot exhaust the isolate.
 * A read error after a 2xx means the manager may already have mutated state, so it is
 * `unreachable`, never a configuration refusal. An oversized body or valid JSON that fails
 * the caller's schema stays `null` for the caller to refuse.
 */
async function boundedJson(response: Response, action: 'login' | 'create'): Promise<unknown> {
  let text: string | null;
  try {
    text = await readBoundedText(response.body, 64 * 1024);
  } catch (error) {
    throw transportError(error, action);
  }
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    throw new ManagerError({
      status: 'unreachable',
      detail: `manager ${action} response truncated`,
      retryAfterMs: null,
      ...(action === 'create' ? { mayHaveMutated: true as const } : {}),
    });
  }
}

/** Status-only detail: no body is kept, because a body can echo request data. */
function failureFor(response: Response, action: string): ManagerError {
  const detail = `manager ${action} failed with status ${response.status}`;
  if (response.status === 429 || response.status >= 500) {
    return new ManagerError({
      status: 'unreachable',
      detail,
      retryAfterMs: response.status === 429 ? retryAfterMs(response) : null,
      ...(action === 'create' && response.status >= 500 ? { mayHaveMutated: true as const } : {}),
    });
  }
  return new ManagerError({ status: 'refused', detail });
}

/**
 * The rotation job's client for the secrets manager (design 5.2). It logs in as
 * `uts-rotation-<environment>` with Infisical JWT Auth, using a login JWT from the manager login
 * key object. It creates and describes secrets without reading their values. Values and access
 * tokens stay inside this instance and are never logged.
 */
export class ManagerClient {
  #token: { value: string; expiresAt: number } | null = null;
  #pendingLogin: Promise<string> | null = null;

  constructor(
    private readonly config: ManagerConfig,
    private readonly signLoginJwt: () => Promise<ManagerLoginJwtResult>,
    // Called as a method, the platform `fetch` would receive this instance as `this`, which
    // workerd refuses ("Illegal invocation"); the arrow keeps the global receiver.
    private readonly fetcher: typeof fetch = (input, init) => fetch(input, init)
  ) {}

  /** Creates `name` in `/admin/identity-store`; under the folder's change policy it waits for approval. */
  async createIdentityStoreSecret(name: string, value: string): Promise<SecretWrite> {
    const secretName = RotationSecretNameSchema.parse(name);
    return await this.#guard(async () => {
      const token = await this.#login();
      // https://infisical.com/docs/api-reference/endpoints/secrets/create
      const response = await this.#fetch(
        `${this.config.baseUrl}/api/v4/secrets/${secretName}`,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            projectId: this.config.projectId,
            environment: this.config.environmentSlug,
            secretPath: IDENTITY_STORE_FOLDER,
            secretValue: value,
            type: 'shared',
          }),
        },
        'create'
      );
      this.#dropTokenOnAuthFailure(response);
      if (!response.ok) {
        await cancelBody(response);
        throw failureFor(response, 'create');
      }
      const parsed = CreateResponseSchema.safeParse(await boundedJson(response, 'create'));
      if (!parsed.success) {
        return {
          status: 'refused',
          detail: 'manager create response did not match',
          mayHaveMutated: true as const,
        };
      }
      return 'secret' in parsed.data ? { status: 'created' } : { status: 'approval_pending' };
    });
  }

  /** Whether `name` exists in `/admin/identity-store`, without its value (`describeSecret`). */
  async describeIdentityStoreSecret(name: string): Promise<SecretDescription> {
    const secretName = RotationSecretNameSchema.parse(name);
    return await this.#guard(async () => {
      const token = await this.#login();
      // https://infisical.com/docs/api-reference/endpoints/secrets/read
      const url = new URL(`${this.config.baseUrl}/api/v4/secrets/${secretName}`);
      url.searchParams.set('projectId', this.config.projectId);
      url.searchParams.set('environment', this.config.environmentSlug);
      url.searchParams.set('secretPath', IDENTITY_STORE_FOLDER);
      url.searchParams.set('viewSecretValue', 'false');
      url.searchParams.set('expandSecretReferences', 'false');
      url.searchParams.set('includeImports', 'false');
      const response = await this.#fetch(url, {
        headers: { authorization: `Bearer ${token}` },
      });
      this.#dropTokenOnAuthFailure(response);
      // The describe answer is its status alone: cancel the unread body on every path so
      // the fetch timeout clears instead of pinning for the full bound.
      if (response.status === 404) {
        await cancelBody(response);
        return { status: 'missing' };
      }
      if (!response.ok) {
        await cancelBody(response);
        throw failureFor(response, 'describe');
      }
      await cancelBody(response);
      return { status: 'present' };
    });
  }

  async #guard<Result>(work: () => Promise<Result>): Promise<Result | ManagerFailure> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof ManagerError) return error.failure;
      throw error;
    }
  }

  #dropTokenOnAuthFailure(response: Response): void {
    // A revoked or expired token must not be reused on the next call.
    if (response.status === 401 || response.status === 403) this.#token = null;
  }

  async #fetch(
    input: URL | string,
    init: RequestInit,
    action?: 'login' | 'create'
  ): Promise<Response> {
    try {
      // Workerd rejects the error redirect mode ("Invalid redirect value") before sending. `manual` is
      // the strongest mode it has: a redirect arrives as a 3xx answer, which every caller refuses as
      // a failure, so the Bearer token is never sent on to the redirect's target. The timeout
      // timer is clearable and stays armed until the caller reads or cancels the body.
      return await fetchWithTimeout(
        this.fetcher,
        input,
        { ...init, redirect: 'manual' },
        MANAGER_FETCH_TIMEOUT_MS
      );
    } catch (error) {
      throw transportError(error, action);
    }
  }

  /** Reuses a live access token; concurrent logins share one request. */
  #login(): Promise<string> {
    const cached = this.#token;
    if (cached !== null && cached.expiresAt - TOKEN_EXPIRY_MARGIN_MS > Date.now()) {
      return Promise.resolve(cached.value);
    }
    if (this.#pendingLogin !== null) return this.#pendingLogin;
    const pending = this.#performLogin().finally(() => {
      this.#pendingLogin = null;
    });
    this.#pendingLogin = pending;
    return pending;
  }

  async #performLogin(): Promise<string> {
    let signed: ManagerLoginJwtResult;
    try {
      signed = await this.signLoginJwt();
    } catch {
      throw new ManagerError({
        status: 'unreachable',
        detail: 'login JWT could not be signed',
        retryAfterMs: null,
      });
    }
    if (signed.status === 'unavailable') {
      throw new ManagerError({
        status: 'unreachable',
        detail: 'login key object unavailable',
        retryAfterMs: null,
      });
    }
    if (signed.status === 'misconfigured' || signed.status === 'refused') {
      throw new ManagerError({ status: 'refused', detail: 'login key object refused its name' });
    }
    // https://infisical.com/docs/api-reference/endpoints/jwt-auth/login
    const response = await this.#fetch(
      `${this.config.baseUrl}${MANAGER_LOGIN_PATH}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ identityId: this.config.identityId, jwt: signed.jwt }),
      },
      'login'
    );
    if (!response.ok) {
      await cancelBody(response);
      throw failureFor(response, 'login');
    }
    const parsed = ManagerLoginResponseSchema.safeParse(await boundedJson(response, 'login'));
    if (!parsed.success) {
      throw new ManagerError({ status: 'refused', detail: 'manager login response did not match' });
    }
    this.#token = {
      value: parsed.data.accessToken,
      expiresAt: Date.now() + parsed.data.expiresIn * 1000,
    };
    return parsed.data.accessToken;
  }
}

/** The secret a rotation request writes: the login's name and the request time in UTC (design 5.2). */
export function rotationSecretName(login: string, date: Date): string {
  const stamp = date.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '_');
  return RotationSecretNameSchema.parse(`${login}_${stamp}`);
}
