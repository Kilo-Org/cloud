import {
  UTS_MAILBOX_RECOVERY_HEADER,
  UTS_SIGN_IN_RESOLVE_CAPABILITY_BOUND_MAILBOX_RECOVERY,
  UTS_PROVIDER_CLIENT_HEADER,
  UTS_PROVIDER_OBSERVED_AT_HEADER,
  UTS_SIGN_IN_CREATE_PATH,
  UTS_SIGN_IN_CREATE_SCOPE,
  UTS_SIGN_IN_LINK_PATH,
  UTS_SIGN_IN_LINK_SCOPE,
  UTS_SIGN_IN_RESOLVE_CAPABILITIES_HEADER,
  UTS_SIGN_IN_RESOLVE_CAPABILITY_MAILBOX_UNVERIFIED,
  UTS_SIGN_IN_RESOLVE_CAPABILITY_OAUTH_STEP_UP,
  UTS_SIGN_IN_RESOLVE_PATH,
  UTS_SIGN_IN_RESOLVE_SCOPE,
  UtsSignInCreateResponseSchema,
  UtsSignInLinkResponseSchema,
  UtsSignInResolveResponseSchema,
  type UtsSignInCreateRequest,
  type UtsSignInCreateResponse,
  type UtsSignInLinkRequest,
  type UtsSignInLinkResponse,
  type UtsSignInResolveRequest,
  type UtsSignInResolveResponse,
} from '@kilocode/uts-contracts';

import { Buffer } from 'node:buffer';
import type { Env, UtsConfig } from '../env';
import { postWeb, type WebBrokerProof } from '../web-internal';

/** Web's resolve and create answers are small documents, never held whole beyond this. */
const WEB_RESPONSE_MAX_BYTES = 64 * 1024;
const LAZY_IMPORT_TEXT_DECODER = new TextDecoder();

/**
 * Reads a response body up to `maxBytes`, returning `null` and canceling on overflow while
 * preserving any stream-abort `TimeoutError` / `AbortError` for structured timeout logging.
 */
async function readBoundedStreamText(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number
): Promise<string | null> {
  if (body === null) return '';
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return LAZY_IMPORT_TEXT_DECODER.decode(combined);
}

/**
 * What this Worker can tell Web about the sign-in it just completed, beside the strict request
 * body: the OAuth client it authenticated with (for a proof Web may record) and the answers this
 * Worker understands.
 */
export type SignInResolveContext = {
  providerClientId?: string;
  /** When UTS's provider exchange completed, so Web records the real observation instant. */
  observedAt?: string;
  mailboxRecovery?: 'offer' | { accountId: string; email: string };
  /** The browser can render the account's own OAuth providers as the next step. */
  oauthStepUp?: true;
};

export type SignInResolver = (
  input: UtsSignInResolveRequest,
  context?: SignInResolveContext
) => Promise<UtsSignInResolveResponse>;

/** The Web create's caller: UTS asks Web to make the account a proven identity signs in to. */
export type SignInCreator = (input: UtsSignInCreateRequest) => Promise<UtsSignInCreateResponse>;

/**
 * The Web link's caller: UTS asks Web to attach an OAuth identity it just authenticated to the
 * Web-managed account whose live session holds the consumed Tier A `method_add` pass.
 */
