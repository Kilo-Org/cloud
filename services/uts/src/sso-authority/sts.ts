import {
  resourceOriginOf,
  UTS_ORGS_LIST_PATH,
  UTS_ORGS_LIST_SCOPE,
  UTS_SSO_RESOLVE_PATH,
  UTS_SSO_RESOLVE_SCOPE,
  UtsOrgsListResponseSchema,
  UtsSsoResolveResponseSchema,
} from '@kilocode/uts-contracts';
import { readStsToken } from '@kilocode/worker-utils/sts-sender';
import type { WaitUntil } from '../db/client';
import type { Env, UtsConfig } from '../env';
import type { PrincipalMintBinding } from '../workflow-grants/security-principal';
import type { OrgsDirectory, SsoAuthority } from './ports';

function canMint(binding: Env['STS']): binding is NonNullable<Env['STS']> & PrincipalMintBinding {
  return typeof binding?.mintTokens === 'function';
}

/** The step of the call that refused it; ids and outcomes only, never a token or an input. */
type AuthorityStage = 'unavailable' | 'token' | 'request' | 'http' | 'response';

/** A fixed category of a failed step; an error's own message may quote a response body. */
type AuthorityError = 'timeout' | 'network' | 'threw' | 'invalid_json' | 'invalid_schema';

/**
 * One line for a call UTS refused. The request names an address domain, a WorkOS connection or an
 * app organization, so it never reaches the line; neither does the STS token.
 */
function logAuthorityFailed(
  event: 'uts.sso_authority.failed' | 'uts.orgs_directory.failed',
  failure: {
    stage: AuthorityStage;
    reason: string;
    elapsedMs: number;
    status?: number;
    deniedReason?: string;
    error?: AuthorityError;
  }
): void {
  console.error(
    JSON.stringify({
      event,
      stage: failure.stage,
      reason: failure.reason,
      elapsedMs: failure.elapsedMs,
      ...(failure.status === undefined ? {} : { status: failure.status }),
      ...(failure.deniedReason === undefined ? {} : { deniedReason: failure.deniedReason }),
      ...(failure.error === undefined ? {} : { error: failure.error }),
    })
  );
}

/**
 * One live Web call for an authority answer: the STS token of the scope, the bounded POST to the
 * route's origin, and the schema-validated body. `null` means the call failed; the caller treats
 * it exactly as an answer it cannot tell, which refuses.
 */
async function readWebAnswer(
  binding: Env['STS'],
  config: UtsConfig,
  context: WaitUntil,
  call: { scope: string; path: string; body: unknown },
  event: 'uts.sso_authority.failed' | 'uts.orgs_directory.failed'
): Promise<unknown> {
  const startedAt = Date.now();
  const elapsed = () => Date.now() - startedAt;
  const origin = resourceOriginOf(config.environment, 'kilo-api');
  if (origin === null || !canMint(binding)) {
    logAuthorityFailed(event, {
      stage: 'unavailable',
      reason: origin === null ? 'no_origin' : 'no_binding',
      elapsedMs: elapsed(),
    });
    return null;
  }
  let read;
  try {
    read = await readStsToken(binding, { audience: 'web', scope: call.scope }, context);
  } catch {
    logAuthorityFailed(event, {
      stage: 'token',
      reason: 'threw',
      elapsedMs: elapsed(),
      error: 'threw',
    });
    return null;
  }
  if (read.kind !== 'token') {
    logAuthorityFailed(event, {
      stage: 'token',
      reason: read.reason,
      elapsedMs: elapsed(),
      ...(read.deniedReason === undefined ? {} : { deniedReason: read.deniedReason }),
    });
    return null;
  }
  let response: Response;
  try {
    response = await fetch(new URL(call.path, origin), {
      method: 'POST',
      body: JSON.stringify(call.body),
      headers: { authorization: `Bearer ${read.token}`, 'content-type': 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(8_000),
    });
  } catch (error) {
    logAuthorityFailed(event, {
      stage: 'request',
      reason: 'failed',
      elapsedMs: elapsed(),
      error:
        error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')
          ? 'timeout'
          : 'network',
    });
    return null;
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    logAuthorityFailed(event, {
      stage: 'http',
      reason: 'not_ok',
      status: response.status,
      elapsedMs: elapsed(),
    });
    return null;
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    logAuthorityFailed(event, {
      stage: 'response',
      reason: 'invalid',
      elapsedMs: elapsed(),
      error: 'invalid_json',
    });
    return null;
  }
  return body;
}

/**
 * The live SSO authority of this environment, read from Web's `/api/internal/uts/sso/resolve`
 * under the `web:uts-sso.resolve` STS scope. A failure answers `retry`, so every caller refuses
 * rather than failing open.
 */
export function stsSsoAuthority(
  binding: Env['STS'],
  config: UtsConfig,
  context: WaitUntil
): SsoAuthority {
  return async input => {
    const body = await readWebAnswer(
      binding,
      config,
      context,
      { scope: UTS_SSO_RESOLVE_SCOPE, path: UTS_SSO_RESOLVE_PATH, body: input },
      'uts.sso_authority.failed'
    );
    const parsed = UtsSsoResolveResponseSchema.safeParse(body);
    if (!parsed.success) return { outcome: 'retry' };
    if (parsed.data.outcome === 'misconfigured')
      console.warn(
        JSON.stringify({ event: 'uts.sso_authority.misconfigured', reason: parsed.data.reason })
      );
    return parsed.data;
  };
}

/**
 * The live organizations of one account, read from Web's `/api/internal/uts/orgs/list` under the
 * `web:uts-orgs.list` STS scope. A failure answers `retry`, so a picker never offers a stale or
 * partial list.
 */
export function stsOrgsDirectory(
  binding: Env['STS'],
  config: UtsConfig,
  context: WaitUntil
): OrgsDirectory {
  return async input => {
    const body = await readWebAnswer(
      binding,
      config,
      context,
      { scope: UTS_ORGS_LIST_SCOPE, path: UTS_ORGS_LIST_PATH, body: input },
      'uts.orgs_directory.failed'
    );
    const parsed = UtsOrgsListResponseSchema.safeParse(body);
    return parsed.success ? parsed.data : { outcome: 'retry' };
  };
}
