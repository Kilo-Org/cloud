import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { SESSION_INGEST_PRODUCTION_ORIGIN } from '@kilocode/sts-contracts';
import { SESSION_INGEST_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { KILO_TOKEN_VERSION } from '@kilocode/worker-utils/kilo-token';
import { SignJWT } from 'jose';
import { z } from 'zod';
import { logger } from './logger.js';
import { hostReachableTarget } from './kilo/kilo-targets.js';
import { readCloudAgentNextSecret } from './secrets.js';

/**
 * The one HTTP client Cloud Agent Next keeps to Session Ingest's authorized routes. It replaces
 * the retired service binding: a read carries an internal-service assertion for the exact owner,
 * so Session Ingest applies its own owner, tenant, lineage and retirement checks; the live-state
 * publication carries the Session DO's registration identity under a dedicated STS workload
 * scope. There is no generic proxy and no sandbox URL.
 */

export type SessionIngestReadEnv = { KILO_SESSION_INGEST_URL?: string | null };
type EnvWithSecrets = SessionIngestReadEnv & Parameters<typeof readCloudAgentNextSecret>[0];

const SESSION_INGEST_TOKEN_LIFETIME_SECONDS = 300;

export type SessionIngestReadFailure = {
  kind: 'denied' | 'unavailable';
  code: string;
};

export type SessionIngestExportResult =
  | { kind: 'ok'; response: Response }
  | { kind: 'missing' }
  /** The source exists, but the requested inclusive cut names no message in it. */
  | { kind: 'cut_not_found' }
  | SessionIngestReadFailure;

const sessionIngestMessagesPageSchema = z.object({
  success: z.literal(true),
  kiloSessionId: z.string().min(1),
  history: z.unknown().nullable(),
  sessionMetadata: z.record(z.string(), z.unknown()).nullable().optional(),
});

export type SessionIngestMessagesPage = z.infer<typeof sessionIngestMessagesPageSchema>;

export function sessionIngestOrigin(env: SessionIngestReadEnv): string {
  const configured = env.KILO_SESSION_INGEST_URL;
  const origin =
    typeof configured === 'string' && configured.length > 0
      ? configured
      : SESSION_INGEST_PRODUCTION_ORIGIN;
  if (/%(?:2f|5c)/i.test(origin)) throw new Error('Invalid Session Ingest origin');
  // A local URL may name the container-facing Docker alias; only this Worker-side read converts
  // it to the loopback form the host reaches. Sandbox routing keeps its own target.
  const reachable = hostReachableTarget(origin);
  let url: URL;
  try {
    url = new URL(reachable);
  } catch {
    throw new Error('Invalid Session Ingest origin');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('Invalid Session Ingest origin');
  }
  const loopback = url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname);
  if (url.protocol !== 'https:' && !loopback) {
    throw new Error('Session Ingest origin must use HTTPS or loopback');
  }
  return url.toString().replace(/\/+$/, '');
}

/**
 * A short-lived HS256 internal-service assertion for one owner. It is the same shape the web app
 * mints for Session Ingest: no pepper claim, at most one hour, `session-ingest` audience.
 */