export type SignInLinker = (input: UtsSignInLinkRequest) => Promise<UtsSignInLinkResponse>;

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
  context: ExecutionContext,
  brokerProof: WebBrokerProof
): SignInResolver {
  return async (input, signIn) => {
    const startedAt = Date.now();
    const elapsed = () => Date.now() - startedAt;
    const posted = await postWeb(binding, config, context, {
      scope: UTS_SIGN_IN_RESOLVE_SCOPE,
      path: UTS_SIGN_IN_RESOLVE_PATH,
      body: input,
      brokerProof,
      headers: {
        // Web answers `mailbox_unverified` only to a caller that names it: a Worker deployed
        // before that answer would parse it as invalid and retry.
        [UTS_SIGN_IN_RESOLVE_CAPABILITIES_HEADER]: [
          UTS_SIGN_IN_RESOLVE_CAPABILITY_MAILBOX_UNVERIFIED,
          ...(signIn?.mailboxRecovery === undefined
            ? []
            : [UTS_SIGN_IN_RESOLVE_CAPABILITY_BOUND_MAILBOX_RECOVERY]),
          ...(signIn?.oauthStepUp ? [UTS_SIGN_IN_RESOLVE_CAPABILITY_OAUTH_STEP_UP] : []),
        ].join(','),
        ...(typeof signIn?.mailboxRecovery !== 'object'
          ? {}
          : {
              [UTS_MAILBOX_RECOVERY_HEADER]: Buffer.from(
                JSON.stringify(signIn.mailboxRecovery)
              ).toString('base64url'),
            }),
        ...(signIn?.providerClientId === undefined
          ? {}
          : { [UTS_PROVIDER_CLIENT_HEADER]: signIn.providerClientId }),
        ...(signIn?.observedAt === undefined
          ? {}
          : { [UTS_PROVIDER_OBSERVED_AT_HEADER]: signIn.observedAt }),
      },
    });
    if (posted.status !== 'sent') {
      logLazyImportFailed(
        posted.status === 'request_failed'
          ? { stage: 'request', reason: 'failed', elapsedMs: elapsed(), error: posted.reason }
          : posted.status === 'token_failed'
            ? {
                stage: 'token',
                reason: posted.reason,
                elapsedMs: elapsed(),
                ...(posted.deniedReason === undefined ? {} : { deniedReason: posted.deniedReason }),
                ...(posted.reason === 'threw' ? { error: 'threw' } : {}),
              }
            : { stage: 'unavailable', reason: posted.reason, elapsedMs: elapsed() }
      );
      return { outcome: 'retry' };
    }
    const response = posted.response;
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
      const bounded = await readBoundedStreamText(response.body, WEB_RESPONSE_MAX_BYTES);
      if (bounded === null) {
        logLazyImportFailed({
          stage: 'response',
          reason: 'invalid',
          elapsedMs: elapsed(),
          error: 'invalid_json',
        });
        return { outcome: 'retry' };
      }
      text = bounded;
    } catch (error) {
      logLazyImportFailed({
        stage: 'request',
        reason: 'body',
        elapsedMs: elapsed(),
        error:
          typeof error === 'object' &&
          error !== null &&
          'name' in error &&
          (error.name === 'TimeoutError' || error.name === 'AbortError')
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
  context: ExecutionContext,
  brokerProof: WebBrokerProof
): SignInCreator {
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
    const posted = await postWeb(binding, config, context, {
      scope: UTS_SIGN_IN_CREATE_SCOPE,
      path: UTS_SIGN_IN_CREATE_PATH,
      body: input,
      timeoutMs: 10_000,
      brokerProof,
    });
    if (posted.status === 'unavailable') return failed('unavailable', posted.reason);
    if (posted.status === 'token_failed') return failed('token', posted.reason);
    if (posted.status === 'request_failed') return failed('request', posted.reason);
    const response = posted.response;
    if (!response.ok) {
      await response.body?.cancel();
      return failed('http', `status_${response.status}`);
    }
    const text = await readBoundedStreamText(response.body, WEB_RESPONSE_MAX_BYTES).catch(
      () => null
    );
    let body: unknown;
    try {
      body = text === null ? undefined : JSON.parse(text);
    } catch {
      body = undefined;
    }
    const parsed = UtsSignInCreateResponseSchema.safeParse(body);
    if (!parsed.success) return failed('response', 'invalid');
    if (parsed.data.outcome === 'retry') return failed('outcome', 'retry');
    return parsed.data;
  };
}

/**
 * The Web link a callback calls once it verified the link flow, its live session and the open
 * Tier A `method_add` pass. A failed step answers `retry`; a Web refusal is parsed and handed back,
 * so the callback can send the user to the matching `/connected-accounts` error. The call writes
 * the account and settles the mirror, so it waits as long as the create.
 */
export function signInLinker(
  binding: Env['STS'],
  config: UtsConfig,
  context: ExecutionContext,
  brokerProof: WebBrokerProof
): SignInLinker {
  return async input => {
    const startedAt = Date.now();
    const failed = (stage: LazyImportStage, reason: string) => {
      console.error(
        JSON.stringify({
          event: 'uts.signin.link_failed',
          stage,
          reason,
          elapsedMs: Date.now() - startedAt,
        })
      );
      return { outcome: 'retry' as const };
    };
    const posted = await postWeb(binding, config, context, {
      scope: UTS_SIGN_IN_LINK_SCOPE,
      path: UTS_SIGN_IN_LINK_PATH,
      body: input,
      timeoutMs: 10_000,
      brokerProof,
    });
    if (posted.status === 'unavailable') return failed('unavailable', posted.reason);
    if (posted.status === 'token_failed') return failed('token', posted.reason);
    if (posted.status === 'request_failed') return failed('request', posted.reason);
    const response = posted.response;
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return failed('http', `status_${response.status}`);
    }
    const text = await readBoundedStreamText(response.body, WEB_RESPONSE_MAX_BYTES).catch(
      () => null
    );
    let body: unknown;
    try {
      body = text === null ? undefined : JSON.parse(text);
    } catch {
      body = undefined;
    }
    const parsed = UtsSignInLinkResponseSchema.safeParse(body);
    if (!parsed.success) return failed('response', 'invalid');
    if (parsed.data.outcome === 'retry') return failed('outcome', 'retry');
    return parsed.data;
  };
}
