import { getWorkerDb, type WorkerDb } from '@kilocode/db/client';
import {
  security_analysis_queue,
  security_findings,
  security_remediation_attempts,
} from '@kilocode/db/schema';
import { timingSafeEqual } from '@kilocode/encryption';
import {
  ACTIVE_SECURITY_ANALYSIS_QUEUE_STATUSES,
  resolveSecurityAnalysisLifecycle,
} from '@kilocode/worker-utils/security-auto-analysis-policy';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { securityFindingSelection } from './db/finding-selection.js';
import type { SecurityFindingRecord } from './db/queries.js';

// clock_timestamp() is volatile, so Hyperdrive never answers these authorization reads from its cache.
const LIVE_READ = sql<string>`clock_timestamp()`;

const RandomAttemptProofSchema = z.uuidv4();

type CallbackAttemptState = 'running' | 'not-yet-running' | 'inactive';

export async function hashToken(token: string): Promise<string> {
  const encoded = new TextEncoder().encode(token);
  const digest = await crypto.subtle.digest('SHA-256', encoded);
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function analysisAttemptState(
  env: CloudflareEnv,
  findingId: string,
  proof: string
): Promise<CallbackAttemptState> {
  // Only a random attempt proof can name a callback capability.
  if (!RandomAttemptProofSchema.safeParse(proof).success) return 'inactive';
  const db = getWorkerDb(env.HYPERDRIVE.connectionString, { statement_timeout: 30_000 });
  const [row] = await db
    .select({
      queueStatus: security_analysis_queue.queue_status,
      claimToken: security_analysis_queue.claim_token,
      findingStatus: security_findings.analysis_status,
      liveRead: LIVE_READ,
    })
    .from(security_analysis_queue)
    .innerJoin(security_findings, eq(security_findings.id, security_analysis_queue.finding_id))
    .where(
      and(
        eq(security_analysis_queue.finding_id, findingId),
        inArray(security_analysis_queue.queue_status, [...ACTIVE_SECURITY_ANALYSIS_QUEUE_STATUSES])
      )
    )
    .limit(1);
  if (!row?.claimToken || !timingSafeEqual(row.claimToken, proof)) return 'inactive';
  return resolveSecurityAnalysisLifecycle({
    queueStatus: row.queueStatus,
    findingAnalysisStatus: row.findingStatus,
  }).callbackAttemptState;
}

export type VerifiedAnalysisCallbackAttempt =
  | {
      status: 'running';
      db: WorkerDb;
      finding: SecurityFindingRecord;
      activeAttemptToken: string;
    }
  | { status: 'not-yet-running' | 'inactive' };

export async function verifyAnalysisCallbackAttempt(
  env: CloudflareEnv,
  findingId: string,
  proof: string
): Promise<VerifiedAnalysisCallbackAttempt> {
  // Only a random attempt proof can name a callback capability.
  if (!RandomAttemptProofSchema.safeParse(proof).success) return { status: 'inactive' };
  const db = getWorkerDb(env.HYPERDRIVE.connectionString, { statement_timeout: 30_000 });
  const [row] = await db
    .select({
      queueStatus: security_analysis_queue.queue_status,
      claimToken: security_analysis_queue.claim_token,
      liveRead: LIVE_READ,
      finding: securityFindingSelection,
    })
    .from(security_analysis_queue)
    .innerJoin(security_findings, eq(security_findings.id, security_analysis_queue.finding_id))
    .where(
      and(
        eq(security_analysis_queue.finding_id, findingId),
        inArray(security_analysis_queue.queue_status, [...ACTIVE_SECURITY_ANALYSIS_QUEUE_STATUSES])
      )
    )
    .limit(1);
  if (!row?.claimToken || !timingSafeEqual(row.claimToken, proof)) return { status: 'inactive' };
  const lifecycle = resolveSecurityAnalysisLifecycle({
    queueStatus: row.queueStatus,
    findingAnalysisStatus: row.finding.analysis_status,
  });
  if (lifecycle.callbackAttemptState === 'running') {
    return {
      status: 'running',
      db,
      finding: row.finding,
      activeAttemptToken: row.claimToken,
    };
  }
  return lifecycle.callbackAttemptState === 'not-yet-running'
    ? { status: 'not-yet-running' }
    : { status: 'inactive' };
}

export async function remediationAttemptState(
  env: CloudflareEnv,
  attemptId: string,
  proof: string
): Promise<'running' | 'inactive'> {
  if (!RandomAttemptProofSchema.safeParse(proof).success) return 'inactive';
  const db = getWorkerDb(env.HYPERDRIVE.connectionString, { statement_timeout: 30_000 });
  const [row] = await db
    .select({
      status: security_remediation_attempts.status,
      tokenHash: security_remediation_attempts.callback_attempt_token_hash,
      liveRead: LIVE_READ,
    })
    .from(security_remediation_attempts)
    .where(eq(security_remediation_attempts.id, attemptId))
    .limit(1);
  return row?.status === 'running' &&
    row.tokenHash &&
    timingSafeEqual(row.tokenHash, await hashToken(proof))
    ? 'running'
    : 'inactive';
}
