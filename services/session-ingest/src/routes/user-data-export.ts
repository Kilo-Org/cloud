import { storedSessionIdSchema } from '@kilocode/session-ingest-contracts';
import { STS_SESSION_INGEST_USER_DATA_EXPORT_READ } from '@kilocode/sts-contracts';
import { createInternalServiceReceiver } from '@kilocode/worker-utils/internal-service-receiver';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import type { Env } from '../env';
import {
  SESSION_INGEST_LOCAL_ORIGIN,
  SESSION_INGEST_RECEIVER,
  SESSION_INGEST_RESOURCE_ORIGINS,
  sessionIngestRoute,
} from '../internal-service-config';
import { requestContext } from '../request-context';
import { getSessionExportForDataExport } from '../services/session-export';

const route = sessionIngestRoute({
  label: 'user_data_export_session_transcript',
  scope: STS_SESSION_INGEST_USER_DATA_EXPORT_READ.scope,
  workloads: ['user-data-export'],
});

const receiver = createInternalServiceReceiver({
  receiver: SESSION_INGEST_RECEIVER,
  audience: STS_SESSION_INGEST_USER_DATA_EXPORT_READ.audience,
  routes: [route],
  resourcePath: '/internal/user-data-export',
  resourceOrigins: SESSION_INGEST_RESOURCE_ORIGINS,
  localOrigin: SESSION_INGEST_LOCAL_ORIGIN,
});

const requestSchema = z.strictObject({
  sessionId: storedSessionIdSchema,
  kiloUserId: z.string().min(1).max(256),
  organizationId: z.uuid().optional(),
});

const userDataExportApi = new Hono<{ Bindings: Env }>();

userDataExportApi.get(receiver.metadataPath, c => {
  return receiver.stsProtectedResourceMetadata(c.env) ?? c.notFound();
});

userDataExportApi.post(
  '/internal/user-data-export/session-transcript',
  bodyLimit({ maxSize: 2048 }),
  async c => {
    const ctx = requestContext(c);
    const refusal = await receiver.admitSts(c.req.raw, c.env, route, {
      waitUntil: promise => ctx?.waitUntil(promise),
    });
    if (refusal) return refusal;

    const parsed = requestSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid transcript request' }, 400, { 'cache-control': 'no-store' });
    }

    try {
      const result = await getSessionExportForDataExport(
        c.env,
        {
          sessionId: parsed.data.sessionId,
          kiloUserId: parsed.data.kiloUserId,
          ...(parsed.data.organizationId === undefined
            ? {}
            : { organizationId: parsed.data.organizationId }),
        },
        requestContext(c),
        c.req.raw.signal
      );
      if (result.status !== 'ok') {
        return c.json({ error: 'session_transcript_not_found' }, 404, {
          'cache-control': 'no-store',
        });
      }
      return c.body(result.stream, 200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      });
    } catch {
      console.error(
        JSON.stringify({
          event: 'user_data_export_session_transcript_failed',
          receiver: 'session-ingest',
          reason: 'read_failed',
        })
      );
      return c.json({ error: 'session_transcript_unavailable' }, 503, {
        'cache-control': 'no-store',
      });
    }
  }
);

export { userDataExportApi };
