import 'server-only';
import { sql } from 'drizzle-orm';
import {
  uts_web_authority_intents,
  uts_web_authority_outbox,
  uts_web_organization_authority_intents,
} from '@kilocode/db/schema';
import { UTS_INTERNAL_AUDIENCE, UTS_SUBJECT_OPERATIONS } from '@kilocode/uts-contracts';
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
  if (signal.aborted) return false;
  await verifyScopes();
  // The emptiness read and the heartbeat are one fenced generation. A writer
  // holds the shared fence until it commits; renewal takes it exclusive, so no
  // intent or outbox row can appear between the read and the acceptance, and a
  // renewal that returned false never publishes a later one.
  return db.transaction(async tx => {
    await lockWebAuthoritySenderFence(tx);
    const { rows } = await tx.execute<{ settled: boolean }>(sql`
      SELECT NOT (
        EXISTS (SELECT 1 FROM ${uts_web_authority_outbox}) OR
        EXISTS (SELECT 1 FROM ${uts_web_authority_intents}) OR
        EXISTS (SELECT 1 FROM ${uts_web_organization_authority_intents})
      ) AS settled
    `);
    // Never refresh from an empty claim alone: leases, backoff and quarantines are invisible to it.
    // Failure stops renewal; existing UTS freshness expires on its original deadline.
    return rows[0]?.settled === true && !signal.aborted && heartbeat(signal);
  });
}
