import {
  cloudAgentRunnerAuthorizationSchema,
  cloudAgentSyncAuthorizationSchema,
  cloudAgentSyncUploadRetrySchema,
  cloudAgentSyncUploadSession,
  isCloudAgentSyncHandle,
  RUNTIME_PROXY_ORIGIN_HEADER,
  type CloudAgentSyncAuthorizationBinding,
  type CloudAgentRunnerAuthorization,
  type HostedProducer,
  type SessionSyncLiveRole,
} from '@kilocode/worker-utils/cloud-agent-session-sync';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import { clientGeoContext, networkIdentity } from '@kilocode/worker-utils/client-geo';
import { withTimeout } from '@kilocode/worker-utils';
import type { Principal } from './protocol';
import { jsonResponse } from './metrics';
import { clientGeoHashKey, type SessionSyncSecretsEnv } from './secrets';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';

import { RETRY_AFTER } from './http-error';

export type CloudAgentUploadEnv = Partial<SessionSyncSecretsEnv> & {
  CLOUD_AGENT_SYNC_AUTH?: CloudAgentSyncAuthorizationBinding;
};

/**
 * The Cloud Agent binding caps its own upload authorization at 4.5 s; leave room for a cold
 * Worker start and the RPC hop without outlasting the SDK's 15 s request deadline.
 */
export const CLOUD_AGENT_UPLOAD_AUTHORIZATION_TIMEOUT_MS = 7_000;

/** Repeated denials from one network and reason log at most once per window. */
const PRESENCE_DENIAL_LOG_INTERVAL_MS = 60_000;
const PRESENCE_DENIAL_LOG_MAX_KEYS = 64;
const presenceDenialLogAt = new Map<string, number>();
let presenceThrottleSalt: bigint | undefined;

/** Test seam: forgets the presence-runner denial log throttle state. */
export function resetPresenceDenialLogThrottle(): void {
  presenceDenialLogAt.clear();
}

function throttleNetworkToken(request: Request): string {
  const rawIp =
    request.headers.get('cf-connecting-ip')?.trim() ||
    request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
    null;
  const network = networkIdentity(rawIp);
  if (network !== null) {
    if (presenceThrottleSalt === undefined) {
      presenceThrottleSalt = crypto.getRandomValues(new BigUint64Array(1))[0] ?? 0n;
    }
    let hash = 0xcbf29ce484222325n ^ presenceThrottleSalt;
    for (let i = 0; i < network.length; i += 1) {
      hash ^= BigInt(network.charCodeAt(i));
      hash = BigInt.asUintN(64, hash * 0x100000001b3n);
    }
    return hash.toString(36);
  }
  const cf = (request as Request & { cf?: { asn?: unknown; country?: unknown } }).cf;
  const asn = typeof cf?.asn === 'number' ? String(cf.asn) : '-';
  const country = typeof cf?.country === 'string' ? cf.country : '-';
  return `${asn}:${country}`;
}

function shouldLogPresenceDenial(key: string, now: number): boolean {
  const last = presenceDenialLogAt.get(key);
  if (last !== undefined && now - last < PRESENCE_DENIAL_LOG_INTERVAL_MS) return false;
  if (presenceDenialLogAt.size >= PRESENCE_DENIAL_LOG_MAX_KEYS) {
    for (const [other, at] of presenceDenialLogAt) {
      if (now - at >= PRESENCE_DENIAL_LOG_INTERVAL_MS) presenceDenialLogAt.delete(other);
    }
    if (presenceDenialLogAt.size >= PRESENCE_DENIAL_LOG_MAX_KEYS) {
      const oldest = presenceDenialLogAt.keys().next().value;
      if (oldest !== undefined) presenceDenialLogAt.delete(oldest);
    }
  }
  presenceDenialLogAt.set(key, now);
  return true;
}

function failure(status: number, code: string, message: string): Response {
  return jsonResponse(
    { error: { code, message, retryable: status === 503 } },
    {
      status,
      headers: {
        'Cache-Control': 'no-store',
        ...(status === 503 ? { 'Retry-After': RETRY_AFTER.service_overloaded } : {}),
      },
    }
  );
}

