import type { Context } from 'hono';
import { decodeJwt, decodeProtectedHeader } from 'jose';
import { z } from 'zod';
import { MAX_AUTHORIZATION_LENGTH } from '@kilocode/verify';
import { extractBearerToken } from '@kilocode/worker-utils';
import { findKiloUserPepper } from '@kilocode/worker-utils/kilo-token-auth';
import { signModernKiloToken } from '@kilocode/worker-utils/kilo-token-policy';
import { CLOUD_AGENT_NEXT_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import {
  createUtsUserGate,
  userBearerAcceptance,
  userBearerFamily,
  type UtsUserRoute,
} from '@kilocode/worker-uts-auth';
import type { HonoContext } from '../hono-context.js';
import type { HostedTenant } from '../hosted-tenant.js';
import { logger } from '../logger.js';
import { requestContext } from '../request-context.js';
import { readCloudAgentNextSecret } from '../secrets.js';

const CLI_CLIENT = 'kilo-cli';
const procedures: Readonly<Record<string, 'read' | 'write' | 'delete'>> = {
  'GET /trpc/listHostedWorkspaces': 'read',
  'GET /trpc/getHostedWorkspace': 'read',
  'GET /trpc/getHostedWorkspaceStatus': 'read',
  'GET /trpc/listHostedWorkspaceRepositories': 'read',
  'GET /trpc/getHostedWorkspaceChanges': 'read',
  'GET /trpc/getHostedWorkspaceChangeFile': 'read',
  'GET /trpc/getHostedWorkspacePullRequest': 'read',
  'GET /trpc/getHostedWorkspacePullRequestFile': 'read',
  'GET /trpc/listHostedWorkspaceProfiles': 'read',
  'GET /trpc/getHostedTurnResult': 'read',
  'POST /trpc/start': 'write',
  'POST /trpc/send': 'write',
  'POST /trpc/createHostedWorkspace': 'write',
  'POST /trpc/createHostedWorkspaceSession': 'write',
  'POST /trpc/continueHostedWorkspace': 'write',
  'POST /trpc/refreshHostedWorkspacePullRequest': 'write',
  'POST /trpc/refreshHostedWorkspaceChanges': 'write',
  'POST /trpc/setHostedWorkspacePersonalDefaultProfile': 'write',
  'POST /trpc/clearHostedWorkspacePersonalDefaultProfile': 'write',
  'POST /trpc/deleteWorktree': 'delete',
};

// These act for the caller's personal sessions only. An organization header is refused here,
// before any session read or queue write; without one, the `org: 'forbidden'` route contract
// already refuses a credential that carries an organization claim.
const personalOnlyOperations: ReadonlySet<string> = new Set([
  'GET /trpc/getHostedTurnResult',
  'POST /trpc/send',
]);

const scopes = {
  read: 'cloud-agent-next:sessions.read',
  write: 'cloud-agent-next:sessions.write',
  delete: 'cloud-agent-next:sessions.delete',
} as const;

// A request that names no organization needs a personal token. One that names an organization
// needs a token bound to it: the mint checked the membership, and the gate compares the claim
// with the request, so the derived credential only ever carries a verified organization.
const gate = createUtsUserGate({
  audience: CLOUD_AGENT_NEXT_AUDIENCE,
  routes: {
    read: { scope: scopes.read, requiresSession: true, org: 'forbidden' },
    write: { scope: scopes.write, requiresSession: true, org: 'forbidden' },
    delete: { scope: scopes.delete, requiresSession: true, org: 'forbidden' },
    'read.org': { scope: scopes.read, requiresSession: true, org: 'required' },
    'write.org': { scope: scopes.write, requiresSession: true, org: 'required' },
    'delete.org': { scope: scopes.delete, requiresSession: true, org: 'required' },
  } satisfies Record<string, UtsUserRoute>,
});

function operation(method: string, url: URL) {
  const { pathname } = url;
  if (pathname.startsWith('/trpc/')) {
    if (url.searchParams.has('batch') || (method === 'POST' && url.search !== '')) return;
    return procedures[`${method} ${pathname}`];
  }
  if (
    method === 'GET' &&
    /^\/kilo\/(?:session(?:\/[\w-]+(?:\/(?:message|todo|diff))?)?|question|permission|event|cloud-agent\/event)$/.test(
      pathname
    )
  )
    return 'read';
  if (
    method === 'POST' &&
    /^\/kilo\/(?:session\/[\w-]+\/(?:prompt_async|abort|command)|question\/[\w-]+\/(?:reply|reject)|permission\/[\w-]+\/reply)$/.test(
      pathname
    )
  )
    return 'write';
}

const headers = { 'Cache-Control': 'no-store' };
const refusal = (status: number, message: string) => new Response(message, { status, headers });
const organization = z.uuid();

/** A routing hint only. The gate verifies all claims before the caller can reach a handler. */
function isHostedCliToken(token: string): boolean {
  if (userBearerFamily(token) !== 'uts') return false;
  try {
    const claims = decodeJwt(token);
    return claims.aud === CLOUD_AGENT_NEXT_AUDIENCE && claims.client_id === CLI_CLIENT;
  } catch {
    return false;
  }
}

export async function hostedCliAuth(c: Context<HonoContext>, url: URL) {
  const mode = c.env.USER_BEARER_ACCEPT;
  if (!userBearerAcceptance(mode)?.uts) return;
  const authorization = c.req.header('authorization');
  if (!authorization || authorization.length > MAX_AUTHORIZATION_LENGTH) return;
  const token = extractBearerToken(authorization);
  if (!token || !isHostedCliToken(token)) return;

  const operationKey = `${c.req.method} ${url.pathname}`;
  const route = operation(c.req.method, url);
  if (!route) {
    logger
      .withFields({
        event: 'cloud_agent_next_hosted_cli_refused',
        operation: operationKey,
        reason: 'operation_not_permitted',
      })
      .warn('Hosted CLI operation refused');
    return refusal(403, 'Credential does not permit this hosted operation');
  }
  const rawOrg = c.req.header('x-kilocode-organizationid');
  const requestOrg =
    rawOrg === undefined ? undefined : organization.safeParse(rawOrg.toLowerCase()).data;
  if (rawOrg !== undefined && requestOrg === undefined) {
    return refusal(400, 'Invalid organization id');
  }
  if (rawOrg !== undefined && personalOnlyOperations.has(operationKey)) {
    logger
      .withFields({
        event: 'cloud_agent_next_hosted_cli_refused',
        operation: operationKey,
        reason: 'organization_not_permitted',
      })
      .warn('Hosted CLI operation refused');
    return refusal(403, 'Credential does not permit this hosted operation');
  }
  const ctx = requestContext(c);
  try {
    const feedEnv = { mode, environment: c.env.ENVIRONMENT, feed: c.env.UTS_FEED };
    const waitUntil = (promise: Promise<unknown>) => ctx?.waitUntil(promise);
    const decision =
      requestOrg === undefined
        ? await gate.decide(token, feedEnv, route, waitUntil)
        : await gate.decide(token, feedEnv, `${route}.org`, waitUntil, requestOrg);
    if (decision.kind === 'refused') {
      logger
        .withFields({
          event: 'cloud_agent_next_hosted_cli_refused',
          operation: operationKey,
          reason: decision.reason,
        })
        .warn('Hosted CLI operation refused');
      return decision.response;
    }
    if (decision.kind !== 'uts' || decision.caller.clientId !== CLI_CLIENT) {
      return refusal(403, 'Credential does not permit this hosted operation');
    }
    const { userId, org } = decision.caller;
    const account = await findKiloUserPepper(c.env.HYPERDRIVE.connectionString, userId);
    if (!account || account.blocked) return refusal(401, 'Invalid or expired token');

    // This compatibility credential stays behind the Worker boundary. Its audience is also the
    // audience of the Web balance receiver used by the existing session/runtime handlers.
    const now = new Date();
    const expiresInSeconds = decision.claims.exp - Math.floor(now.getTime() / 1000);
    if (expiresInSeconds <= 0) return refusal(401, 'Invalid or expired token');
    const secret = await readCloudAgentNextSecret(c.env, 'NEXTAUTH_SECRET', ctx);
    if (!secret)
      return refusal(503, 'Hosted authentication is temporarily unavailable; retry the operation');
    const control = await signModernKiloToken({
      userId,
      pepper: account.pepper,
      secret,
      env: c.env.ENVIRONMENT,
      audience: CLOUD_AGENT_NEXT_AUDIENCE,
      tokenPurpose: 'human-api',
      credentialExchange: false,
      expiresInSeconds,
      now,
      extra: {
        organizationId: org ?? undefined,
        tokenSource: 'cloud-agent',
        runtimeAdmission: {
          source: 'user',
          authorizationUserId: userId,
          authorizationPepper: account.pepper,
        },
      },
    });
    const tenant: HostedTenant = { organizationId: org ?? null };
    const stream = url.pathname === '/kilo/event' || url.pathname === '/kilo/cloud-agent/event';
    if (!stream) return { userId, token: control.token, tenant, bindStream: undefined };
    // The stream outlives this admission: recheck the verified token against the revocation feed,
    // which must stay fresh within 60 s, without verifying the bearer again.
    const { kid } = decodeProtectedHeader(token);
    if (typeof kid !== 'string') return refusal(401, 'Invalid or expired token');
    const record = {
      sub: userId,
      sid: decision.caller.sessionId,
      issuedAt: decision.claims.iat,
      kid,
    };
    return {
      userId,
      token: control.token,
      tenant,
      bindStream: (response: Response) =>
        bindStream(
          response,
          decision.claims.exp * 1000,
          async () => (await gate.checkAdmitted(record, feedEnv, waitUntil)).ok
        ),
    };
  } catch {
    return refusal(503, 'Hosted authentication is temporarily unavailable; retry the operation');
  }
}

function bindStream(
  response: Response,
  expiresAt: number,
  active: () => Promise<boolean>
): Response {
  if (!response.ok || !response.body) return response;
  const reader: ReadableStreamDefaultReader<unknown> = response.body.getReader();
  let stopped = false;
  let expiry: ReturnType<typeof setTimeout>;
  let recheck: ReturnType<typeof setTimeout>;
  function stop() {
    if (stopped) return false;
    stopped = true;
    clearTimeout(expiry);
    clearTimeout(recheck);
    void reader.cancel().catch(() => undefined);
    return true;
  }
  return new Response(
    new ReadableStream<Uint8Array>(
      {
        start(controller) {
          const close = () => {
            if (stop()) controller.close();
          };
          const check = async () => {
            if (!(await active().catch(() => false))) close();
            if (!stopped) recheck = setTimeout(check, 1000);
          };
          expiry = setTimeout(close, Math.max(0, expiresAt - Date.now()));
          recheck = setTimeout(check, 1000);
        },
        async pull(controller) {
          try {
            const result = await reader.read();
            if (stopped) return;
            if (result.done || Date.now() >= expiresAt || !(await active())) {
              if (stop()) controller.close();
            } else if (!stopped) {
              if (!(result.value instanceof Uint8Array))
                throw new TypeError('Expected event bytes');
              controller.enqueue(result.value);
            }
          } catch (error) {
            if (stop()) controller.error(error);
          }
        },
        cancel() {
          stop();
        },
      },
      { highWaterMark: 0 }
    ),
    response
  );
}
