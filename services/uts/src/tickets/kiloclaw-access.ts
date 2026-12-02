import {
  KiloClawAccessConsumeSchema,
  KiloClawAccessTargetSchema,
  SessionHandleSchema,
  UTS_KILOCLAW_ACCESS_CONSUME_SCOPE,
  UTS_KILOCLAW_ACCESS_ISSUE_PATH,
  UTS_KILOCLAW_ACCESS_TTL_SECONDS,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import { Buffer } from 'node:buffer';
import { z } from 'zod';
import { authenticateWebClient } from '../bff/client-auth';
import type { WebClientDeps } from '../bff/deps';
import { handleRetryAfter } from '../bff/limits';
import {
  invalidClient,
  invalidSession,
  orgDenied,
  slowDown,
  webClientUnavailable,
} from '../bff/responses';
import { type WaitUntil, withIdentityStore } from '../db/client';
import type { UtsConfig } from '../env';
import { failureResponse, oauthError, temporarilyUnavailable } from '../oauth/errors';
import { readForm } from '../oauth/params';
import { readBoundedText } from '../request-body';
import { jsonResponse } from '../responses';
import type { ServiceTokenVerifier } from '../subjects/service-tokens';
import { randomCredential, sha256 } from '../token/credentials';

const Issued = z.object({
  outcome: z.enum(['issued', 'assertion_replay', 'invalid_session', 'org_denied']),
});
const Consumed = z.object({ consumed: z.boolean() });

export async function issueKiloClawAccessTicket(
  request: Request,
  deps: Pick<WebClientDeps, 'keys' | 'now' | 'windows'> & {
    config: Pick<UtsConfig, 'endpoints' | 'environment'>;
  },
  connectionString: string,
  context: WaitUntil
): Promise<Response> {
  if (request.method !== 'POST') {
    return oauthError('invalid_request', 405, 'use POST', { Allow: 'POST' });
  }
  try {
    const form = await readForm(request);
    if (form.status === 'invalid') return oauthError('invalid_request', 400, form.description);
    const now = deps.now();
    const authentication = await authenticateWebClient(
      form.params,
      await deps.keys(),
      `${deps.config.endpoints.issuer}${UTS_KILOCLAW_ACCESS_ISSUE_PATH}`,
      Math.floor(now / 1000)
    );
    if (authentication.status === 'unavailable') return webClientUnavailable();
    if (authentication.status !== 'authenticated') return invalidClient();
    const handle = form.params.one('session_handle');
    const instance = form.params.one('instance_id');
    const host = form.params.one('host');
    const org = form.params.one('org');
    if (
      handle.status !== 'present' ||
      instance.status !== 'present' ||
      host.status !== 'present' ||
      org.status === 'repeated'
    ) {
      return oauthError(
        'invalid_request',
        400,
        'session_handle, instance_id, host and optional org are required once'
      );
    }
    const session = SessionHandleSchema.safeParse(handle.value);
    const target = KiloClawAccessTargetSchema.safeParse({
      instance_id: instance.value,
      host: host.value,
      org: org.status === 'present' ? org.value : null,
    });
    if (!session.success || !target.success)
      return oauthError('invalid_request', 400, 'invalid handle or target');
    const handleHash = await sha256(session.data);
    const retryAfter = handleRetryAfter(
      deps.windows,
      Buffer.from(handleHash).toString('base64url'),
      now
    );
    if (retryAfter !== null) return slowDown(retryAfter);

    const ticket = randomCredential();
    const ticketHash = await sha256(ticket);
    const { jkt, jti, expiresAt } = authentication.assertion;
    const row = await withIdentityStore(connectionString, context, store =>
      store.maybeOne(
        {
          text: 'SELECT uts.issue_kiloclaw_access_ticket($1, $2, $3, $4, $5, $6, $7, $8, $9) AS outcome',
          values: [
            deps.config.environment,
            handleHash,
            jkt,
            jti,
            expiresAt,
            ticketHash,
            target.data.instance_id,
            target.data.host,
            target.data.org,
          ],
        },
        Issued
      )
    );
    if (row === null) return temporarilyUnavailable();
    switch (row.outcome) {
      case 'issued':
        return jsonResponse({ ticket, expires_in: UTS_KILOCLAW_ACCESS_TTL_SECONDS }, 200, {
          Pragma: 'no-cache',
        });
      case 'assertion_replay':
        return invalidClient();
      case 'invalid_session':
        return invalidSession();
      case 'org_denied':
        return orgDenied();
    }
  } catch (error) {
    return failureResponse(error, 'kiloclaw_access_issue');
  }
}

export async function consumeKiloClawAccessTicket(
  request: Request,
  environment: UtsEnvironment,
  callers: ServiceTokenVerifier,
  connectionString: string,
  context: WaitUntil
): Promise<Response> {
  if (request.method !== 'POST') {
    return oauthError('invalid_request', 405, 'use POST', { Allow: 'POST' });
  }
  const caller = await callers(
    request.headers.get('Authorization'),
    UTS_KILOCLAW_ACCESS_CONSUME_SCOPE
  );
  if (caller.status === 'unavailable') {
    return jsonResponse({ error: 'temporarily_unavailable' }, 503, {
      'Retry-After': String(caller.retryAfterSeconds),
    });
  }
  if (caller.status === 'invalid' || caller.status === 'missing') {
    return jsonResponse({ error: 'invalid_token' }, 401, { 'WWW-Authenticate': 'Bearer' });
  }
  if (caller.status !== 'verified' || caller.workload !== 'kiloclaw') {
    return jsonResponse({ error: 'insufficient_scope' }, 403);
  }
  try {
    const body = await readBoundedText(request.body, 1024);
    let value: unknown;
    try {
      value = body === null ? null : JSON.parse(body);
    } catch {
      value = null;
    }
    const input = KiloClawAccessConsumeSchema.safeParse(value);
    if (!input.success) return oauthError('invalid_request', 400, 'invalid ticket or target');
    const { ticket, instance_id, host, org, user_id } = input.data;
    const hash = await sha256(ticket);
    const row = await withIdentityStore(connectionString, context, store =>
      store.maybeOne(
        {
          text: 'SELECT uts.consume_kiloclaw_access_ticket($1, $2, $3, $4, $5, $6) AS consumed',
          values: [environment, hash, instance_id, host, org, user_id],
        },
        Consumed
      )
    );
    if (row === null) return temporarilyUnavailable();
    return row.consumed
      ? new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } })
      : jsonResponse({ error: 'not_found' }, 404);
  } catch (error) {
    return failureResponse(error, 'kiloclaw_access_consume');
  }
}
