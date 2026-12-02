import { describe, expect, test } from '@jest/globals';
import { createHash, randomBytes } from 'node:crypto';
import { desktop_poll_token_provenance as provenance } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { eq, inArray, sql } from 'drizzle-orm';
import { cleanupExpiredDesktopPollTokenProvenance } from './desktop-poll-token-provenance';

const digest = (token: string) => createHash('sha256').update(token).digest('base64url');

describe('desktop poll token provenance', () => {
  test('cleans up expired evidence without removing live evidence', async () => {
    const expired = digest(randomBytes(32).toString('base64url'));
    const live = digest(randomBytes(32).toString('base64url'));
    await db.insert(provenance).values([
      { credential_hash: expired, expires_at: new Date(0) },
      { credential_hash: live, expires_at: new Date(Date.now() + 60_000) },
    ]);
    await cleanupExpiredDesktopPollTokenProvenance();
    const rows = await db
      .select({ hash: provenance.credential_hash })
      .from(provenance)
      .where(inArray(provenance.credential_hash, [expired, live]));
    expect(rows).toEqual([{ hash: live }]);
  });

  test('one sweep deletes at most one batch, starting with the oldest expired records', async () => {
    const prefix = `${crypto.randomUUID()}-`;
    const batch = 1_000;
    await db.execute(sql`
      INSERT INTO ${provenance} (credential_hash, expires_at)
      SELECT ${prefix} || ordinal, '1970-01-01T00:00:00Z'::timestamptz + ordinal * interval '1 second'
      FROM generate_series(1, ${batch + 1}) AS ordinal
    `);
    await cleanupExpiredDesktopPollTokenProvenance();
    const survivors = await db
      .select({ hash: provenance.credential_hash })
      .from(provenance)
      .where(sql`${provenance.credential_hash} LIKE ${`${prefix}%`}`);
    expect(survivors).toEqual([{ hash: `${prefix}${batch + 1}` }]);
    await cleanupExpiredDesktopPollTokenProvenance();
    expect(
      await db
        .select()
        .from(provenance)
        .where(eq(provenance.credential_hash, `${prefix}${batch + 1}`))
    ).toHaveLength(0);
  });
});
