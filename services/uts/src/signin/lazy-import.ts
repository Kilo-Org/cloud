import {
  resourceOriginOf,
  UTS_SIGN_IN_CREATE_PATH,
  UTS_SIGN_IN_CREATE_SCOPE,
  UTS_SIGN_IN_RESOLVE_PATH,
  UTS_SIGN_IN_RESOLVE_SCOPE,
  UtsSignInCreateResponseSchema,
  UtsSignInResolveResponseSchema,
  type UtsSignInCreateRequest,
  type UtsSignInCreateResponse,
  type UtsSignInResolveRequest,
  type UtsSignInResolveResponse,
} from '@kilocode/uts-contracts';
import { readStsToken } from '@kilocode/worker-utils/sts-sender';
import type { Env, UtsConfig } from '../env';
import type { PrincipalMintBinding } from '../workflow-grants/security-principal';

/**
 * What this Worker can tell Web about the sign-in it just completed, beside the strict request
 * body: the OAuth client it authenticated with (for a proof Web may record) and the answers this
 * Worker understands.
 */
export type SignInResolveContext = {
  providerClientId?: string;
  /** When UTS's provider exchange completed, so Web records the real observation instant. */
  observedAt?: string;
};

export type SignInResolver = (
  input: UtsSignInResolveRequest,
  context?: SignInResolveContext
) => Promise<UtsSignInResolveResponse>;

/** The Web create's caller: UTS asks Web to make the account a proven identity signs in to. */
export type SignInCreator = (input: UtsSignInCreateRequest) => Promise<UtsSignInCreateResponse>;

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
  return async (input, signIn) => {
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
        headers: {
          authorization: `Bearer ${read.token}`,
          'content-type': 'application/json',
          // Web answers `mailbox_unverified` only to a caller that names it: a Worker deployed
          // before that answer would parse it as invalid and retry.
          'x-uts-resolve-capabilities': 'mailbox_unverified',
          ...(signIn?.providerClientId === undefined
            ? {}
            : { 'x-uts-provider-client': signIn.providerClientId }),
          ...(signIn?.observedAt === undefined
            ? {}
            : { 'x-uts-provider-observed-at': signIn.observedAt }),
        },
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
      await response.body?.cancel().catch(() => undefined);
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

/**
 * The Web create a sign-up calls once its card is confirmed. A failed step answers `retry`, so
 * the card stays and the same admission id makes the next attempt idempotent; a Web refusal is
 * parsed and handed back, so the card can show the matching step. The call waits longer than the
 * resolve: it writes the account and may push the mirror's snapshot.
 */
export function signUpCreator(
  binding: Env['STS'],
  config: UtsConfig,
  context: ExecutionContext
): SignInCreator {
  const origin = resourceOriginOf(config.environment, 'kilo-api');
  return async input => {
    const startedAt = Date.now();
    const failed = (stage: LazyImportStage, reason: string) => {
      console.error(
        JSON.stringify({
          event: 'uts.signin.create_failed',
          stage,
          reason,
          elapsedMs: Date.now() - startedAt,
        })
      );
      return { outcome: 'retry' as const };
    };
    if (origin === null || !canMint(binding)) {
      return failed('unavailable', origin === null ? 'no_origin' : 'no_binding');
    }
    let read;
    try {
      read = await readStsToken(
        binding,
        { audience: 'web', scope: UTS_SIGN_IN_CREATE_SCOPE },
        context
      );
    } catch {
      return failed('token', 'threw');
    }
    if (read.kind !== 'token') return failed('token', read.reason);
    let response: Response;
    try {
      response = await fetch(new URL(UTS_SIGN_IN_CREATE_PATH, origin), {
        method: 'POST',
        body: JSON.stringify(input),
        headers: { authorization: `Bearer ${read.token}`, 'content-type': 'application/json' },
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
      });
    } catch (error) {
      return failed(
        'request',
        error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')
          ? 'timeout'
          : 'network'
      );
    }
    if (!response.ok) {
      await response.body?.cancel();
      return failed('http', `status_${response.status}`);
    }
    const body = await response.json().catch(() => undefined);
    const parsed = UtsSignInCreateResponseSchema.safeParse(body);
    if (!parsed.success) return failed('response', 'invalid');
    if (parsed.data.outcome === 'retry') return failed('outcome', 'retry');
    return parsed.data;
  };
}
