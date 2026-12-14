import 'server-only';
import { waitUntil } from '@vercel/functions';
import {
  createHttpServiceTokens,
  ServiceTokenError,
  type HeldServiceTokens,
  type ServiceTokenRequest,
} from '@kilocode/service-token-client';
import { STS_ISSUERS, type StsEnvironment } from '@kilocode/sts-contracts';
import { STS_URL } from '@kilocode/web-shared/lib/config.server';
import {
  deploymentStsIdentity,
  resetDeploymentStsIdentityCacheForTest,
} from './sts-deployment-identity';
import { localStsIssuerOf } from './sts-deployment';

/**
 * The STS service tokens `apps/web` and `apps/ai-gateway` present to other Kilo services. One token
 * client per process and STS environment, so every sender of the process shares its held tokens,
 * its mint batching and its backoff. Its Vercel identity shares exchanged tokens across instances
 * through the Runtime Cache namespace the apps' other STS clients use. Import it only from a
 * sender's STS mode, so a deployment on its legacy credential never loads the client or the Vercel
 * OIDC exchange.
 */
declare global {
  // Instrumentation and route modules can live in different Next.js bundle layers, each with its
  // own module-level state: the client map every layer shares lives process-wide, so a token one
  // layer minted is the token the others serve instead of a second client minting its own.
  var __kilocodeStsServiceTokenClients: Map<string, HeldServiceTokens> | undefined;
}

function clientsByIssuer(): Map<string, HeldServiceTokens> {
  globalThis.__kilocodeStsServiceTokenClients ??= new Map();
  return globalThis.__kilocodeStsServiceTokenClients;
}

function clientFor(issuer: string): HeldServiceTokens {
  const clients = clientsByIssuer();
  const held = clients.get(issuer);
  if (held !== undefined) return held;
  const client = createHttpServiceTokens({
    stsUrl: issuer,
    getIdentityToken: deploymentStsIdentity(issuer),
  });
  clients.set(issuer, client);
  return client;
}

/** Test-only: forget the memoized clients and deployment identities so a test starts clean. */
export function resetStsServiceTokenClientsForTest(): void {
  clientsByIssuer().clear();
  resetDeploymentStsIdentityCacheForTest();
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
  // Without a deadline the caller's own signal is the only abort: the client takes it as is.
  if (timeoutMs === undefined) return clientFor(issuer).get(request, lifetime, options);
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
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
 * For a best-effort sender that never waits on STS: the token when the client holds a usable one,
 * or its refusal when it refuses at once (a denial, or a backoff after a failed mint). Otherwise
 * `not_held` at once: the client starts or joins one mint for the scope under `waitUntil`, so a
 * later send finds the token. The client answers from its own cache without a timer or I/O.
 *
 * It takes one explicit issuer: the loopback issuer a local run's `sts-local` serves, which a local
 * web build names in its own `STS_URL`, or an `STS_ISSUERS` entry.
 */
export async function stsServiceTokenIfHeldFrom(
  issuer: string,
  request: ServiceTokenRequest
): Promise<HeldTokenRead> {
  const held = clientFor(issuer).getHeld(request, lifetime);
  switch (held.status) {
    case 'token':
      return { kind: 'token', token: held.token };
    case 'not_held':
      return { kind: 'not_held' };
    case 'unavailable':
      return { kind: 'failed', error: held.error };
  }
}
