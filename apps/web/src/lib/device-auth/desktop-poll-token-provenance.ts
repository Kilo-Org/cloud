import 'server-only';
import { createHash } from 'node:crypto';
import {
  desktop_poll_token_provenance as provenance,
  type DeviceAuthRequest,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { sql } from 'drizzle-orm';
import { decodeJwt } from 'jose';
import { runAfterResponse } from '@/lib/after-response';

type ClientConfirmation = Pick<
  DeviceAuthRequest,
  | 'client_confirmed_at'
  | 'requesting_client_id'
  | 'requesting_client_name'
  | 'requesting_redirect_origin'
  | 'pending_link_secret_hash'
>;

const SWEEP_BATCH_SIZE = 1_000;

export function reportDesktopPollProvenanceFailure(operation: 'record' | 'sweep'): void {
  console.warn(
    JSON.stringify({ event: 'desktop_poll_token_provenance_failed', operation, count: 1 })
  );
}

/** Call only after a browser-approved poll has finished redeeming. */
export async function recordDesktopPollTokenProvenance(
  request: ClientConfirmation,
  token: string
): Promise<void> {
  if (
    request.client_confirmed_at === null ||
    request.requesting_client_id !== 'kilo-cli' ||
    request.requesting_client_name !== 'Kilo CLI' ||
    !/^http:\/\/127\.0\.0\.1(?::[1-9]\d{0,4})?$/.test(request.requesting_redirect_origin ?? '') ||
    request.pending_link_secret_hash !== null
  ) {
    return;
  }

  // Materialize only the digest and expiry before handing off to the background job.
  const entry = (() => {
    try {
      const { exp } = decodeJwt(token);
      if (exp === undefined) return null;
      return {
        credential_hash: createHash('sha256').update(token).digest('base64url'),
        expires_at: new Date(exp * 1000),
      };
    } catch {
      return null;
    }
  })();
  if (entry === null) {
    reportDesktopPollProvenanceFailure('record');
    return;
  }
  await runAfterResponse(async () => {
    try {
      await db.transaction(async tx => {
        await tx.execute(sql`SET LOCAL statement_timeout = '500ms'`);
        await tx
          .insert(provenance)
          .values(entry)
          .onConflictDoNothing({ target: provenance.credential_hash });
      });
    } catch {
      reportDesktopPollProvenanceFailure('record');
    }
  });
}

/** A record is not needed after the corresponding bearer expires, even when recording is off. */
export async function cleanupExpiredDesktopPollTokenProvenance(): Promise<void> {
  await db.transaction(async tx => {
    await tx.execute(sql`SET LOCAL statement_timeout = '1s'`);
    // Use the bounded keys as an array so the delete can probe the primary key instead of scanning the table.
    await tx.execute(sql`
      DELETE FROM ${provenance}
      WHERE ${provenance.credential_hash} = ANY (ARRAY(
        SELECT ${provenance.credential_hash}
        FROM ${provenance}
        WHERE ${provenance.expires_at} <= now()
        ORDER BY ${provenance.expires_at}
        LIMIT ${SWEEP_BATCH_SIZE}
        FOR UPDATE SKIP LOCKED
      ))
    `);
  });
}
