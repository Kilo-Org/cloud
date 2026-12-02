import 'server-only';
import { desktop_poll_token_provenance as provenance } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { sql } from 'drizzle-orm';

const SWEEP_BATCH_SIZE = 1_000;

export function reportDesktopPollProvenanceFailure(operation: 'sweep'): void {
  console.warn(
    JSON.stringify({ event: 'desktop_poll_token_provenance_failed', operation, count: 1 })
  );
}

/** A record is not needed after the corresponding bearer expires. */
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
