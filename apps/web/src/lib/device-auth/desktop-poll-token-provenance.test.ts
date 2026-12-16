import { randomUUID } from 'node:crypto';
import { desktop_poll_token_provenance as provenance } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { inArray } from 'drizzle-orm';
import { cleanupExpiredDesktopProvenance } from './desktop-poll-token-provenance';

it('deletes expired provenance and preserves live rows', async () => {
  const expired = randomUUID();
  const live = randomUUID();
  const fixture = inArray(provenance.credential_hash, [expired, live]);
  await db.insert(provenance).values([
    { credential_hash: expired, expires_at: new Date(0) },
    { credential_hash: live, expires_at: new Date(Date.now() + 60_000) },
  ]);
  try {
    await cleanupExpiredDesktopProvenance();
    const rows = await db
      .select({ hash: provenance.credential_hash })
      .from(provenance)
      .where(fixture);
    expect(rows).toEqual([{ hash: live }]);
  } finally {
    await db.delete(provenance).where(fixture);
  }
});
