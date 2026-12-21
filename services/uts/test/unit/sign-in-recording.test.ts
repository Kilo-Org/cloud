import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import type { UtsDb } from '../../src/db/client';
import { recordDeviceSignIn } from '../../src/notices/sign-in';
import { openBrowserSession } from '../../src/signin/identity-settlement';

/**
 * Sign-in recording must take the session columns its callers already hold and write the whole
 * observation in one writable CTE, without a round trip to read the session back.
 */

const dialect = new PgDialect();

function fakeTx(rows: unknown[] = []) {
  const queries: { sql: string; params: unknown[] }[] = [];
  const selects: unknown[][] = [];
  const tx = {
    execute: async (query: SQL) => {
      queries.push(dialect.sqlToQuery(query));
      return { rows, fields: [], rowCount: rows.length, command: 'WITH' };
    },
    select: (...args: unknown[]) => {
      selects.push(args);
      throw new Error('unexpected select during sign-in recording');
    },
  } as unknown as UtsDb;
  return { tx, queries, selects };
}

const deviceRow: Parameters<typeof recordDeviceSignIn>[1] = {
  accountId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  deviceSessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  dpopJkt: Buffer.alloc(32, 7),
  parentGrantId: null,
  amr: ['passkey'],
  clientClass: 'desktop',
  deviceLabel: 'Kilo CLI 1.2.3',
  platform: 'linux',
  clientIp: '198.51.100.7',
  asn: 3320,
  country: 'DE',
  city: 'Berlin',
};

const browserSession = {
  id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  accountId: deviceRow.accountId,
  environment: 'development' as const,
  network: {
    userAgent: 'Mozilla/5.0 (Macintosh) Firefox/140.0',
    clientIp: '203.0.113.9',
    asn: 3215,
    country: 'FR',
    city: 'Paris',
  },
  sessionTokenHash: new Uint8Array(32).fill(1),
};

describe('sign-in recording', () => {
  it('records a device sign-in without reading the session back', async () => {
    const { tx, queries, selects } = fakeTx();
    await recordDeviceSignIn(tx, deviceRow);

    expect(selects).toEqual([]);
    expect(queries).toHaveLength(2);
    const [compiled, prune] = queries;
    expect(compiled.sql).toContain('WITH baseline AS');
    expect(compiled.sql).toContain('ON CONFLICT (account_id, device_key)');
    expect(compiled.sql).toContain('ON CONFLICT (account_id, network_key)');
    expect(compiled.sql).toMatch(/FROM inserted_sign_in\s*$/);
    expect(compiled.sql).not.toContain('DELETE FROM');
    expect(prune.sql).toContain('DELETE FROM');
    expect(prune.sql).toContain('OFFSET 50');
    expect(compiled.params).toContain('Kilo CLI 1.2.3');
    expect(compiled.params).toContain('linux');
    expect(compiled.params).toContain('198.51.100.7');
    expect(compiled.params).toContain(3320);
    expect(compiled.params).toContain('DE');
    expect(compiled.params).toContain('Berlin');

    const details = compiled.params.find(
      value => typeof value === 'string' && value.startsWith('{"sessionKind"')
    );
    expect(details).toBeDefined();
    expect(JSON.parse(details as string)).toEqual({
      sessionKind: 'device',
      deviceKind: 'desktop',
      country: 'DE',
      city: 'Berlin',
      methods: ['passkey'],
    });
  });

  it('records a browser sign-in through the session insert', async () => {
    const { tx, queries, selects } = fakeTx([
      { id: browserSession.id, auth_time: new Date('2026-01-01T00:00:00Z') },
    ]);
    await openBrowserSession(tx, browserSession, browserSession.accountId, 'oauth', {});

    expect(selects).toEqual([]);
    expect(queries).toHaveLength(2);
    const [compiled, prune] = queries;
    expect(compiled.sql).toMatch(/with inserted_session as/i);
    expect(compiled.sql).toContain('inserted_sign_in AS');
    expect(compiled.sql).toContain('id IS DISTINCT FROM (SELECT id FROM inserted_session)');
    expect(compiled.sql).toContain('CROSS JOIN inserted_session');
    expect(compiled.sql).toContain('ON CONFLICT (account_id, network_key)');
    expect(compiled.sql).toContain('AND EXISTS (SELECT 1 FROM inserted_session)');
    expect(prune.sql).toContain('DELETE FROM');
    const details = compiled.params.find(
      value => typeof value === 'string' && value.startsWith('{"sessionKind"')
    );
    expect(details).toBeDefined();
    const parsed = JSON.parse(details as string);
    expect(parsed).toEqual({
      sessionKind: 'browser',
      deviceKind: 'browser',
      country: 'FR',
      city: 'Paris',
      methods: ['oauth'],
    });
    expect(JSON.stringify(parsed)).not.toContain('Mozilla');
  });

  it('skips a widget grant with zero queries', async () => {
    const { tx, queries, selects } = fakeTx();
    await recordDeviceSignIn(tx, {
      ...deviceRow,
      parentGrantId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    });
    expect(queries).toEqual([]);
    expect(selects).toEqual([]);
  });
});
