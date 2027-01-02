import { getWorkerDb, type WorkerDb } from '@kilocode/db/client';
import {
  security_analysis_queue,
  security_findings,
  security_remediation_attempts,
} from '@kilocode/db/schema';
import { timingSafeEqual } from '@kilocode/encryption';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { analysisCallbackFindingSelection } from './db/finding-selection.js';
import type { AnalysisCallbackFindingRecord } from './db/queries.js';

// clock_timestamp() is volatile, so Hyperdrive never answers these authorization reads from its cache.
const LIVE_READ = sql<string>`clock_timestamp()`;

const RandomAttemptProofSchema = z.uuidv4();

type CallbackAttemptState = 'running' | 'not-yet-running' | 'inactive';

type AttemptFailure = { status: 'not-yet-running' | 'inactive' };
type VerifiedAttempt =
  | { status: 'running'; db: WorkerDb; claimToken: string; finding?: AnalysisCallbackFindingRecord }
  | AttemptFailure;
type VerifiedFoundAttempt =
  | {
      status: 'running';
      db: WorkerDb;
      claimToken: string;
      finding: AnalysisCallbackFindingRecord;
    }
  | AttemptFailure;

async function verifyAnalysisAttempt(
  env: CloudflareEnv,
  findingId: string,
  proof: string,
  includeFinding: false
): Promise<VerifiedAttempt>;
async function verifyAnalysisAttempt(
  env: CloudflareEnv,
  findingId: string,
  proof: string,
  includeFinding: true
): Promise<VerifiedFoundAttempt>;
async function verifyAnalysisAttempt(
  env: CloudflareEnv,
  findingId: string,
  proof: string,
  includeFinding: boolean
): Promise<VerifiedAttempt> {
  // Only a random attempt proof can name a callback capability.
  if (!RandomAttemptProofSchema.safeParse(proof).success) return { status: 'inactive' };
  const db = getWorkerDb(env.HYPERDRIVE.connectionString, { statement_timeout: 30_000 });
  const where = and(
    eq(security_analysis_queue.finding_id, findingId),
    inArray(security_analysis_queue.queue_status, ['pending', 'running'])
  );
  const fields = {
    queueStatus: security_analysis_queue.queue_status,
    claimToken: security_analysis_queue.claim_token,
    liveRead: LIVE_READ,
  };
  let row:
    | { queueStatus: string; claimToken: string | null; finding?: AnalysisCallbackFindingRecord }
    | undefined;
  if (includeFinding) {
    [row] = await db
      .select({ ...fields, finding: analysisCallbackFindingSelection })
      .from(security_analysis_queue)
      .innerJoin(security_findings, eq(security_findings.id, security_analysis_queue.finding_id))
      .where(where)
      .limit(1);
  } else {
    [row] = await db.select(fields).from(security_analysis_queue).where(where).limit(1);
  }
  if (!row?.claimToken || !timingSafeEqual(row.claimToken, proof)) return { status: 'inactive' };
  if (row.queueStatus !== 'running') {
    return { status: row.queueStatus === 'pending' ? 'not-yet-running' : 'inactive' };
  }
  if (!includeFinding) return { status: 'running', db, claimToken: row.claimToken };
  if (!row.finding) return { status: 'inactive' };
  return { status: 'running', db, claimToken: row.claimToken, finding: row.finding };
}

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
  const attempt = await verifyAnalysisAttempt(env, findingId, proof, false);
  return attempt.status;
}

export type VerifiedAnalysisCallbackAttempt =
  | {
      status: 'running';
      db: WorkerDb;
      finding: AnalysisCallbackFindingRecord;
      activeAttemptToken: string;
    }
  | { status: 'not-yet-running' | 'inactive' };

export async function verifyAnalysisCallbackAttempt(
  env: CloudflareEnv,
  findingId: string,
  proof: string
): Promise<VerifiedAnalysisCallbackAttempt> {
  const attempt = await verifyAnalysisAttempt(env, findingId, proof, true);
  if (attempt.status !== 'running') return { status: attempt.status };
  return {
    status: 'running',
    db: attempt.db,
    finding: attempt.finding,
    activeAttemptToken: attempt.claimToken,
  };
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