async function sessionIngestToken(
  env: EnvWithSecrets,
  ctx: SecretsExecutionContext | undefined,
  kiloUserId: string,
  organizationId: string | null
): Promise<string> {
  const secret = await readCloudAgentNextSecret(env, 'NEXTAUTH_SECRET', ctx);
  return new SignJWT({
    kiloUserId,
    version: KILO_TOKEN_VERSION,
    ...(organizationId === null ? {} : { organizationId }),
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setAudience(SESSION_INGEST_AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(`${SESSION_INGEST_TOKEN_LIFETIME_SECONDS}s`)
    .sign(new TextEncoder().encode(secret));
}

function failure(response: Response, operation: string): SessionIngestReadFailure {
  if (response.status === 401 || response.status === 403) {
    return { kind: 'denied', code: `${response.status}` };
  }
  logger
    .withFields({
      logTag: 'session_ingest_read',
      operation,
      status: response.status,
    })
    .warn('Session Ingest read failed');
  return { kind: 'unavailable', code: `http_${response.status}` };
}

async function sessionIngestRequest(
  env: EnvWithSecrets,
  ctx: SecretsExecutionContext | undefined,
  params: {
    operation: 'export' | 'messages';
    kiloUserId: string;
    organizationId: string | null;
    kiloSessionId: string;
    query?: Record<string, string>;
    signal?: AbortSignal;
  }
): Promise<Response> {
  const token = await sessionIngestToken(env, ctx, params.kiloUserId, params.organizationId);
  const search = new URLSearchParams(params.query);
  const query = search.size === 0 ? '' : `?${search.toString()}`;
  return fetch(
    `${sessionIngestOrigin(env)}/api/session/${encodeURIComponent(params.kiloSessionId)}/${params.operation}${query}`,
    {
      headers: { authorization: `Bearer ${token}` },
      signal: params.signal ?? AbortSignal.timeout(20_000),
    }
  );
}

/**
 * The stored snapshot (`info` + `messages`) of one Kilo session. `upToMessageId` is the inclusive
 * clone cut. A 404 is a session Session Ingest holds no transcript for; every other non-2xx is an
 * error the caller must surface.
 */
export async function readSessionIngestExport(
  env: EnvWithSecrets,
  ctx: SecretsExecutionContext | undefined,
  params: {
    kiloUserId: string;
    organizationId: string | null;
    kiloSessionId: string;
    upToMessageId?: string;
    signal?: AbortSignal;
  }
): Promise<SessionIngestExportResult> {
  let response: Response;
  try {
    response = await sessionIngestRequest(env, ctx, {
      operation: 'export',
      kiloUserId: params.kiloUserId,
      organizationId: params.organizationId,
      kiloSessionId: params.kiloSessionId,
      ...(params.upToMessageId === undefined
        ? {}
        : { query: { upToMessageId: params.upToMessageId } }),
      ...(params.signal === undefined ? {} : { signal: params.signal }),
    });
  } catch {
    return { kind: 'unavailable', code: 'fetch_failed' };
  }
  if (response.status === 404) {
    const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
    if (body?.error === 'clone_cut_not_found') return { kind: 'cut_not_found' };
    return { kind: 'missing' };
  }
  if (!response.ok || response.body === null) {
    await response.body?.cancel().catch(() => undefined);
    return failure(response, 'export');
  }
  return { kind: 'ok', response };
}

/**
 * One bounded page of the stored SDK message history and the session-level metadata of one Kilo
 * session. The response names the session; the caller must compare it before accepting the page.
 */
export async function readSessionIngestMessagesPage(
  env: EnvWithSecrets,
  ctx: SecretsExecutionContext | undefined,
  params: {
    kiloUserId: string;
    organizationId: string | null;
    kiloSessionId: string;
    limit: number;
    before?: string;
    signal?: AbortSignal;
  }
): Promise<
  { kind: 'ok'; page: SessionIngestMessagesPage } | { kind: 'missing' } | SessionIngestReadFailure
> {
  let response: Response;
  try {
    response = await sessionIngestRequest(env, ctx, {
      operation: 'messages',
      kiloUserId: params.kiloUserId,
      organizationId: params.organizationId,
      kiloSessionId: params.kiloSessionId,
      query: {
        limit: String(params.limit),
        ...(params.before === undefined ? {} : { before: params.before }),
      },
      ...(params.signal === undefined ? {} : { signal: params.signal }),
    });
  } catch {
    return { kind: 'unavailable', code: 'fetch_failed' };
  }
  if (response.status === 404) {
    await response.body?.cancel().catch(() => undefined);
    return { kind: 'missing' };
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return failure(response, 'messages');
  }
  const parsed = sessionIngestMessagesPageSchema.safeParse(await response.json().catch(() => null));
  if (!parsed.success) return { kind: 'unavailable', code: 'invalid_response' };
  return { kind: 'ok', page: parsed.data };
}
