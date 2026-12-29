// Opt in with MANUAL_ORIGIN_FIXTURE_DATABASE_URL pointing to a disposable PostgreSQL database.
// Run: MANUAL_ORIGIN_FIXTURE_DATABASE_URL=... pnpm exec tsx --test packages/web-shared/src/lib/ai-gateway/manual-request-origin.postgres.fixture.ts
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createDrizzleClient } from '@kilocode/db/client';
import { issueManualOrigin } from './manual-request-origin';

const url = process.env.MANUAL_ORIGIN_FIXTURE_DATABASE_URL;
const key = 'synthetic-fixture-key-at-least-32-bytes';
const day = 24 * 60 * 60 * 1000;
const start = Date.UTC(2026, 0, 1);

function usageId(time: number, suffix: number) {
  const timestamp = time.toString(16).padStart(12, '0');
  return `${timestamp.slice(0, 8)}-${timestamp.slice(8)}-7000-8000-${suffix.toString(16).padStart(12, '0')}`;
}

void test('manual origin registration against PostgreSQL', { skip: !url }, async () => {
  if (!url) throw new Error('Fixture URL required');
  const schema = `manual_origin_fixture_${randomUUID().replaceAll('-', '')}`;
  const admin = createDrizzleClient({ connectionString: url, ssl: false });
  let fixture: ReturnType<typeof createDrizzleClient> | undefined;
  try {
    await admin.pool.query(`CREATE SCHEMA "${schema}"`);
    fixture = createDrizzleClient({
      connectionString: url,
      ssl: false,
      poolConfig: { options: `-c search_path=${schema}`, max: 16 },
    });
    await fixture.pool.query(`CREATE TABLE kilocode_users (
      id text PRIMARY KEY, user_numeric_id integer NOT NULL UNIQUE,
      blocked_at timestamptz, blocked_reason text
    )`);
    const migration = await readFile(
      new URL('../../../../db/src/migrations/0636_manual_request_origins.sql', import.meta.url),
      'utf8'
    );
    await fixture.pool.query(migration);
    await fixture.pool.query(
      "INSERT INTO kilocode_users (id, user_numeric_id) VALUES ('oauth/synthetic-a', 1), ('synthetic-b', 2), ('synthetic-blocked', 3)"
    );
    const database = fixture.db;
    const input = {
      userId: 'oauth/synthetic-a',
      organizationId: null,
      sessionId: 'synthetic-session',
      usageId: usageId(start, 1),
      step: { stepKind: 'first_step' as const, clientRequestId: 'synthetic-request' },
    };
    const concurrent = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        issueManualOrigin(database, key, { ...input, usageId: usageId(start, i + 1) })
      )
    );
    assert.ok(concurrent.every(result => result !== null));
    const first = concurrent[0];
    assert.ok(first);
    assert.ok(
      concurrent.every(
        result =>
          result?.firstUsageId === first.firstUsageId && result.requestClaim === first.requestClaim
      )
    );
    const retry = await issueManualOrigin(database, key, {
      ...input,
      usageId: usageId(start + day, 100),
    });
    assert.equal(retry?.firstUsageId, first.firstUsageId);
    assert.equal(retry?.requestClaim, first.requestClaim);
    // The initial arrival never registers. The first eligible retry can establish the origin.
    const unregistered = {
      ...input,
      step: { stepKind: 'first_step' as const, clientRequestId: 'unregistered-original' },
    };
    const later = await issueManualOrigin(database, key, {
      ...unregistered,
      usageId: usageId(start + 100, 101),
    });
    assert.equal(later?.firstUsageId, usageId(start + 100, 101));
    const recovered = await issueManualOrigin(database, key, {
      ...unregistered,
      usageId: usageId(start + 200, 102),
    });
    assert.equal(recovered?.firstUsageId, later?.firstUsageId);
    assert.equal(recovered?.requestClaim, later?.requestClaim);
    assert.equal(recovered?.usageId, usageId(start + 200, 102));

    // Inverted completion: the retry registers before the initial arrival finishes.
    const inverted = {
      ...input,
      step: { stepKind: 'first_step' as const, clientRequestId: 'inverted-completion' },
    };
    const winner = await issueManualOrigin(database, key, {
      ...inverted,
      usageId: usageId(start + 100, 103),
    });
    assert.equal(winner?.firstUsageId, usageId(start + 100, 103));
    assert.equal(await issueManualOrigin(database, key, inverted), null);
    const reread = await issueManualOrigin(database, key, {
      ...inverted,
      usageId: usageId(start + 101, 104),
    });
    assert.equal(reread?.firstUsageId, winner?.firstUsageId);
    assert.equal(reread?.requestClaim, winner?.requestClaim);
    const otherOrg = await issueManualOrigin(database, key, {
      ...input,
      organizationId: 'synthetic-org',
    });
    const otherUser = await issueManualOrigin(database, key, { ...input, userId: 'synthetic-b' });
    assert.ok(otherOrg && otherUser);
    assert.notEqual(otherOrg.requestClaim, first.requestClaim);
    assert.notEqual(otherUser.requestClaim, first.requestClaim);
    assert.notEqual(otherOrg.requestClaim, otherUser.requestClaim);
    const boundary = await issueManualOrigin(database, key, {
      ...input,
      usageId: usageId(start + 35 * day, 101),
    });
    assert.equal(boundary?.firstUsageId, first.firstUsageId);
    assert.equal(
      await issueManualOrigin(database, key, {
        ...input,
        usageId: usageId(start + 35 * day + 1, 102),
      }),
      null
    );
    assert.equal(
      await issueManualOrigin(database, key, { ...input, usageId: usageId(start - 1, 103) }),
      null
    );
    await fixture.pool.query(
      "UPDATE kilocode_users SET blocked_at = now(), blocked_reason = 'erased' WHERE id = 'oauth/synthetic-a'"
    );
    await fixture.pool.query('DELETE FROM manual_request_origins WHERE user_numeric_id = 1');
    assert.equal(await issueManualOrigin(database, key, input), null);
    await fixture.pool.query(
      "UPDATE kilocode_users SET blocked_reason = 'blocked' WHERE id = 'synthetic-blocked'"
    );
    assert.equal(
      await issueManualOrigin(database, key, { ...input, userId: 'synthetic-blocked' }),
      null
    );
    const { rows } = await fixture.pool.query(
      'SELECT user_numeric_id FROM manual_request_origins ORDER BY user_numeric_id'
    );
    assert.deepEqual(rows, [{ user_numeric_id: 2 }]);
  } finally {
    await fixture?.pool.end();
    await admin.pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.pool.end();
  }
});
