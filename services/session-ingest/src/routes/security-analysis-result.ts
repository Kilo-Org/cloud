import { getWorkerDb } from '@kilocode/db/client';
import {
  cli_sessions_v2,
  kilocode_users,
  security_analysis_queue,
  security_findings,
} from '@kilocode/db/schema';
import { timingSafeEqual } from '@kilocode/encryption';
import {
  sessionIdSchema,
  storedCloudAgentSessionIdSchema,
} from '@kilocode/session-ingest-contracts';
import { STS_SESSION_INGEST_SECURITY_ANALYSIS_RESULT_READ } from '@kilocode/sts-contracts';
import { unblockedAccountSql } from '@kilocode/db';
import { activeOrganizationAccessSql } from '@kilocode/worker-utils';
import { createInternalServiceReceiver } from '@kilocode/worker-utils/internal-service-receiver';
import { and, eq, isNotNull, or, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { getSessionIngestDO } from '../dos/SessionIngestDO';
import type { Env } from '../env';
import { requestContext } from '../request-context';
import {
  SESSION_INGEST_LOCAL_ORIGIN,
  SESSION_INGEST_RECEIVER,
  SESSION_INGEST_RESOURCE_ORIGINS,
  sessionIngestRoute,
} from '../internal-service-config';

const route = sessionIngestRoute({
  label: 'security_analysis_result_read',
  scope: STS_SESSION_INGEST_SECURITY_ANALYSIS_RESULT_READ.scope,
  workloads: ['security-auto-analysis'],
});

const receiver = createInternalServiceReceiver({
  receiver: SESSION_INGEST_RECEIVER,
  audience: STS_SESSION_INGEST_SECURITY_ANALYSIS_RESULT_READ.audience,
  routes: [route],
  resourcePath: '/internal/security-analysis',
  resourceOrigins: SESSION_INGEST_RESOURCE_ORIGINS,
  localOrigin: SESSION_INGEST_LOCAL_ORIGIN,
});

const requestSchema = z.strictObject({
  findingId: z.uuid(),
  claim: z.uuidv4(),
  cloudAgentSessionId: storedCloudAgentSessionIdSchema,
  kiloSessionId: sessionIdSchema,
});

const securityAnalysisResultApi = new Hono<{ Bindings: Env }>();

securityAnalysisResultApi.get(receiver.metadataPath, c => {
  return receiver.stsProtectedResourceMetadata(c.env) ?? c.notFound();
});

securityAnalysisResultApi.post(
  '/internal/security-analysis/result',
  bodyLimit({ maxSize: 2048 }),
  async c => {
    const ctx = requestContext(c);
    const refusal = await receiver.admitSts(c.req.raw, c.env, route, {
      waitUntil: promise => ctx?.waitUntil(promise),
    });
    if (refusal) return refusal;

    const parsed = requestSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Invalid result request' }, 400);
    const { findingId, claim, cloudAgentSessionId, kiloSessionId } = parsed.data;
    const db = getWorkerDb(c.env.HYPERDRIVE.connectionString, { statement_timeout: 5_000 });
    const [attempt] = await db
      .select({
        claim: security_analysis_queue.claim_token,
        userId: kilocode_users.id,
        // The entire authorization must come from one fresh database snapshot.
        liveRead: sql<string>`clock_timestamp()`,
      })
      .from(security_findings)
      .innerJoin(
        security_analysis_queue,
        eq(security_analysis_queue.finding_id, security_findings.id)
      )
      .innerJoin(
        kilocode_users,
        eq(kilocode_users.id, sql`${security_findings.analysis}->>'triggeredByUserId'`)
      )
      .innerJoin(
        cli_sessions_v2,
        and(
          eq(cli_sessions_v2.kilo_user_id, kilocode_users.id),
          eq(cli_sessions_v2.session_id, kiloSessionId),
          eq(cli_sessions_v2.cloud_agent_session_id, cloudAgentSessionId),
          sql`${cli_sessions_v2.organization_id} IS NOT DISTINCT FROM ${security_findings.owned_by_organization_id}`
        )
      )
      .where(
        and(
          eq(security_findings.id, findingId),
          eq(security_findings.analysis_status, 'running'),
          sql`${security_findings.analysis}->>'resultReadAuth' = 'sts'`,
          eq(security_analysis_queue.queue_status, 'running'),
          eq(security_findings.session_id, cloudAgentSessionId),
          eq(security_findings.cli_session_id, kiloSessionId),
          unblockedAccountSql(),
          or(
            isNotNull(security_findings.owned_by_organization_id),
            eq(security_findings.owned_by_user_id, kilocode_users.id)
          ),
          activeOrganizationAccessSql(cli_sessions_v2.organization_id, kilocode_users.id),
          sql`${security_findings.owned_by_organization_id} IS NOT DISTINCT FROM ${security_analysis_queue.owned_by_organization_id}`,
          sql`${security_findings.owned_by_user_id} IS NOT DISTINCT FROM ${security_analysis_queue.owned_by_user_id}`
        )
      )
      .limit(1);
    if (!attempt?.claim || !timingSafeEqual(claim, attempt.claim)) {
      return c.json({ error: 'Result not found' }, 404);
    }
    const identity = { kiloUserId: attempt.userId, sessionId: kiloSessionId };
    const result = await getSessionIngestDO(c.env, identity).readLatestAssistantResult();
    if (result.kind === 'too_large')
      return c.json({ error: 'Analysis result exceeds read limit' }, 413);
    if (result.kind === 'unavailable') return c.json({ error: 'Result unavailable' }, 503);
    return c.json({ text: result.text }, 200, { 'cache-control': 'no-store' });
  }
);

export { securityAnalysisResultApi };
