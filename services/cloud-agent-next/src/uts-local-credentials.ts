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

type RetryHint = { retryAfterMs?: number; retryAfterAt?: number };

const IMF_FIXDATE =
  /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** Parses a valid HTTP `Retry-After` delta-seconds or strict IMF-fixdate; invalid values are ignored. */
function retryAfterHint(response: Response): RetryHint {
  const raw = response.headers.get('Retry-After');
  if (raw === null) return {};
  const value = raw.trim();
  if (/^\d+$/.test(value)) {
    const retryAfterMs = Number(value) * 1000;
    return Number.isFinite(retryAfterMs) ? { retryAfterMs } : {};
  }
  const match = IMF_FIXDATE.exec(value);
  if (!match) return {};
  const month = MONTHS.indexOf(match[3]);
  const day = Number(match[2]);
  const year = Number(match[4]);
  const hour = Number(match[5]);
  const minute = Number(match[6]);
  const second = Number(match[7]);
  const date = new Date(0);
  date.setUTCFullYear(year, month, day);
  date.setUTCHours(hour, minute, second, 0);
  const epoch = date.getTime();
  if (
    !Number.isFinite(epoch) ||
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute ||
    date.getUTCSeconds() !== second ||
    `${WEEKDAYS[date.getUTCDay()]},` !== `${match[1]},`
  )
    return {};
  return { retryAfterAt: epoch };
}

/** Whether an answer says the whole service is unavailable rather than refusing one request. */
function isOutageStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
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
  | { status: 'denied'; error: string | null; description: string | null }
  | {
      status: 'unavailable';
      dispatched?: true;
      retryAfterMs?: number;
      retryAfterAt?: number;
    }
  | { status: 'unconfirmed' }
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
    // A caller abort or our own token deadline is a local wait ending, not a server hint: the
    // token client's retryAfterSeconds is then its local backoff, so return the bare shape.
    const retryAfterMs =
      !tokenDeadline.signal.aborted &&
      token.retryAfterSeconds !== undefined &&
      Number.isFinite(token.retryAfterSeconds) &&
      token.retryAfterSeconds >= 0
        ? token.retryAfterSeconds * 1000
        : undefined;
    return retryAfterMs === undefined || !Number.isFinite(retryAfterMs)
      ? { status: 'unavailable' }
      : { status: 'unavailable', retryAfterMs };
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
      const hint = retryAfterHint(response);
      if (response.status === 403) {
        // The OAuth error tells a refusal of the request (`access_denied`) from a refusal of the
        // caller (`insufficient_scope`), which says nothing about the grant.
        let refusal: Awaited<ReturnType<typeof readBoundedBody>> | null = null;
        if (response.body) {
          bodyClaimed = true;
          refusal = await readBoundedBody(response.body, 8192, { signal: deadline.signal });
          if (!refusal.ok) return { status: 'unavailable', dispatched: true, ...hint };
        }
        const parsed = refusal?.ok
          ? DenialSchema.safeParse(JSON.parse(new TextDecoder().decode(refusal.bytes)))
          : null;
        return parsed?.success
          ? {
              status: 'denied',
              error: parsed.data.error,
              description: parsed.data.error_description ?? null,
            }
          : { status: 'denied', error: null, description: null };
      }
      // An end is confirmed by 204 alone; any other per-end answer leaves it queued without
      // stopping the rest of the pass. Only an outage stops the pass.
      if (method === 'DELETE') {
        if (response.status === 204) return { status: 'ok', body: null };
        return isOutageStatus(response.status)
          ? { status: 'unavailable', dispatched: true, ...hint }
          : { status: 'unconfirmed' };
      }
      if (response.status === 204) return { status: 'ok', body: null };
      if (!response.ok || !response.body) {
        return { status: 'unavailable', dispatched: true, ...hint };
      }
      bodyClaimed = true;
      const result = await readBoundedBody(response.body, 8192, { signal: deadline.signal });
      return result.ok
        ? {
            status: 'ok',
            body: JSON.parse(new TextDecoder().decode(result.bytes)),
            headers: response.headers,
          }
        : { status: 'unavailable', dispatched: true, ...hint };
    } catch {
      return {
        status: 'unavailable',
        dispatched: true,
        ...(response === undefined ? {} : retryAfterHint(response)),
      };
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