async function resolve(
  env: CloudAgentUploadEnv,
  input: { handle: string; sessionID?: string; originProof?: string }
) {
  if (!env.CLOUD_AGENT_SYNC_AUTH)
    return failure(503, 'auth_unavailable', 'Cloud Agent upload authorization is unavailable');
  const { originProof, ...credential } = input;
  const startedAt = Date.now();
  let timedOut = false;
  try {
    const result = await withTimeout(
      env.CLOUD_AGENT_SYNC_AUTH.authorizeUpload({
        ...credential,
        // Older Cloud Agent bindings reject unknown fields, including undefined ones.
        ...(originProof === undefined ? {} : { originProof }),
      }),
      CLOUD_AGENT_UPLOAD_AUTHORIZATION_TIMEOUT_MS,
      'Cloud Agent upload authorization timed out',
      () => {
        timedOut = true;
      }
    );
    if (result === null)
      return failure(401, 'invalid_credential', 'The Cloud Agent credential is invalid or expired');
    const retry = cloudAgentSyncUploadRetrySchema.safeParse(result);
    if (retry.success) {
      // Pending descendant lineage is the designed retry, not an auth dependency outage.
      console.warn({
        event: 'session_sync_cloud_agent_upload_authorization_retry',
        operation: 'cloud-agent-upload',
        retryable: retry.data.retryable,
        durationMs: Date.now() - startedAt,
      });
      return failure(503, 'auth_unavailable', 'Cloud Agent upload authorization is unavailable');
    }
    const parsed = cloudAgentSyncAuthorizationSchema.safeParse(result);
    if (!parsed.success || parsed.data.expiresAt <= Date.now())
      return failure(503, 'auth_unavailable', 'Cloud Agent upload authorization is unavailable');
    return parsed.data;
  } catch (error) {
    const { errorClass, reason } = classifyDependencyError(error, timedOut);
    console.error('Session sync auth dependency failure', {
      operation: 'cloud-agent-upload',
      errorClass,
      reason,
      durationMs: Date.now() - startedAt,
    });
    return failure(503, 'auth_unavailable', 'Cloud Agent upload authorization is unavailable');
  }
}

function classifyDependencyError(
  error: unknown,
  timedOut: boolean
): { errorClass: string; reason: 'deadline' | 'dependency_timeout' | 'binding_error' } {
  const errorClass =
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    typeof error.name === 'string' &&
    error.name.length > 0
      ? error.name
      : error instanceof Error
        ? error.name
        : typeof error;
  if (timedOut) return { errorClass, reason: 'deadline' };
  const message =
    typeof error === 'object' &&
    error !== null &&
    'message' in error &&
    typeof error.message === 'string'
      ? error.message
      : '';
  const isDependencyTimeout =
    errorClass === 'TimeoutError' || /\b(?:timed out|timeout|deadline exceeded)\b/i.test(message);
  return { errorClass, reason: isDependencyTimeout ? 'dependency_timeout' : 'binding_error' };
}

function principal(authorization: { userID: string; organizationID?: string }): Principal {
  return {
    userID: authorization.userID,
    tenant: authorization.organizationID
      ? { type: 'organization', id: authorization.organizationID }
      : { type: 'user', id: authorization.userID },
  };
}

/**
 * The authenticated runtime allocation. Both fields stay optional so an older binding keeps working
 * on local idle sessions; a hosted write requires both, because a same-allocation wrapper restart
 * changes only the epoch.
 */
function hostedProducer(authorization: HostedProducer): HostedProducer {
  return {
    ...(authorization.allocationID === undefined
      ? {}
      : { allocationID: authorization.allocationID }),
    ...(authorization.producerEpoch === undefined
      ? {}
      : { producerEpoch: authorization.producerEpoch }),
  };
}

export type CloudAgentUpload = { principal: Principal; hostedProducer: HostedProducer };

