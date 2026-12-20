import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import type { UtsDb } from '../../src/db/client';
import { recordBrowserSignIn, recordDeviceSignIn } from '../../src/notices/sign-in';

/**
 * Sign-in recording must take the session columns its callers already hold and write the whole
 * observation in one writable CTE, without a round trip to read the session back.
 */

const dialect = new PgDialect();

function fakeTx(needsPrune = false) {
  const queries: { sql: string; params: unknown[] }[] = [];
  const selects: unknown[][] = [];
  const tx = {
    execute: async (query: SQL) => {
      queries.push(dialect.sqlToQuery(query));
      const rows = /needs_prune/i.test(queries[queries.length - 1].sql)
        ? [{ needs_prune: needsPrune }]
        : [];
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

const browserRow: Parameters<typeof recordBrowserSignIn>[1] = {
  id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  accountId: deviceRow.accountId,
  tokenHash: Buffer.alloc(32, 1),
  deviceKeyHash: Buffer.alloc(32, 2),
  amr: ['oauth'],
  userAgent: 'Mozilla/5.0 (Macintosh) Firefox/140.0',
  clientIp: '203.0.113.9',
  asn: 3215,
  country: 'FR',
  city: 'Paris',
};

describe('sign-in recording', () => {
  it('records a device sign-in without reading the session back', async () => {
    const { tx, queries, selects } = fakeTx();
    await recordDeviceSignIn(tx, deviceRow);

    expect(selects).toEqual([]);
    expect(queries).toHaveLength(1);
    const [compiled] = queries;
    expect(compiled.sql).toContain('WITH baseline AS');
    expect(compiled.sql).toContain('ON CONFLICT (account_id, device_key)');
    expect(compiled.sql).toContain('ON CONFLICT (account_id, network_key)');
    expect(compiled.sql).toMatch(/FROM inserted_sign_in\s*$/);
    expect(compiled.sql).toContain('needs_prune');
    expect(compiled.sql).toContain('OFFSET 48 LIMIT 1');
    expect(compiled.sql).not.toContain('DELETE FROM');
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

  it('records a browser sign-in, keeping the client label out of the notice', async () => {
    const { tx, queries, selects } = fakeTx();
    await recordBrowserSignIn(tx, browserRow);

    expect(selects).toEqual([]);
    expect(queries).toHaveLength(1);
    const [compiled] = queries;
    expect(compiled.sql).toContain('WITH baseline AS');
    expect(compiled.sql).not.toContain('DELETE FROM');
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

  it('prunes sign-ins when the consolidated CTE probes past the forty-ninth row', async () => {
    const { tx, queries } = fakeTx(true);
    await recordBrowserSignIn(tx, browserRow);

    expect(queries).toHaveLength(2);
    const [compiled, prune] = queries;
    expect(compiled.sql).toContain('needs_prune');
    expect(compiled.sql).not.toContain('DELETE FROM');
    expect(prune.sql).toContain('DELETE FROM');
    expect(prune.sql).toContain('OFFSET 50');
  });

  it('skips both guarded cases with zero queries', async () => {
    const { tx, queries, selects } = fakeTx();
    await recordBrowserSignIn(tx, { ...browserRow, tokenHash: null });
    await recordDeviceSignIn(tx, {
      ...deviceRow,
      parentGrantId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    });
    expect(queries).toEqual([]);
    expect(selects).toEqual([]);
  });
});
