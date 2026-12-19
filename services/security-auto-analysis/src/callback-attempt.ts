import { getWorkerDb, type WorkerDb } from '@kilocode/db/client';
import {
  security_analysis_queue,
  security_findings,
  security_remediation_attempts,
} from '@kilocode/db/schema';
import { timingSafeEqual } from '@kilocode/encryption';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  securityFindingAnalysisSelection,
  securityFindingScalarSelection,
} from './db/finding-selection.js';
import type { SecurityFindingAnalysisRecord, SecurityFindingScalarRecord } from './db/queries.js';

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
        inArray(security_analysis_queue.queue_status, ['pending', 'running'])
      )
    )
    .limit(1);
  if (!row?.claimToken || !timingSafeEqual(row.claimToken, proof)) return 'inactive';
  if (row.queueStatus === 'running' && row.findingStatus === 'running') return 'running';
  return row.queueStatus === 'pending' ? 'not-yet-running' : 'inactive';
}

export type VerifiedAnalysisCallbackAttempt =
  | {
      status: 'running';
      db: WorkerDb;
      finding: SecurityFindingScalarRecord | SecurityFindingAnalysisRecord;
      activeAttemptToken: string;
    }
  | { status: 'not-yet-running' | 'inactive' };

export async function verifyAnalysisCallbackAttempt(
  env: CloudflareEnv,
  findingId: string,
  proof: string,
  options: { includeAnalysis?: boolean } = {}
): Promise<VerifiedAnalysisCallbackAttempt> {
  // Only a random attempt proof can name a callback capability.
  if (!RandomAttemptProofSchema.safeParse(proof).success) return { status: 'inactive' };
  const db = getWorkerDb(env.HYPERDRIVE.connectionString, { statement_timeout: 30_000 });
  const findingSelection = options.includeAnalysis
    ? securityFindingAnalysisSelection
    : securityFindingScalarSelection;
  const [row] = await db
    .select({
      queueStatus: security_analysis_queue.queue_status,
      claimToken: security_analysis_queue.claim_token,
      liveRead: LIVE_READ,
      finding: findingSelection as typeof securityFindingScalarSelection,
    })
    .from(security_analysis_queue)
    .innerJoin(security_findings, eq(security_findings.id, security_analysis_queue.finding_id))
    .where(
      and(
        eq(security_analysis_queue.finding_id, findingId),
        inArray(security_analysis_queue.queue_status, ['pending', 'running'])
      )
    )
    .limit(1);
  if (!row?.claimToken || !timingSafeEqual(row.claimToken, proof)) return { status: 'inactive' };
  if (row.queueStatus === 'running' && row.finding.analysis_status === 'running') {
    return {
      status: 'running',
      db,
      finding: row.finding as SecurityFindingScalarRecord | SecurityFindingAnalysisRecord,
      activeAttemptToken: row.claimToken,
    };
  }
  return row.queueStatus === 'pending' ? { status: 'not-yet-running' } : { status: 'inactive' };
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
