import 'server-only';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import {
  uts_web_authority_intents,
  uts_web_authority_outbox,
  uts_web_organization_authority_intents,
} from '@kilocode/db/schema';
import {
  UTS_INTERNAL_AUDIENCE,
  UTS_SUBJECT_OPERATIONS,
  UTS_WEB_HEARTBEAT_CLOCK_SKEW_MS,
  UTS_WEB_HEARTBEAT_MAX_WINDOW_MS,
} from '@kilocode/uts-contracts';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { stsServiceToken } from '@kilocode/web-shared/lib/sts-service-tokens';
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

async function checkSenderScopes() {
  await Promise.all(
    [...subjectScopes].map(scope =>
      stsServiceToken('production', { audience: UTS_INTERNAL_AUDIENCE, scope })
    )
  );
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
  guarded: () => Promise<T>,
  allowed?: { stream: 'organization' | 'user'; intentId: string },
  verifyScopes = checkSenderScopes,
  heartbeat = sendUtsAuthorityHeartbeat
): Promise<T | undefined> {
  if (signal.aborted) return;
  await verifyScopes();
  return db.transaction(async tx => {
    await lockWebAuthoritySenderFence(tx);
    if (signal.aborted) return undefined;
    const exclude = (
      stream: 'organization' | 'user',
      intent:
        | typeof uts_web_authority_intents.intent_id
        | typeof uts_web_organization_authority_intents.intent_id
    ) => (allowed?.stream === stream ? sql`WHERE ${intent} <> ${allowed.intentId}` : sql``);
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
        (floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint
          + ${UTS_WEB_HEARTBEAT_MAX_WINDOW_MS - 2 * UTS_WEB_HEARTBEAT_CLOCK_SKEW_MS})::text AS accept_by
    `);
    const state = rows[0];
    if (!state?.settled || signal.aborted) return undefined;
    const acceptBy = Number(state.accept_by);
    if (!Number.isSafeInteger(acceptBy) || acceptBy <= 0) return undefined;

    // Commit the row on a separate connection while retaining the exclusive
    // lock. A writer cannot race the heartbeat, even if the renewal process dies.
    const renewalId = randomUUID();
    await armWebAuthoritySenderFence(renewalId, acceptBy + databaseClockMarginMs);
    const result = signal.aborted
      ? 'refused'
      : await heartbeat(signal, { accept_by: acceptBy, generation: Number(state.generation) });
    if (result === 'refused') {
      await clearWebAuthoritySenderFence(tx, renewalId);
      return undefined;
    }

    // Both acceptance and a lost response can leave the receiver ready. The
    // durable row fences writers on the primary's clock after this transaction.
    if (result !== 'accepted' || signal.aborted) return undefined;
    const { rows: timely } = await tx.execute<{ open: boolean }>(sql`
      SELECT clock_timestamp() < to_timestamp(${acceptBy} / 1000.0) AS open
    `);
    return timely[0]?.open === true && !signal.aborted ? guarded() : undefined;
  });
}