export async function exchangeCloudAgentUpload(
  token: string,
  organizationID: string | undefined,
  env: CloudAgentUploadEnv,
  originProof?: string
): Promise<Response | undefined> {
  if (!isCloudAgentSyncHandle(token)) return undefined;
  const authorization = await resolve(env, { handle: token, originProof });
  if (authorization instanceof Response) return authorization;
  if (authorization.organizationID !== organizationID)
    return failure(
      403,
      'organization_access_denied',
      'The Cloud Agent organization does not match'
    );
  // The opaque handle is not a tenant-wide sync grant. Every upload resolves it again.
  return jsonResponse(
    {
      version: 1,
      token,
      expiresAt: new Date(Math.min(authorization.expiresAt, Date.now() + 300_000)).toISOString(),
      ...principal(authorization),
    },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}

export async function authorizeCloudAgentUpload(
  request: Request,
  env: CloudAgentUploadEnv
): Promise<CloudAgentUpload | Response | undefined> {
  const token = extractBearerToken(request.headers.get('Authorization'));
  if (!token || !isCloudAgentSyncHandle(token)) return undefined;
  const url = new URL(request.url);
  const sessionID = url.search ? null : cloudAgentSyncUploadSession(request.method, url.pathname);
  if (sessionID === null)
    return failure(403, 'upload_only', 'Cloud Agent credentials permit session uploads only');
  const authorization = await resolve(env, {
    handle: token,
    sessionID,
    originProof: request.headers.get(RUNTIME_PROXY_ORIGIN_HEADER) ?? undefined,
  });
  if (authorization instanceof Response) return authorization;
  return {
    principal: principal(authorization),
    hostedProducer: hostedProducer(authorization),
  };
}

export async function authorizeCloudAgentPresenceRunner(
  request: Request,
  env: CloudAgentUploadEnv,
  handle: string,
  role: SessionSyncLiveRole,
  ctx?: SecretsExecutionContext
): Promise<
  | {
      principal: Principal;
      expiresAt: number;
      instanceID: CloudAgentRunnerAuthorization['instanceID'];
    }
  | Response
> {
  // The context is built only when a rejection is considered, and the line is scheduled rather
  // than awaited: a cold STS bundle must not delay the refusal it describes. Repeated denials from
  // one network and reason log once per window so a hammering client cannot flood logs. A minted
  // ticket costs nothing at all.
  const reject = (status: number, code: string, reason: string, message: string) => {
    const throttleKey = `${reason}|${code}|${throttleNetworkToken(request)}`;
    if (shouldLogPresenceDenial(throttleKey, Date.now())) {
      const log = (async () => {
        const context = await clientGeoContext(request, {
          hashKey: await clientGeoHashKey(env, ctx),
        });
        console.warn({
          event: 'cloud_agent_presence_runner_denied',
          reason,
          code,
          ...context,
        });
      })();
      if (ctx !== undefined) ctx.waitUntil(log);
      else void log;
    }
    return failure(status, code, message);
  };
  const invalid = (reason: string) =>
    reject(401, 'invalid_credential', reason, 'The Cloud Agent credential is invalid or expired');
  const unavailable = (reason: string) =>
    reject(503, 'auth_unavailable', reason, 'Cloud Agent runner authorization is unavailable');
  if (role !== 'runner') {
    return reject(403, 'runner_only', 'role', 'Cloud Agent credentials permit runner tickets only');
  }
  const originProof = request.headers.get(RUNTIME_PROXY_ORIGIN_HEADER);
  if (!originProof) return invalid('proof_missing');
  try {
    const authorization = env.CLOUD_AGENT_SYNC_AUTH?.authorizePresenceRunner?.({
      handle,
      originProof,
    });
    if (!authorization) return unavailable('binding_missing');
    const result = await withTimeout(
      authorization,
      5_000,
      'Cloud Agent runner authorization timed out'
    );
    if (result === null) return invalid('authorization_denied');
    const parsed = cloudAgentRunnerAuthorizationSchema.safeParse(result);
    if (!parsed.success) return unavailable('binding_result_invalid');
    const expiresAt = Math.floor(parsed.data.expiresAt / 1000);
    if (expiresAt <= Math.floor(Date.now() / 1000)) return invalid('credential_expired');
    return { principal: principal(parsed.data), expiresAt, instanceID: parsed.data.instanceID };
  } catch {
    return unavailable('binding_failed');
  }
}
