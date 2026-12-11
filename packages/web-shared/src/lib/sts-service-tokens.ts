import 'server-only';
import { waitUntil } from '@vercel/functions';
import {
  createHttpServiceTokens,
  ServiceTokenError,
  type ServiceTokenRequest,
  type ServiceTokens,
} from '@kilocode/service-token-client';
import { STS_ISSUERS, type StsEnvironment } from '@kilocode/sts-contracts';
import { STS_URL } from '@kilocode/web-shared/lib/config.server';
import { deploymentStsIdentity } from './sts-deployment-identity';
import { localStsIssuerOf } from './sts-deployment';

/**
 * The STS service tokens `apps/web` and `apps/ai-gateway` present to other Kilo services. One token
 * client per process and STS environment, so every sender of the process shares its held tokens,
 * its mint batching and its backoff. Its Vercel identity shares exchanged tokens across instances
 * through the Runtime Cache namespace the apps' other STS clients use. Import it only from a
 * sender's STS mode, so a deployment on its legacy credential never loads the client or the Vercel
 * OIDC exchange.
 */
const clients = new Map<string, ServiceTokens>();

function clientFor(issuer: string): ServiceTokens {
  const held = clients.get(issuer);
  if (held !== undefined) return held;
  const client = createHttpServiceTokens({
    stsUrl: issuer,
    getIdentityToken: deploymentStsIdentity(issuer),
  });
  clients.set(issuer, client);
  return client;
}

/**
 * Renewals and unanswered mints run on under the invocation's `waitUntil`, never inside the read
 * that started them; outside a Vercel request it is a no-op.
 */
const lifetime = { waitUntil: (promise: Promise<unknown>) => waitUntil(promise) };

/**
 * The token for `request` from `environment`'s STS issuer: from memory while the client holds one
 * with at least `HELD_TOKEN_MARGIN_SECONDS` left, otherwise one mint within the client's attempt
 * timeout and backoff. Rejects with `ServiceTokenError`, or the Vercel identity's error, when there
 * is none; neither carries a token.
 */
export function stsServiceToken(
  environment: StsEnvironment,
  request: ServiceTokenRequest
): Promise<string> {
  return clientFor(STS_ISSUERS[environment]).get(request, lifetime);
}

/**
 * The token for `request` from one explicit issuer: the loopback issuer a local run's `sts-local`
 * serves, which a local web build names in its own `STS_URL`.
 */
export function stsServiceTokenFrom(issuer: string, request: ServiceTokenRequest): Promise<string> {
  return clientFor(issuer).get(request, lifetime);
}

/**
 * The loopback STS a local run names in `STS_URL`; `null` when it names another issuer. Only
 * `LOCAL_STS_ISSUER` is served by `sts-local` and verified by the local receivers' identity
 * (`sts-local-identity.ts`), so no other loopback port is a usable issuer.
 */
export function localStsIssuer(): string | null {
  return localStsIssuerOf(STS_URL);
}

/** A `development` STS read without the loopback issuer its receiver verifies: never production. */
export class StsCallerConfigError extends Error {
  constructor() {
    super('Local STS callers require the loopback STS issuer named in STS_URL');
    this.name = 'StsCallerConfigError';
  }
}

/**
 * The token `request` presents from `environment`'s STS. A `development` caller mints only from the
 * loopback issuer its own `STS_URL` names, the one a local receiver verifies, and refuses when it
 * names none or another host: it never falls back to production STS.
 */
export async function stsCallerToken(
  environment: 'production' | 'development',
  request: ServiceTokenRequest
): Promise<string> {
  if (environment === 'production') return stsServiceToken('production', request);
  const issuer = localStsIssuer();
  if (issuer === null) throw new StsCallerConfigError();
  return stsServiceTokenFrom(issuer, request);
}

/** A token read that ran past its caller's `timeoutMs`; the mint itself runs on. */
export class StsTokenTimeoutError extends Error {
  override readonly name = 'TimeoutError';

  constructor() {
    super('The STS token was not held or minted within the caller deadline');
  }
}

export type StsServiceTokenWithinOptions = {
  /** How long the caller waits for a held token or one mint; the read runs on afterwards. */
  timeoutMs?: number;
  /** Aborts this caller's wait only; the mint runs on under the client's `waitUntil`. */
  signal?: AbortSignal;
};

/**
 * The token for `request` from an STS environment or one explicit issuer, bounded by `timeoutMs`
 * and the caller's own `signal`. A read that ends early leaves the client's attempt running under
 * `waitUntil`, so a later read finds its token; a timed-out read rejects with
 * `StsTokenTimeoutError` and an aborted one with the client's `unavailable` error.
 */
