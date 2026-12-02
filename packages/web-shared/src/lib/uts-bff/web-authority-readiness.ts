import 'server-only';
import { sql } from 'drizzle-orm';
import { setTimeout as sleep } from 'node:timers/promises';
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
import { lockWebAuthoritySenderFence } from './web-authority-outbox';

const subjectScopes = new Set(
  Object.values(UTS_SUBJECT_OPERATIONS).map(operation => operation.scope)
);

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
    const exclude = (
      stream: 'organization' | 'user',
      intent:
        | typeof uts_web_authority_intents.intent_id
        | typeof uts_web_organization_authority_intents.intent_id
    ) => (allowed?.stream === stream ? sql`WHERE ${intent} <> ${allowed.intentId}` : sql``);
    const { rows } = await tx.execute<{ settled: boolean; generation: string }>(sql`
      SELECT NOT (
        EXISTS (SELECT 1 FROM ${uts_web_authority_outbox}) OR
        EXISTS (SELECT 1 FROM ${uts_web_authority_intents} ${exclude('user', uts_web_authority_intents.intent_id)}) OR
        EXISTS (SELECT 1 FROM ${uts_web_organization_authority_intents} ${exclude('organization', uts_web_organization_authority_intents.intent_id)})
      ) AS settled, txid_current()::text AS generation
    `);
    const state = rows[0];
    if (!state?.settled || signal.aborted) return;
    const accept_by =
      Date.now() + UTS_WEB_HEARTBEAT_MAX_WINDOW_MS - UTS_WEB_HEARTBEAT_CLOCK_SKEW_MS;
    const result = await heartbeat(signal, { accept_by, generation: Number(state.generation) });
    if (result === undefined) {
      // A lost response cannot prove the receiver did not renew. Never release
      // the writer fence while that in-flight renewal could still be fresh.
      await sleep(Math.max(0, accept_by + UTS_WEB_HEARTBEAT_CLOCK_SKEW_MS - Date.now()));
    }
    if (result !== 'accepted' || signal.aborted || Date.now() >= accept_by) return;
    return guarded();
  });
}
