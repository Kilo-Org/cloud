import {
  cloudAgentRunnerAuthorizationSchema,
  cloudAgentSyncAuthorizationSchema,
  cloudAgentSyncUploadSession,
  isCloudAgentSyncHandle,
  RUNTIME_PROXY_ORIGIN_HEADER,
  type CloudAgentSyncAuthorizationBinding,
  type CloudAgentRunnerAuthorization,
} from '@kilocode/worker-utils/cloud-agent-session-sync';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import { withTimeout } from '@kilocode/worker-utils';
import type { Principal } from './protocol';
import { jsonResponse } from './metrics';

export type CloudAgentUploadEnv = {
  CLOUD_AGENT_SYNC_AUTH?: CloudAgentSyncAuthorizationBinding;
};

function failure(status: number, code: string, message: string): Response {
  return jsonResponse(
    { error: { code, message, retryable: status === 503 } },
    {
      status,
      headers: {
        'Cache-Control': 'no-store',
        ...(status === 503 ? { 'Retry-After': '3' } : {}),
      },
    }
  );
}

function dependencyFailureReason(error: unknown): 'deadline' | 'runtime_abort' | 'other' {
  if (!(error instanceof Error)) return 'other';
  const { message } = error;
  if (
    message === 'Cloud Agent upload authorization timed out' ||
    message === 'Native session ownership lookup timed out' ||
    message === 'Durable Object retry deadline exceeded'
  ) {
    return 'deadline';
  }
  if (
    /^(?:The )?Workers runtime canceled this request because it detected (?:the Worker code had hung\.?|that your Worker's code had hung and would never generate a response\.(?: Refer to: .*)?)$/.test(
      message
    )
  ) {
    return 'runtime_abort';
  }
  return 'other';
}

async function resolve(
  env: CloudAgentUploadEnv,
  input: { handle: string; sessionID?: string; originProof?: string }
) {
  if (!env.CLOUD_AGENT_SYNC_AUTH)
    return failure(503, 'auth_unavailable', 'Cloud Agent upload authorization is unavailable');
  const { originProof, ...credential } = input;
  try {
    const result = await withTimeout(
      env.CLOUD_AGENT_SYNC_AUTH.authorizeUpload({
        ...credential,
        // Older Cloud Agent bindings reject unknown fields, including undefined ones.
        ...(originProof === undefined ? {} : { originProof }),
      }),
      5_000,
      'Cloud Agent upload authorization timed out'
    );
    if (result === null)
      return failure(401, 'invalid_credential', 'The Cloud Agent credential is invalid or expired');
    const parsed = cloudAgentSyncAuthorizationSchema.safeParse(result);
    if (!parsed.success || parsed.data.expiresAt <= Date.now())
      return failure(503, 'auth_unavailable', 'Cloud Agent upload authorization is unavailable');
    return parsed.data;
  } catch (error) {
    console.error('Session sync auth dependency failure', {
      operation: 'cloud-agent-upload',
      errorClass: error instanceof Error ? error.name : typeof error,
      reason: dependencyFailureReason(error),
    });
    return failure(503, 'auth_unavailable', 'Cloud Agent upload authorization is unavailable');
  }
}

function principal(authorization: { userID: string; organizationID?: string }): Principal {
  return {
    userID: authorization.userID,
    tenant: authorization.organizationID
      ? { type: 'organization', id: authorization.organizationID }
      : { type: 'user', id: authorization.userID },
  };
}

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
): Promise<Principal | Response | undefined> {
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
  return authorization instanceof Response ? authorization : principal(authorization);
}

export async function authorizeCloudAgentPresenceRunner(
  request: Request,
  env: CloudAgentUploadEnv,
  handle: string,
  role: 'viewer' | 'runner' | 'controller'
): Promise<
  | {
      principal: Principal;
      expiresAt: number;
      instanceID: CloudAgentRunnerAuthorization['instanceID'];
    }
  | Response
> {
  const reject = (status: number, code: string, reason: string, message: string) => {
    console.warn({ event: 'cloud_agent_presence_runner_denied', reason, code });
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
