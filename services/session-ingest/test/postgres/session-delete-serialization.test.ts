import { createDrizzleClient, type DrizzleClient } from '@kilocode/db/client';
import { cli_sessions_v2, kilocode_users } from '@kilocode/db/schema';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  runSessionDeleteTransaction,
  SessionDeleteRaceError,
} from '../../src/services/session-delete-serialization';

const nonce = crypto.randomUUID();
const userId = `oauth/13h-race-${nonce}`;

let client: DrizzleClient;
let connectionString: string;

beforeAll(async () => {
  connectionString = process.env.POSTGRES_URL ?? '';
  if (
    !connectionString ||
    !['localhost', '127.0.0.1', '[::1]'].includes(new URL(connectionString).hostname)
  ) {
    throw new Error('Set POSTGRES_URL to a migrated local test database');
  }
  client = createDrizzleClient({ connectionString, poolConfig: { max: 4 }, ssl: false });
  await client.db.execute(sql`
    INSERT INTO kilocode_users (id, google_user_email, google_user_name, google_user_image_url, stripe_customer_id)
    VALUES (${userId}, ${`13h-race-${nonce}@example.invalid`}, 'Race Owner', '', ${`cus_race_${nonce}`});
  `);
});

afterAll(async () => {
  if (!client) return;
  try {
    await client.db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.kilo_user_id, userId));
    await client.db.delete(kilocode_users).where(eq(kilocode_users.id, userId));
  } finally {
    await client.pool.end();
  }
});

async function seedSession(): Promise<string> {
  const id = `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
  await client.db.insert(cli_sessions_v2).values({ session_id: id, kilo_user_id: userId });
  return id;
}

/** Commits a conflicting update from another connection before the row lock. */
async function conflictUpdate(sessionId: string, title: string): Promise<void> {
  await client.db
    .update(cli_sessions_v2)
    .set({ title })
    .where(eq(cli_sessions_v2.session_id, sessionId));
}

describe('personal delete serialization', () => {
  it('retries once in a fresh transaction after a write-write race', async () => {
    const id = await seedSession();
    let attempts = 0;

    const result = await runSessionDeleteTransaction(client.db, async tx => {
      attempts += 1;
      // The first read fixes this transaction's snapshot.
      await tx
        .select({ id: cli_sessions_v2.session_id })
        .from(cli_sessions_v2)
        .where(eq(cli_sessions_v2.session_id, id))
        .limit(1);
      if (attempts === 1) await conflictUpdate(id, 'race-one');
      await tx
        .select({ id: cli_sessions_v2.session_id })
        .from(cli_sessions_v2)
        .where(eq(cli_sessions_v2.session_id, id))
        .for('update');
      return 'ok' as const;
    });

    expect(result).toBe('ok');
    expect(attempts).toBe(2);
  });

  it('gives up with the typed race error after four write-write races', async () => {
    const id = await seedSession();
    let attempts = 0;

    await expect(
      runSessionDeleteTransaction(
        client.db,
        async tx => {
          attempts += 1;
          await tx
            .select({ id: cli_sessions_v2.session_id })
            .from(cli_sessions_v2)
            .where(eq(cli_sessions_v2.session_id, id))
            .limit(1);
          await conflictUpdate(id, `race-${attempts}`);
          await tx
            .select({ id: cli_sessions_v2.session_id })
            .from(cli_sessions_v2)
            .where(eq(cli_sessions_v2.session_id, id))
            .for('update');
          return 'never' as const;
        },
        { sleep: async () => {} }
      )
    ).rejects.toBeInstanceOf(SessionDeleteRaceError);

    expect(attempts).toBe(4);
  });
});
