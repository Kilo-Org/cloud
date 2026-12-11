import { Hono } from 'hono';
import { z } from 'zod';
import { getWorkerDb } from '@kilocode/db/client';
import { extractBearerToken, hasEffectiveOrganizationAccess } from '@kilocode/worker-utils';
import { KILO_CLI_CLIENT_ID, isInteractiveUserUtsGrant } from '@kilocode/uts-contracts';
import { findKiloUserPepper } from '@kilocode/worker-utils/kilo-token-auth';
import { readInteractiveOrganizationAccess } from '@kilocode/worker-utils/organization-sso';
import { getTenantConnection, ROSTER_GRANT_HEADER } from '../dos/TenantConnectionDO';
import type { Env } from '../env';
import { requestContext } from '../request-context';
import { liveRosterEnabled } from '../services/live-roster';
import { developmentUserGate, userBearerEnv, userGate } from '../uts-user-gate';

const tenantSchema = z.union([z.literal('personal'), z.uuid()]);

export const tenantRosterApi = new Hono<{ Bindings: Env }>().get(
  '/api/user/cli/roster',
  async c => {
    c.header('cache-control', 'no-store');
    if (!liveRosterEnabled(c.env)) return c.notFound();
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
    const connectionString = c.env.HYPERDRIVE.connectionString;
    try {
      const account = await findKiloUserPepper(connectionString, caller.userId);
      if (!account || account.blocked) return c.json({ error: 'Unauthorized' }, 403);
      if (organizationId !== null && isInteractiveUserUtsGrant(claims)) {
        const access = await readInteractiveOrganizationAccess(getWorkerDb(connectionString), {
          kiloUserId: caller.userId,
          organizationId,
          amr: claims.amr,
          ...(claims.org !== undefined && { tokenOrganizationId: claims.org }),
          ...(claims.sso_org !== undefined && { ssoOrganizationId: claims.sso_org }),
        });
        if (access === 'not_member') return c.json({ error: 'Unauthorized' }, 403);
        if (access === 'sso_required') return c.json({ error: 'sso_required' }, 403);
      } else if (
        organizationId !== null &&
        !(await hasEffectiveOrganizationAccess(getWorkerDb(connectionString), {
          kiloUserId: caller.userId,
          organizationId,
        }))
      ) {
        return c.json({ error: 'Unauthorized' }, 403);
      }
    } catch {
      return c.json({ error: 'Roster unavailable' }, 503, { 'retry-after': '5' });
    }
    if (claims.exp * 1000 <= Date.now()) return c.json({ error: 'Unauthorized' }, 401);
    return getTenantConnection(c.env, caller.userId, caller.org).fetch(
      'https://tenant-roster.internal/connect',
      {
        headers: {
          Upgrade: 'websocket',
          [ROSTER_GRANT_HEADER]: JSON.stringify({
            sub: caller.userId,
            sid: caller.sessionId,
            issuedAt: claims.iat,
            expiresAt: claims.exp,
            ...(decision.kid !== undefined && { kid: decision.kid }),
            organizationId: caller.org,
          }),
        },
      }
    );
  }
);
