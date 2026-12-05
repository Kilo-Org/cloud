import {
  resourceOriginOf,
  UTS_SIGN_IN_RESOLVE_PATH,
  UTS_SIGN_IN_RESOLVE_SCOPE,
  UtsSignInResolveResponseSchema,
  type UtsSignInResolveRequest,
  type UtsSignInResolveResponse,
} from '@kilocode/uts-contracts';
import { readStsToken } from '@kilocode/worker-utils/sts-sender';
import type { Env, UtsConfig } from '../env';
import type { PrincipalMintBinding } from '../workflow-grants/security-principal';

export type SignInResolver = (input: UtsSignInResolveRequest) => Promise<UtsSignInResolveResponse>;

function canMint(binding: Env['STS']): binding is NonNullable<Env['STS']> & PrincipalMintBinding {
  return typeof binding?.mintTokens === 'function';
}

/** The step of the resolve call that refused it; ids and outcomes only, never a token or input. */
type LazyImportStage = 'unavailable' | 'token' | 'request' | 'http' | 'response' | 'outcome';

/**
 * A fixed category of a failed step. An error's own name or message can quote a response body,
 * which may hold account data, so only these categories reach a log line.
 */
type LazyImportError = 'timeout' | 'network' | 'threw' | 'invalid_json' | 'invalid_schema';

type LazyImportFailure = {
  stage: LazyImportStage;
  reason: string;
  elapsedMs: number;
  /** The HTTP status of a refused answer. */
  status?: number;
  /** Why STS refused the token. */
  deniedReason?: string;
  error?: LazyImportError;
};

/**
 * One line for a resolve the lazy import refused. The input names a provider subject, a WorkOS
 * email or a passkey credential, so it never reaches the line; a token never does either.
 */
function logLazyImportFailed(failure: LazyImportFailure): void {
  console.error(
    JSON.stringify({
      event: 'uts.signin.lazy_import_failed',
      stage: failure.stage,
      reason: failure.reason,
      elapsedMs: failure.elapsedMs,
      ...(failure.status === undefined ? {} : { status: failure.status }),
      ...(failure.deniedReason === undefined ? {} : { deniedReason: failure.deniedReason }),
      ...(failure.error === undefined ? {} : { error: failure.error }),
    })
  );
}

export function signInResolver(
  binding: Env['STS'],
  config: UtsConfig,
  context: ExecutionContext
): SignInResolver {
  const origin = resourceOriginOf(config.environment, 'kilo-api');
  return async input => {
    const startedAt = Date.now();
    const elapsed = () => Date.now() - startedAt;
    if (origin === null || !canMint(binding)) {
      logLazyImportFailed({
        stage: 'unavailable',
        reason: origin === null ? 'no_origin' : 'no_binding',
        elapsedMs: elapsed(),
      });
      return { outcome: 'retry' };
    }
    let read;
    try {
      read = await readStsToken(
        binding,
        { audience: 'web', scope: UTS_SIGN_IN_RESOLVE_SCOPE },
        context
      );
    } catch {
      logLazyImportFailed({
        stage: 'token',
        reason: 'threw',
        elapsedMs: elapsed(),
        error: 'threw',
      });
      return { outcome: 'retry' };
    }
    if (read.kind !== 'token') {
      logLazyImportFailed({
        stage: 'token',
        reason: read.reason,
        elapsedMs: elapsed(),
        ...(read.deniedReason === undefined ? {} : { deniedReason: read.deniedReason }),
      });
      return { outcome: 'retry' };
    }
    let response: Response;
    try {
      response = await fetch(new URL(UTS_SIGN_IN_RESOLVE_PATH, origin), {
        method: 'POST',
        body: JSON.stringify(input),
        headers: { authorization: `Bearer ${read.token}`, 'content-type': 'application/json' },
        redirect: 'manual',
        signal: AbortSignal.timeout(8_000),
      });
    } catch (error) {
      logLazyImportFailed({
        stage: 'request',
        reason: 'failed',
        elapsedMs: elapsed(),
        error:
          error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')
            ? 'timeout'
            : 'network',
      });
      return { outcome: 'retry' };
    }
    if (!response.ok) {
      logLazyImportFailed({
        stage: 'http',
        reason: 'not_ok',
        status: response.status,
        elapsedMs: elapsed(),
      });
      return { outcome: 'retry' };
    }
    let text: string;
    try {
      text = await response.text();
    } catch (error) {
      logLazyImportFailed({
        stage: 'request',
        reason: 'body',
        elapsedMs: elapsed(),
        error:
          error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')
            ? 'timeout'
            : 'network',
      });
      return { outcome: 'retry' };
    }
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      logLazyImportFailed({
        stage: 'response',
        reason: 'invalid',
        elapsedMs: elapsed(),
        error: 'invalid_json',
      });
      return { outcome: 'retry' };
    }
    const parsed = UtsSignInResolveResponseSchema.safeParse(body);
    if (!parsed.success) {
      logLazyImportFailed({
        stage: 'response',
        reason: 'invalid',
        elapsedMs: elapsed(),
        error: 'invalid_schema',
      });
      return { outcome: 'retry' };
    }
    if (parsed.data.outcome === 'retry') {
      logLazyImportFailed({ stage: 'outcome', reason: 'retry', elapsedMs: elapsed() });
    }
    return parsed.data;
  };
}
