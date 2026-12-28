import { stsBrokerProof, type CloudAgentNextSecretsEnv } from './secrets.js';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { WORKER_ATTEMPT_TIMEOUT_MS, type MintBinding } from '@kilocode/service-token-client';
import { UTS_ENDPOINTS, UtsEnvironmentSchema } from '@kilocode/uts-contracts';
import { readBoundedBody } from '@kilocode/worker-utils/bounded-stream-reader';
import { readStsToken } from '@kilocode/worker-utils/sts-sender';
import { z } from 'zod';

export type UtsLocalCredentialsEnv = CloudAgentNextSecretsEnv & {
  STS?: CloudAgentNextSecretsEnv['STS'] & Partial<MintBinding>;
  /** Selects UTS runtime handles; unset or `legacy` keeps Worker-signed handles. */
  RUNTIME_HANDLE_ISSUER?: string;
  /** Selects the C5 sandbox grant; unset or `legacy` keeps the backing session token. */
  SANDBOX_GRANT_ISSUER?: string;
};

/**
 * The one issuer a local-credential route may use. `legacy` keeps every existing route on the
 * Worker-signed path; an unknown value selects nothing rather than falling back.
 */
export function localCredentialIssuer(value: string | undefined): 'legacy' | 'uts' | null {
  if (value === undefined || value === '' || value === 'legacy') return 'legacy';
  return value === 'uts' ? 'uts' : null;
}

const DenialSchema = z.object({
  error: z.string(),
  error_description: z.string().optional(),
});

function canMint(binding: Partial<MintBinding> | undefined): binding is MintBinding {
  return typeof binding?.mintTokens === 'function';
}

/** Parse an HTTP `Retry-After` header in either RFC 9110 form to milliseconds. */
function retryAfterMs(header: string | null, now = Date.now()): number | undefined {
  if (header === null) return undefined;
  const value = header.trim();
  if (value === '') return undefined;
  if (/^\d+$/.test(value)) {
    const ms = Number(value) * 1000;
    return Number.isFinite(ms) ? Math.ceil(ms) : undefined;
  }
  const date = Date.parse(value);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, date - now);
}

function unavailable(
  response: Response | undefined,
  dispatched: boolean
): { status: 'unavailable'; dispatched?: true; retryAfterMs?: number } {
  const retryAfter =
    response === undefined ? undefined : retryAfterMs(response.headers.get('retry-after'));
  return {
    status: 'unavailable',
    ...(dispatched ? { dispatched: true as const } : {}),
    ...(retryAfter === undefined ? {} : { retryAfterMs: retryAfter }),
  };
}

function denied(
  error: string | null,
  description: string | null,
  response: Response
): { status: 'denied'; error: string | null; description: string | null; retryAfterMs?: number } {
  const retryAfter = retryAfterMs(response.headers.get('retry-after'));
  return {
    status: 'denied',
    error,
    description,
    ...(retryAfter === undefined ? {} : { retryAfterMs: retryAfter }),
  };
}

/**
 * One deadline signal over a whole local credential request, clearable so a finished request
 * leaves neither a timer nor a listener on the caller's signal.
 */
function requestDeadline(
  signal: AbortSignal | undefined,
  timeoutMs: number
): { signal: AbortSignal; clear: () => void } {
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason);
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (signal?.aborted) {
    controller.abort(signal.reason);
  } else if (timeoutMs <= 0) {
    controller.abort();
  } else {
    timer = setTimeout(onAbort, timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    clear: () => {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    },
  };
}

export async function requestUtsLocalCredential(
  env: UtsLocalCredentialsEnv,
  path: string,
  scope: string,
  body: unknown,
  ctx?: SecretsExecutionContext,
  method: 'POST' | 'DELETE' = 'POST',
  options?: { signal?: AbortSignal; timeoutMs?: number }
): Promise<
  | { status: 'ok'; body: unknown; headers?: Headers }
  | {
      status: 'denied';
      error: string | null;
      description: string | null;
      retryAfterMs?: number;
    }
  | { status: 'unavailable'; dispatched?: true; retryAfterMs?: number }
> {
  const environment = UtsEnvironmentSchema.safeParse(env.ENVIRONMENT);
  if (!environment.success || !canMint(env.STS)) return { status: 'unavailable' };
  // STS may need its full client attempt window to mint on a cold object, so the UTS fetch/body
  // deadline starts once the token is held. The caller signal still caps both steps.
  const tokenDeadline = requestDeadline(options?.signal, WORKER_ATTEMPT_TIMEOUT_MS);
  let token: Awaited<ReturnType<typeof readStsToken>>;
  try {
    token = await readStsToken(env.STS, { audience: 'uts', scope }, ctx, {
      brokerProof: stsBrokerProof(env),
      signal: tokenDeadline.signal,
    });
  } finally {
    tokenDeadline.clear();
  }
  if (token.kind !== 'token') {
    const ms = token.retryAfterSeconds === undefined ? undefined : token.retryAfterSeconds * 1000;
    const retryAfter =
      ms !== undefined && Number.isFinite(ms) ? Math.max(0, Math.ceil(ms)) : undefined;
    return {
      status: 'unavailable',
      ...(retryAfter === undefined ? {} : { retryAfterMs: retryAfter }),
    };
  }
  const deadline = requestDeadline(options?.signal, options?.timeoutMs ?? 3_000);
  let response: Response | undefined;
  let bodyClaimed = false;
  try {
    try {
      response = await fetch(`${UTS_ENDPOINTS[environment.data].issuer}${path}`, {
        method,
        redirect: 'manual',
        signal: deadline.signal,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token.token}`,
        },
        body: JSON.stringify(body),
      });
      if (response.status === 403) {
        // The OAuth error tells a refusal of the request (`access_denied`) from a refusal of the
        // caller (`insufficient_scope`), which says nothing about the grant.
        let refusal: Awaited<ReturnType<typeof readBoundedBody>> | null = null;
        if (response.body) {
          bodyClaimed = true;
          refusal = await readBoundedBody(response.body, 8192, { signal: deadline.signal });
          if (!refusal.ok) return unavailable(response, true);
        }
        const parsed = refusal?.ok
          ? DenialSchema.safeParse(JSON.parse(new TextDecoder().decode(refusal.bytes)))
          : null;
        return parsed?.success
          ? denied(parsed.data.error, parsed.data.error_description ?? null, response)
          : denied(null, null, response);
      }
      // An end is confirmed by 204 alone; any other success answer leaves it unconfirmed.
      if (method === 'DELETE') {
        return response.status === 204 ? { status: 'ok', body: null } : unavailable(response, true);
      }
      if (response.status === 204) return { status: 'ok', body: null };
      if (!response.ok || !response.body) return unavailable(response, true);
      bodyClaimed = true;
      const result = await readBoundedBody(response.body, 8192, { signal: deadline.signal });
      return result.ok
        ? {
            status: 'ok',
            body: JSON.parse(new TextDecoder().decode(result.bytes)),
            headers: response.headers,
          }
        : unavailable(response, true);
    } catch {
      return unavailable(response, true);
    }
  } finally {
    deadline.clear();
    // Every path that did not read the body cancels it so an unread subrequest stream never
    // keeps its connection alive.
    if (response?.body && !bodyClaimed) {
      void response.body.cancel().catch(() => undefined);
    }
  }
}
