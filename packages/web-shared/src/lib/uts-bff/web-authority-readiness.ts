import 'server-only';
import { sql } from 'drizzle-orm';
import { uts_web_authority_intents, uts_web_authority_outbox } from '@kilocode/db/schema';
import {
  UTS_SUBJECT_OPERATIONS,
  UTS_WEB_HEARTBEAT_CLOCK_SKEW_MS,
  UTS_WEB_HEARTBEAT_MAX_WINDOW_MS,
} from '@kilocode/uts-contracts';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { webAuthorityTransportConfig } from './web-authority-transport';
import { retiredWebAuthorityRow } from './web-authority-drain';
import { sendUtsAuthorityHeartbeat } from './account-operator';

const subjectScopes = new Set(
  Object.values(UTS_SUBJECT_OPERATIONS).map(operation => operation.scope)
);

const heartbeatWindowMs = UTS_WEB_HEARTBEAT_MAX_WINDOW_MS - 2 * UTS_WEB_HEARTBEAT_CLOCK_SKEW_MS;

/**
 * Maximum outbox lag before global readiness fails closed. Matches the 1-minute
 * cron drain cadence so transient single-tick retries do not flap readiness while
 * a wedged drain still fails closed within one minute.
 */
export const WEB_AUTHORITY_OUTBOX_LAG_MS = 60_000;

async function checkSenderScopes() {
  const config = webAuthorityTransportConfig();
  if (!config) throw new Error('No configured Web authority destination');
  await Promise.all([...subjectScopes].map(config.mint));
}

export async function renewWebAuthorityReadiness(
  signal: AbortSignal,
  verifyScopes = checkSenderScopes,
  heartbeat = sendUtsAuthorityHeartbeat
): Promise<boolean> {
  return (
    (await withWebAuthorityReadiness(
      signal,
      async () => true,
      undefined,
      verifyScopes,
      heartbeat
    )) === true
  );
}

/**
 * Renews UTS web-authority readiness without blocking concurrent writers.
 * Global readiness fails closed on non-recovery dead outbox rows, outbox rows
 * overdue beyond `WEB_AUTHORITY_OUTBOX_LAG_MS`, or unsettled hold intents.
 * When called for a hold prepare (`allowed.subject`), readiness also requires
 * zero unretired outbox rows for that subject while unrelated subjects continue
 * writing unblocked.
 */
export async function withWebAuthorityReadiness<T>(
  signal: AbortSignal,
  guarded: (leaseDeadline: AbortSignal) => Promise<T>,
  allowed?: { intentId: string; subject?: string },
  verifyScopes = checkSenderScopes,
  heartbeat = sendUtsAuthorityHeartbeat
): Promise<T | undefined> {
  if (signal.aborted) return;
  await verifyScopes();
  if (signal.aborted) return;
  const exclude = allowed
    ? sql`AND ${uts_web_authority_intents.intent_id} <> ${allowed.intentId}`
    : sql``;
  const subjectOutboxFilter = allowed?.subject ? sql`OR q.subject = ${allowed.subject}` : sql``;
  // Start the monotonic budget before reading the primary clock. The DB floors
  // that clock to milliseconds, so subtract one millisecond conservatively.
  const deadlineAt = performance.now() + heartbeatWindowMs - 1;
  // UTS already recorded a removal that ended in credential recovery, so that dead row fences
  // only its own subject; an `invalid_event` row UTS never applied or a stalled outbox row
  // still fails global readiness closed.
  const { rows } = await db.execute<{
    settled: boolean;
    generation: string;
    accept_by: string;
  }>(sql`
    SELECT NOT (
      EXISTS (
        SELECT 1 FROM ${uts_web_authority_outbox} q
        WHERE NOT ${retiredWebAuthorityRow('q')}
          AND q.dead_reason IS DISTINCT FROM 'credential_recovery_required'
          AND (
            q.dead_reason IS NOT NULL
            OR q.due_at <= clock_timestamp() - (${WEB_AUTHORITY_OUTBOX_LAG_MS}::int * interval '1 millisecond')
            ${subjectOutboxFilter}
          )
      ) OR
      EXISTS (
        SELECT 1 FROM ${uts_web_authority_intents}
        WHERE NOT (${uts_web_authority_intents.phase} = 'committed'
          AND ${uts_web_authority_intents.recovery_required})
        ${exclude}
      )
    ) AS settled, txid_current()::text AS generation,
      (floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint + ${heartbeatWindowMs})::text AS accept_by
  `);
  const state = rows[0];
  if (!state?.settled || signal.aborted) return undefined;
  const acceptBy = Number(state.accept_by);
  if (!Number.isSafeInteger(acceptBy) || acceptBy <= 0) return undefined;
  const generation = Number(state.generation);
  const result = await heartbeat(signal, { accept_by: acceptBy, generation });
  if (result !== 'accepted') return;
  const remainingMs = Math.floor(deadlineAt - performance.now());
  if (remainingMs <= 0 || signal.aborted) return;
  return guarded(AbortSignal.any([signal, AbortSignal.timeout(remainingMs)]));
}