export async function stsServiceTokenWithin(
  issuerOrEnvironment: string,
  request: ServiceTokenRequest,
  options: StsServiceTokenWithinOptions = {}
): Promise<string> {
  const issuer =
    issuerOrEnvironment === 'production' || issuerOrEnvironment === 'development'
      ? STS_ISSUERS[issuerOrEnvironment]
      : issuerOrEnvironment;
  const { timeoutMs, signal } = options;
  const controller = new AbortController();
  let timedOut = false;
  const timer =
    timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          timedOut = true;
          controller.abort(new StsTokenTimeoutError());
        }, timeoutMs);
  const onAbort = signal === undefined ? null : () => controller.abort(signal.reason);
  if (signal !== undefined) {
    if (signal.aborted) controller.abort(signal.reason);
    else if (onAbort !== null) signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    return await clientFor(issuer).get(request, lifetime, { signal: controller.signal });
  } catch (error) {
    if (timedOut) throw new StsTokenTimeoutError();
    throw error;
  } finally {
    clearTimeout(timer);
    if (signal !== undefined && onAbort !== null) signal.removeEventListener('abort', onAbort);
  }
}

/** Why there was no token: the error's name and the token client's closed reasons, never a message. */
export type StsTokenFailure = {
  errorName: string;
  /** The producer's classification, when it has one; never an error message. */
  code?: ServiceTokenError['code'];
  reason?: ServiceTokenError['reason'];
  deniedReason?: ServiceTokenError['deniedReason'];
};

/** The loggable part of a token read's error; the message, which names the scope, is left out. */
export function stsTokenFailure(error: unknown): StsTokenFailure {
  // The wrapper's own deadline and configuration refusals are failures of this read too.
  if (error instanceof StsTokenTimeoutError) return { errorName: error.name, code: 'timeout' };
  if (error instanceof StsCallerConfigError) {
    return { errorName: error.name, code: 'configuration' };
  }
  if (error instanceof ServiceTokenError) {
    return error.deniedReason === undefined
      ? { errorName: error.name, code: error.code, reason: error.reason }
      : {
          errorName: error.name,
          code: error.code,
          reason: error.reason,
          deniedReason: error.deniedReason,
        };
  }
  return { errorName: error instanceof Error ? error.name : typeof error };
}

export type HeldTokenRead =
  | { kind: 'token'; token: string }
  | { kind: 'not_held' }
  | { kind: 'failed'; error: unknown };

/**
 * Reads still waiting for a token, one per STS issuer and scope. While one waits the client holds
 * no usable token for that scope, so a later read answers `not_held` without asking it.
 */
const waiting = new Map<string, Promise<unknown>>();

/**
 * For a best-effort sender that never waits on STS: the token when the client holds a usable one,
 * or its refusal when it refuses at once (a denial, or a backoff after a failed mint), both
 * answered within the current turn of the event loop. Otherwise `not_held` at once: the read, and
 * the mint it started, run on under `waitUntil`, so a later send finds the token. One such read
 * waits per issuer and scope; others answer `not_held` without a read of their own.
 *
 * It takes one explicit issuer: the loopback issuer a local run's `sts-local` serves, which a local
 * web build names in its own `STS_URL`, or an `STS_ISSUERS` entry.
 */
export async function stsServiceTokenIfHeldFrom(
  issuer: string,
  request: ServiceTokenRequest
): Promise<HeldTokenRead> {
  const key = `${issuer} ${request.scope}`;
  if (waiting.has(key)) return { kind: 'not_held' };
  const read: Promise<HeldTokenRead> = stsServiceTokenFrom(issuer, request).then(
    token => ({ kind: 'token', token }),
    (error: unknown) => ({ kind: 'failed', error })
  );
  // A held token or an immediate refusal settles in microtasks, before any timer fires.
  const later = Promise.withResolvers<null>();
  const timer = setTimeout(() => later.resolve(null), 0);
  try {
    const now = await Promise.race([read, later.promise]);
    if (now !== null) return now;
  } finally {
    clearTimeout(timer);
  }
  // Reads that started together share the client's one mint; the first to wait is the one kept.
  const settled: Promise<unknown> = read.finally(() => {
    if (waiting.get(key) === settled) waiting.delete(key);
  });
  if (!waiting.has(key)) waiting.set(key, settled);
  lifetime.waitUntil(settled);
  return { kind: 'not_held' };
}
