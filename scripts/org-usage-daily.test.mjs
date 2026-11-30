import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  HOUR_MS,
  chunkSql,
  csvCell,
  formatMillionths,
  hourStarts,
  parseOptions,
  psqlInvocation,
  sqlLiteral,
  sumDaily,
  toCsv,
} from './org-usage-daily.mjs';

const ORG = '00000000-0000-4000-8000-000000000001';
const NOW = Date.parse('2026-11-30T10:25:00Z');

describe('parseOptions', () => {
  it('floors dates to whole hours and defaults until to the end of the current hour', () => {
    const options = parseOptions(['--org', ORG, '--since', '2026-11-24'], NOW);
    assert.equal(options.since, Date.parse('2026-11-24T00:00:00Z'));
    assert.equal(options.until, Date.parse('2026-11-30T11:00:00Z'));
    assert.equal(options.cacheDir, 'org-usage-daily.csv.chunks');
  });

  it('rejects a missing or invalid organization id', () => {
    assert.throws(() => parseOptions(['--since', '2026-11-24'], NOW), /--org/);
    assert.throws(
      () => parseOptions(['--org', "x'; DROP TABLE t; --", '--since', '2026-11-24'], NOW),
      /--org/
    );
  });

  it('rejects an empty range and invalid numbers', () => {
    assert.throws(
      () => parseOptions(['--org', ORG, '--since', '2026-11-24', '--until', '2026-11-24'], NOW),
      /--until/
    );
    assert.throws(
      () => parseOptions(['--org', ORG, '--since', '2026-11-24', '--concurrency', '0'], NOW),
      /--concurrency/
    );
  });

  it('disables the cache with --no-cache', () => {
    const options = parseOptions(['--org', ORG, '--since', '2026-11-24', '--no-cache'], NOW);
    assert.equal(options.cacheDir, null);
  });
});

describe('hourStarts', () => {
  it('lists every hour in the half-open range', () => {
    const since = Date.parse('2026-11-24T22:00:00Z');
    const hours = hourStarts(since, since + 3 * HOUR_MS);
    assert.deepEqual(
      hours.map(h => new Date(h).toISOString()),
      ['2026-11-24T22:00:00.000Z', '2026-11-24T23:00:00.000Z', '2026-11-25T00:00:00.000Z']
    );
  });
});

describe('SQL builders', () => {
  it('escapes literals', () => {
    assert.equal(sqlLiteral("o'brien"), "'o''brien'");
  });

  it('bounds a chunk to one hour and reports market cost for BYOK', () => {
    const from = Date.parse('2026-11-24T05:00:00Z');
    const sql = chunkSql([ORG], from, from + HOUR_MS);
    assert.match(sql, /mu\.created_at >= '2026-11-24T05:00:00\.000Z'/);
    assert.match(sql, /mu\.created_at < '2026-11-24T06:00:00\.000Z'/);
    assert.match(
      sql,
      /WHEN meta\.is_user_byok THEN COALESCE\(meta\.market_cost, 0\) ELSE mu\.cost/
    );
    assert.match(sql, new RegExp(`ARRAY\\['${ORG}'\\]::uuid\\[\\]`));
  });
});

describe('sumDaily', () => {
  it('sums hours into UTC days per dimension tuple without losing precision', () => {
    const row = (overrides = {}) => ({
      org_id: ORG,
      user_id: 'oauth/user-1',
      model: 'anthropic/claude-sonnet-5.5',
      project: null,
      byok: false,
      cost: '9007199254740993',
      tokens: '1500000',
      requests: '3',
      missing_market_cost: '0',
      ...overrides,
    });
    const chunks = new Map([
      [Date.parse('2026-11-24T22:00:00Z'), [row(), row({ byok: true, missing_market_cost: '2' })]],
      [Date.parse('2026-11-24T23:00:00Z'), [row({ cost: '7' })]],
      [Date.parse('2026-11-25T00:00:00Z'), [row()]],
    ]);
    const { entries, missingMarketCost } = sumDaily(chunks);
    assert.equal(entries.length, 3);
    assert.equal(missingMarketCost, 2n);
    const day1 = entries.find(e => e.date === '2026-11-24' && !e.byok);
    assert.equal(day1.cost, 9007199254741000n);
    assert.equal(day1.tokens, 3_000_000n);
    assert.equal(day1.requests, 6n);
  });
});

describe('CSV output', () => {
  it('formats millionths exactly', () => {
    assert.equal(formatMillionths(0n), '0.000000');
    assert.equal(formatMillionths(1_234_567n), '1.234567');
    assert.equal(formatMillionths(-5n), '-0.000005');
  });

  it('quotes cells that need it', () => {
    assert.equal(csvCell(null), '');
    assert.equal(csvCell('a,b'), '"a,b"');
    assert.equal(csvCell('say "hi"'), '"say ""hi"""');
  });

  it('resolves names, falls back to ids and sorts rows', () => {
    const entry = (date, userId) => ({
      date,
      orgId: ORG,
      userId,
      model: 'openai/gpt-6-luna',
      project: 'repo, main',
      byok: true,
      cost: 2_500_000n,
      tokens: 12_000_000n,
      requests: 4n,
    });
    const csv = toCsv(
      [entry('2026-11-25', 'u1'), entry('2026-11-24', 'u2')],
      new Map([[ORG, 'Engineering']]),
      new Map([['u1', 'one@example.com']])
    );
    assert.equal(
      csv,
      [
        'date,suborg_name,user_email,requested_model,project,is_user_byok,cost_usd,tokens_millions,requests',
        '2026-11-24,Engineering,u2,openai/gpt-6-luna,"repo, main",true,2.500000,12.000000,4',
        '2026-11-25,Engineering,one@example.com,openai/gpt-6-luna,"repo, main",true,2.500000,12.000000,4',
        '',
      ].join('\n')
    );
  });
});

describe('psqlInvocation', () => {
  it('moves the password out of the arguments and runs read-only with a timeout', () => {
    // Built from parts so secret scanners do not flag a credential-shaped literal.
    const url = new URL('postgresql://db.example.com:5432/postgres?sslmode=require');
    url.username = 'reader';
    url.password = 'p@ss';
    const { args, env } = psqlInvocation(url.toString(), 'SELECT 1', 90);
    assert.equal(env.PGPASSWORD, 'p@ss');
    assert.ok(!args.join(' ').includes('p%40ss'));
    assert.ok(!args.join(' ').includes('p@ss'));
    assert.ok(args.includes('postgresql://reader@db.example.com:5432/postgres?sslmode=require'));
    assert.ok(args.includes('BEGIN TRANSACTION READ ONLY'));
    assert.ok(args.includes("SET LOCAL statement_timeout = '90s'"));
  });
});
