import { logger } from '../logger.js';
import {
  readCloudAgentNextSecret,
  secretReadFailure,
  type CloudAgentNextSecretsEnv,
} from '../secrets.js';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import type { Env } from '../types.js';
import { parseSandboxLaunchBearer, verifySandboxLaunchCredential } from './credential.js';
import { getSandboxControlStub, isSandboxControlId } from './stub.js';
import { V1_TERMINAL_WRAPPER_PATH } from '../control-plane/sandbox/v1-terminals.js';
import {
  SANDBOX_TERMINAL_CAPABILITY_HEADER,
  sandboxTerminalIdSchema,
} from '../shared/sandbox-terminal-protocol.js';

export const SANDBOX_CONTROL_SECRET_READ_FAILED_LOG_TAG = 'sandbox_control_secret_read_failed';

export type SandboxControlSecretReadScope = 'wrapper_launch' | 'startup_failure';

export function reportSandboxControlSecretReadFailure(
  scope: SandboxControlSecretReadScope,
  error: unknown
): void {
  const failure = secretReadFailure(error);
  logger
    .withFields({
      logTag: SANDBOX_CONTROL_SECRET_READ_FAILED_LOG_TAG,
      scope,
      stage: 'secret_read',
      secretReason: failure?.reason ?? 'unclassified',
      retryable: failure?.retryable ?? false,
    })
    .error('Sandbox control authorization failed');
}

export function rejectSandboxWrapperUpgrade(): Response {
  const pair = new WebSocketPair();
  pair[1].accept();
  pair[1].send(JSON.stringify({ type: 'shutdown', reason: 'hello_rejected' }));
  pair[1].close(1008, 'shutdown');
  return new Response(null, { status: 101, webSocket: pair[0] });
}

export type SandboxLaunch = NonNullable<ReturnType<typeof verifySandboxLaunchCredential>>;

export type SandboxLaunchVerification =
  | { ok: true; launch: SandboxLaunch }
  | {
      ok: false;
      reason: 'invalid_bearer' | 'secret_unavailable' | 'invalid_credential';
    };

/**
 * Verifies the signed launch credential carried by an Authorization header for
 * one sandbox, reading NEXTAUTH_SECRET only after the bearer token parses, and
 * reports secret-read failures under the route's own scope.
 */
export async function verifySandboxLaunchAuthorization(
  authorization: string | null,
  env: CloudAgentNextSecretsEnv,
  sandboxId: string,
  scope: SandboxControlSecretReadScope,
  ctx?: SecretsExecutionContext
): Promise<SandboxLaunchVerification> {
  const token = parseSandboxLaunchBearer(authorization);
  if (token === null) return { ok: false, reason: 'invalid_bearer' };
  let secret: string;
  try {
    secret = await readCloudAgentNextSecret(env, 'NEXTAUTH_SECRET', ctx);
  } catch (error) {
    reportSandboxControlSecretReadFailure(scope, error);
    return { ok: false, reason: 'secret_unavailable' };
  }
  if (!secret) return { ok: false, reason: 'secret_unavailable' };
  const launch = verifySandboxLaunchCredential(token, secret);
  if (launch === null || launch.sandboxId !== sandboxId) {
    return { ok: false, reason: 'invalid_credential' };
  }
  return { ok: true, launch };
}

export type WrapperLaunchVerdict =
  | { ok: true; launch: SandboxLaunch }
  | { ok: false; refusal: Response | 'rejected' };

/**
 * The Worker-side check of a wrapper socket: the upgrade, the sandbox id and
 * the signed launch credential for that sandbox. A `rejected` verdict means a
 * credential that is present but not valid; each route answers it its own way.
 */
export async function verifyWrapperLaunch(
  request: Request,
  env: CloudAgentNextSecretsEnv,
  sandboxId: string,
  ctx?: SecretsExecutionContext
): Promise<WrapperLaunchVerdict> {
  if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
    return { ok: false, refusal: new Response('Expected WebSocket upgrade', { status: 426 }) };
  }
  if (!isSandboxControlId(sandboxId)) {
    return { ok: false, refusal: new Response('Invalid sandboxId', { status: 400 }) };
  }
  const verification = await verifySandboxLaunchAuthorization(
    request.headers.get('Authorization'),
    env,
    sandboxId,
    'wrapper_launch',
    ctx
  );
  if (verification.ok) return { ok: true, launch: verification.launch };
  if (verification.reason === 'invalid_bearer') {
    const refusal = new Response('Invalid or missing Authorization header', { status: 401 });
    return { ok: false, refusal };
  }
  if (verification.reason === 'secret_unavailable') {
    return { ok: false, refusal: new Response('Authentication unavailable', { status: 503 }) };
  }
  return { ok: false, refusal: 'rejected' };
}

export async function admitSandboxWrapperUpgrade(
  request: Request,
  env: Pick<Env, 'NEXTAUTH_SECRET' | 'SANDBOX_CONTROL'>,
  sandboxId: string,
  ctx?: SecretsExecutionContext
): Promise<Response> {
  const verdict = await verifyWrapperLaunch(request, env, sandboxId, ctx);
  if (!verdict.ok) {
    return verdict.refusal === 'rejected' ? rejectSandboxWrapperUpgrade() : verdict.refusal;
  }
  return getSandboxControlStub(env, sandboxId).fetch(request);
}

/**
 * Admits the wrapper's dial-back for one sandbox v1 terminal. The Worker checks the signed
 * launch credential, as for the control socket; the Sandbox DO then checks the single-use
 * capability against the client connection waiting for it. The request to the DO is new: only
 * the upgrade and the capability go on.
 */
export async function admitSandboxTerminalUpgrade(
  request: Request,
  env: Pick<Env, 'NEXTAUTH_SECRET' | 'SANDBOX_CONTROL'>,
  sandboxId: string,
  terminalId: string,
  ctx?: SecretsExecutionContext
): Promise<Response> {
  const verdict = await verifyWrapperLaunch(request, env, sandboxId, ctx);
  if (!verdict.ok) {
    return verdict.refusal === 'rejected'
      ? new Response('Terminal refused', { status: 403 })
      : verdict.refusal;
  }
  const terminal = sandboxTerminalIdSchema.safeParse(terminalId);
  const capability = request.headers.get(SANDBOX_TERMINAL_CAPABILITY_HEADER);
  if (!terminal.success || capability === null) return new Response('Not found', { status: 404 });
  const headers = new Headers({
    Upgrade: 'websocket',
    [SANDBOX_TERMINAL_CAPABILITY_HEADER]: capability,
  });
  return getSandboxControlStub(env, sandboxId).fetch(
    new Request(`https://sandbox-control${V1_TERMINAL_WRAPPER_PATH}${terminal.data}`, { headers })
  );
}
