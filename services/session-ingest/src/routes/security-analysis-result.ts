import { getWorkerDb } from '@kilocode/db/client';
import { security_analysis_queue, security_findings } from '@kilocode/db/schema';
import { timingSafeEqual } from '@kilocode/encryption';
import { sessionIdSchema } from '@kilocode/session-ingest-contracts';
import {
  SESSION_INGEST_PRODUCTION_ORIGIN,
  STS_SESSION_INGEST_SECURITY_ANALYSIS_RESULT_READ,
} from '@kilocode/sts-contracts';
import { withDORetry } from '@kilocode/worker-utils';
import { queryAccessibleCloudAgentSession } from '@kilocode/worker-utils/cloud-agent-session-access';
import { createInternalServiceReceiver } from '@kilocode/worker-utils/internal-service-receiver';
import { and, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { getSessionIngestDO } from '../dos/SessionIngestDO';
import type { Env } from '../env';
import { requestContext } from '../request-context';

const route = {
  label: 'security_analysis_result_read',
  scope: STS_SESSION_INGEST_SECURITY_ANALYSIS_RESULT_READ.scope,
  workloads: ['security-auto-analysis'],
  legacyHeader: 'X-Internal-Secret',
};

const receiver = createInternalServiceReceiver({
  receiver: 'session-ingest',
  audience: STS_SESSION_INGEST_SECURITY_ANALYSIS_RESULT_READ.audience,
  routes: [route],
  resourcePath: '/internal/security-analysis',
});

const requestSchema = z.strictObject({
  findingId: z.uuid(),
  claim: z.string().min(1).max(128),
  cloudAgentSessionId: z.string().min(1).max(128),
  kiloSessionId: sessionIdSchema,
});

const securityAnalysisResultApi = new Hono<{ Bindings: Env }>();

function receiverEnv(env: Env) {
  return {
    INTERNAL_CREDENTIAL_ACCEPT: 'sts-only',
    STS_ENVIRONMENT: env.STS_ENVIRONMENT,
    STS_RESOURCE_ORIGIN: SESSION_INGEST_PRODUCTION_ORIGIN,
  };
}

securityAnalysisResultApi.get(receiver.metadataPath, c => {
  return receiver.protectedResourceMetadata(receiverEnv(c.env)) ?? c.notFound();
});

securityAnalysisResultApi.post('/internal/security-analysis/result', async c => {
  const ctx = requestContext(c);
  const refusal = await receiver.admit(
    c.req.raw,
    receiverEnv(c.env),
    route,
    async () => c.json({ error: 'Unauthorized' }, 401),
    { waitUntil: promise => ctx?.waitUntil(promise) }
  );
  if (refusal) return refusal;

  const parsed = requestSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'Invalid result request' }, 400);
  const { findingId, claim, cloudAgentSessionId, kiloSessionId } = parsed.data;
  const db = getWorkerDb(c.env.HYPERDRIVE.connectionString, { statement_timeout: 5_000 });
  const [attempt] = await db
    .select({
      claim: security_analysis_queue.claim_token,
      organizationId: security_findings.owned_by_organization_id,
      personalOwner: security_findings.owned_by_user_id,
      userId: sql<string | null>`${security_findings.analysis}->>'triggeredByUserId'`,
      liveRead: sql<string>`clock_timestamp()`,
    })
    .from(security_findings)
    .innerJoin(security_analysis_queue, eq(security_analysis_queue.finding_id, security_findings.id))
    .where(
      and(
        eq(security_findings.id, findingId),
        eq(security_findings.analysis_status, 'running'),
        eq(security_analysis_queue.queue_status, 'running'),
        eq(security_findings.session_id, cloudAgentSessionId),
        eq(security_findings.cli_session_id, kiloSessionId),
        sql`${security_findings.owned_by_organization_id} IS NOT DISTINCT FROM ${security_analysis_queue.owned_by_organization_id}`,
        sql`${security_findings.owned_by_user_id} IS NOT DISTINCT FROM ${security_analysis_queue.owned_by_user_id}`
      )
    )
    .limit(1);
  if (
    !attempt?.claim ||
    !attempt.userId ||
    !timingSafeEqual(claim, attempt.claim) ||
    (attempt.organizationId === null && attempt.personalOwner !== attempt.userId)
  ) {
    return c.json({ error: 'Result not found' }, 404);
  }

  const session = await queryAccessibleCloudAgentSession(db, {
    kiloUserId: attempt.userId,
    cloudAgentSessionId,
    expectedOrganizationId: attempt.organizationId,
  });
  if (session?.kiloSessionId !== kiloSessionId) return c.json({ error: 'Result not found' }, 404);
  const identity = { kiloUserId: attempt.userId, sessionId: kiloSessionId };
  const stream = await withDORetry(
    () => getSessionIngestDO(c.env, identity),
    stub => stub.getAllStream(),
    'SessionIngestDO.getAllStream'
  );
  return c.body(stream, 200, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
});

export { securityAnalysisResultApi };
