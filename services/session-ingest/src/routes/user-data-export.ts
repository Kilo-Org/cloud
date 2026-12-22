import { storedSessionIdSchema } from '@kilocode/session-ingest-contracts';
import {
  SESSION_INGEST_PRODUCTION_ORIGIN,
  STS_SESSION_INGEST_SESSION_EXPORT_READ,
} from '@kilocode/sts-contracts';
import {
  serviceBindingCallerSchema,
  serviceBindingProps,
} from '@kilocode/worker-utils/service-binding-caller';
import {
  createInternalServiceReceiver,
  type InternalRouteContract,
} from '@kilocode/worker-utils/internal-service-receiver';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import type { Env } from '../env';
import { requestContext } from '../request-context';
import { getSessionExportForUserDataExport } from '../services/session-export';

const route: InternalRouteContract = {
  label: 'user_data_export_session_export',
  scope: STS_SESSION_INGEST_SESSION_EXPORT_READ.scope,
  workloads: ['user-data-export'],
  legacyHeader: 'X-Internal-Secret',
};

const receiver = createInternalServiceReceiver({
  receiver: 'session-ingest',
  audience: STS_SESSION_INGEST_SESSION_EXPORT_READ.audience,
  routes: [route],
  resourcePath: '/internal/user-data-export',
  resourceOrigins: { production: SESSION_INGEST_PRODUCTION_ORIGIN },
  localOrigin: 'https://example.test',
});

const exportCaller = serviceBindingCallerSchema(['user-data-export']);

const CANONICAL_PATH = '/internal/user-data-export/session/:sessionId/export';
const organizationIdSchema = z.uuid();

export const userDataExportApi = new Hono<{ Bindings: Env }>();

userDataExportApi.get(receiver.metadataPath, c => {
  return receiver.stsProtectedResourceMetadata(c.env) ?? c.notFound();
});

async function handleSessionExport(c: Context<{ Bindings: Env }>): Promise<Response> {
  const ctx = requestContext(c);
  if (!exportCaller.safeParse(serviceBindingProps(c)).success) {
    return c.json({ error: 'Unauthorized' }, 401);
  }
  const refusal = await receiver.admitSts(c.req.raw, c.env, route, {
    waitUntil: promise => ctx?.waitUntil(promise),
  });
  if (refusal) return refusal;

  const parsedSessionId = storedSessionIdSchema.safeParse(c.req.param('sessionId'));
  if (!parsedSessionId.success) {
    return c.json({ error: 'Invalid sessionId' }, 400);
  }
  const kiloUserId = c.req.header('x-kilo-user-id');
  if (!kiloUserId || kiloUserId.length > 256) {
    return c.json({ error: 'Missing X-Kilo-User-Id' }, 400);
  }
  const organizationHeader = c.req.header('x-kilo-organization-id');
  let organizationId: string | undefined;
  if (organizationHeader !== undefined) {
    const parsedOrganizationId = organizationIdSchema.safeParse(organizationHeader);
    if (!parsedOrganizationId.success) {
      return c.json({ error: 'Invalid organization' }, 400);
    }
    organizationId = parsedOrganizationId.data;
  }

  const result = await getSessionExportForUserDataExport(c.env, {
    sessionId: parsedSessionId.data,
    kiloUserId,
    ...(organizationId === undefined ? {} : { organizationId }),
  }).catch(() => null);
  if (result === null) {
    return c.json({ error: 'session_unavailable' }, 503);
  }
  if (result.status !== 'ok') {
    return c.json({ error: result.status }, 404);
  }
  return c.body(result.stream, 200, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
}

userDataExportApi.get(CANONICAL_PATH, handleSessionExport);

export {
  CANONICAL_PATH as USER_DATA_EXPORT_SESSION_EXPORT_PATH,
  receiver as userDataExportReceiver,
};
