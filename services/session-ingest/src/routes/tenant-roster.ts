import { Hono } from 'hono';
import { z } from 'zod';
import { extractBearerToken } from '@kilocode/worker-utils';
import { observeUserAuth } from '@kilocode/worker-utils/user-auth-observation';
import { KILO_CLI_CLIENT_ID } from '@kilocode/uts-contracts';
import { getTenantConnection, ROSTER_GRANT_HEADER } from '../dos/TenantConnectionDO';
import type { Env } from '../env';
import { requestContext } from '../request-context';
import { admitVerifiedUtsUser } from '../services/uts-user-admission';
import { rosterGrantSchema } from '../types/tenant-roster';
import { developmentUserGate, userBearerEnv, userGate } from '../uts-user-gate';

const tenantSchema = z.union([z.literal('personal'), z.uuid()]);

export const tenantRosterApi = new Hono<{ Bindings: Env }>().get(
  '/api/user/cli/roster',
  async c => {
    c.header('cache-control', 'no-store');
    if (c.req.header('Upgrade')?.toLowerCase() !== 'websocket') {
      return c.json({ error: 'Expected WebSocket upgrade' }, 426);
    }
    const tenant = tenantSchema.safeParse(c.req.header('X-Kilo-Roster-Tenant'));
    if (
      !tenant.success ||
      c.req.query('token') !== undefined ||
      c.req.query('ticket') !== undefined
    ) {
      return c.json({ error: 'Invalid roster selection' }, 400);
    }
    const organizationId = tenant.data === 'personal' ? null : tenant.data;
    const gate = c.env.WORKER_ENV === 'development' ? developmentUserGate : userGate;
    const ctx = requestContext(c);
    const decision = await gate.decide(
      extractBearerToken(c.req.header('Authorization')),
      userBearerEnv(c.env),
      'live-register',
      promise => ctx?.waitUntil(promise),
      organizationId ?? undefined
    );
    if (decision.kind === 'refused') return decision.response;
    if (decision.kind !== 'uts') return c.json({ error: 'Unauthorized' }, 401);
    const { caller, claims } = decision;
    if (caller.clientId !== KILO_CLI_CLIENT_ID || caller.org !== organizationId) {
      return c.json({ error: 'Unauthorized' }, 403);
    }
    const grant = rosterGrantSchema.safeParse({
      sub: caller.userId,
      sid: caller.sessionId,
      issuedAt: claims.iat,
      expiresAt: claims.exp,
      ...(decision.kid !== undefined && { kid: decision.kid }),
      organizationId,
    });
    if (!grant.success) return c.json({ error: 'Unauthorized' }, 401);
    const admission = await admitVerifiedUtsUser({
      connectionString: c.env.HYPERDRIVE.connectionString,
      userId: caller.userId,
      organizationId,
      claims,
    });
    if (admission.kind === 'unavailable') {
      return c.json({ error: 'Roster unavailable' }, 503, { 'retry-after': '5' });
    }
    if (admission.kind === 'expired') return c.json({ error: 'Unauthorized' }, 401);
    if (admission.kind === 'sso_required') return c.json({ error: 'sso_required' }, 403);
    if (admission.kind !== 'admitted') return c.json({ error: 'Unauthorized' }, 403);
    observeUserAuth('session-ingest', 'live-register', 'uts');
    return getTenantConnection(c.env, caller.userId, organizationId).fetch(
      'https://tenant-roster.internal/connect',
      {
        headers: {
          Upgrade: 'websocket',
          [ROSTER_GRANT_HEADER]: JSON.stringify(grant.data),
        },
      }
    );
  }
);
