import 'server-only';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import {
  uts_web_authority_intents,
  uts_web_authority_outbox,
  uts_web_organization_authority_intents,
} from '@kilocode/db/schema';
import {
  UTS_SUBJECT_OPERATIONS,
  UTS_WEB_HEARTBEAT_CLOCK_SKEW_MS,
  UTS_WEB_HEARTBEAT_MAX_WINDOW_MS,
} from '@kilocode/uts-contracts';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { webAuthorityTransportConfig } from './web-authority-transport';
import { sendUtsAuthorityHeartbeat } from './account-operator';
import {
  armWebAuthoritySenderFence,
  clearWebAuthoritySenderFence,
  lockWebAuthoritySenderFence,
} from './web-authority-outbox';

const subjectScopes = new Set(
  Object.values(UTS_SUBJECT_OPERATIONS).map(operation => operation.scope)
);

// UTS stores accept_by verbatim. Keep writers fenced even if the Web primary
// clock is up to one second ahead of the UTS primary clock.
const databaseClockMarginMs = 1_000;
const heartbeatWindowMs = UTS_WEB_HEARTBEAT_MAX_WINDOW_MS - 2 * UTS_WEB_HEARTBEAT_CLOCK_SKEW_MS;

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

export async function withWebAuthorityReadiness<T>(
  signal: AbortSignal,
  guarded: (leaseDeadline: AbortSignal) => Promise<T>,
  allowed?: { stream: 'organization' | 'user'; intentId: string },
  verifyScopes = checkSenderScopes,
  heartbeat = sendUtsAuthorityHeartbeat
): Promise<T | undefined> {
  if (signal.aborted) return;
  await verifyScopes();
  const renewal = await db.transaction(async tx => {
    await lockWebAuthoritySenderFence(tx);
    if (signal.aborted) return undefined;
    const exclude = (
      stream: 'organization' | 'user',
      intent:
        | typeof uts_web_authority_intents.intent_id
        | typeof uts_web_organization_authority_intents.intent_id
    ) => (allowed?.stream === stream ? sql`WHERE ${intent} <> ${allowed.intentId}` : sql``);
    // Start the monotonic budget before reading the primary clock. The DB floors
    // that clock to milliseconds, so subtract one millisecond conservatively.
    const deadlineAt = performance.now() + heartbeatWindowMs - 1;
    const { rows } = await tx.execute<{
      settled: boolean;
      generation: string;
      accept_by: string;
    }>(sql`
      SELECT NOT (
        EXISTS (SELECT 1 FROM ${uts_web_authority_outbox}) OR
        EXISTS (SELECT 1 FROM ${uts_web_authority_intents} ${exclude('user', uts_web_authority_intents.intent_id)}) OR
        EXISTS (SELECT 1 FROM ${uts_web_organization_authority_intents} ${exclude('organization', uts_web_organization_authority_intents.intent_id)})
      ) AS settled, txid_current()::text AS generation,
        (floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint + ${heartbeatWindowMs})::text AS accept_by
    `);
    const state = rows[0];
    if (!state?.settled || signal.aborted) return undefined;
    const acceptBy = Number(state.accept_by);
    if (!Number.isSafeInteger(acceptBy) || acceptBy <= 0) return undefined;

    const renewalId = randomUUID();
    await armWebAuthoritySenderFence(tx, renewalId, acceptBy + databaseClockMarginMs);
    return { renewalId, acceptBy, generation: Number(state.generation), deadlineAt };
  });
  if (!renewal) return;

  // The committed row protects the settled view without a pinned connection.
  // A failed commit or a lost commit acknowledgement sends no heartbeat.
  const { renewalId, acceptBy, generation, deadlineAt } = renewal;
  const result = signal.aborted
    ? 'refused'
    : await heartbeat(signal, { accept_by: acceptBy, generation });
  if (result === 'refused') {
    await clearWebAuthoritySenderFence(renewalId);
    return;
  }
  // Acceptance and a lost response both keep the durable window until expiry.
  if (result !== 'accepted') return;
  const remainingMs = Math.floor(deadlineAt - performance.now());
  if (remainingMs <= 0 || signal.aborted) return;
  return guarded(AbortSignal.any([signal, AbortSignal.timeout(remainingMs)]));
}
