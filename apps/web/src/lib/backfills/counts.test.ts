import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { db, readDb, cleanupDbForTest } from '@kilocode/web-shared/lib/drizzle';
import { createDeletionInProgressBlockedReason } from '@kilocode/db/user-soft-delete';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { countMissingBlockedAt } from './blocked-at';
import { countMissingBlockedUserPeppers } from './blocked-user-pepper';
import { countMissingUserBackfills, MISSING_BACKFILL_JOBS } from './counts';
import { countMissingEmailDomains } from './email-domain';
import { countMissingNormalizedEmails } from './normalized-email';
import { countMissingSafetyIdentifiers } from './safety-identifiers';
import { BACKFILL_JOBS, BACKFILL_MANIFEST } from './manifest';

jest.mock('@kilocode/web-shared/lib/drizzle', () => {
  const actual = jest.requireActual('@kilocode/web-shared/lib/drizzle');
  const snapshot: Record<PropertyKey, unknown> = {};
  const seen = new Set<PropertyKey>();
  for (
    let current: object | null = actual.readDb;
    current && current !== Object.prototype;
    current = Object.getPrototypeOf(current)
  ) {
    for (const key of Reflect.ownKeys(current)) {
      if (seen.has(key)) continue;
      seen.add(key);
      const value = Reflect.get(actual.readDb, key, actual.readDb);
      snapshot[key] = typeof value === 'function' ? value.bind(actual.readDb) : value;
    }
  }
  const readDb = new Proxy(snapshot, {
    get(target, prop, receiver) {
      if (Reflect.has(target, prop)) return Reflect.get(target, prop, receiver);
      const value = Reflect.get(actual.readDb, prop, actual.readDb);
      return typeof value === 'function' ? value.bind(actual.readDb) : value;
    },
  });
  return { ...actual, readDb };
});

beforeEach(async () => {
  await cleanupDbForTest();
});

afterEach(() => {
  jest.restoreAllMocks();
});

it('derives missing-count jobs from the shared manifest in schedule order', () => {
  expect(BACKFILL_JOBS).toEqual([
    'normalized-email',
    'email-domain',
    'block-blacklisted-domains',
    'blocked-at',
    'blocked-user-pepper',
    'safety-identifiers',
  ]);
  expect(MISSING_BACKFILL_JOBS).toEqual(
    BACKFILL_JOBS.filter(job => BACKFILL_MANIFEST[job].countField === 'missing')
  );
  expect(new Set(BACKFILL_JOBS.map(job => BACKFILL_MANIFEST[job].scheduledName)).size).toBe(
    BACKFILL_JOBS.length
  );
  expect(new Set(BACKFILL_JOBS.map(job => BACKFILL_MANIFEST[job].endpoint)).size).toBe(
    BACKFILL_JOBS.length
  );
  expect(new Set(BACKFILL_JOBS.map(job => BACKFILL_MANIFEST[job].auditAction)).size).toBe(
    BACKFILL_JOBS.length
  );
});

it('computes all five missing counts in a single query over users', async () => {
  // Missing all five.
  await insertTestUser();
  // Filled everything.
  await insertTestUser({
    normalized_email: 'filled@example.com',
    email_domain: 'example.com',
    blocked_reason: 'manual',
    blocked_at: '2026-01-01T00:00:00.000Z',
    api_token_pepper: 'pepper',
    openrouter_upstream_safety_identifier: 'upstream-filled',
    openrouter_downstream_safety_identifier: 'downstream-filled',
    vercel_downstream_safety_identifier: 'vercel-filled',
  });
  // Blocked without blocked_at.
  await insertTestUser({
    normalized_email: 'blocked@example.com',
    email_domain: 'example.com',
    blocked_reason: 'manual',
    api_token_pepper: 'pepper',
    openrouter_upstream_safety_identifier: 'upstream-blocked',
    openrouter_downstream_safety_identifier: 'downstream-blocked',
    vercel_downstream_safety_identifier: 'vercel-blocked',
  });
  // Blocked without a pepper.
  await insertTestUser({
    normalized_email: 'blocked-pepper@example.com',
    email_domain: 'example.com',
    blocked_reason: 'manual',
    blocked_at: '2026-01-01T00:00:00.000Z',
    openrouter_upstream_safety_identifier: 'upstream-pepper',
    openrouter_downstream_safety_identifier: 'downstream-pepper',
    vercel_downstream_safety_identifier: 'vercel-pepper',
  });
  // Deletion in progress: still needs safety identifiers, but not email columns.
  await insertTestUser({
    normalized_email: null,
    email_domain: null,
    blocked_reason: createDeletionInProgressBlockedReason(),
  });

  const primaryExecuteSpy = jest.spyOn(db, 'execute');
  const executeSpy = jest.spyOn(readDb, 'execute');
  const counts = await countMissingUserBackfills();

  expect(primaryExecuteSpy).not.toHaveBeenCalled();
  expect(executeSpy).toHaveBeenCalledTimes(1);
  const statement = executeSpy.mock.calls[0]?.[0];
  expect(statement).toBeDefined();
  const { sql: text } = new PgDialect().sqlToQuery(statement as SQL);
  expect(text.match(/count\(\*\)::int/gi)).toHaveLength(5);
  expect(text.match(/\bwhere\b/gi)).toHaveLength(5);
  expect(text).toMatch(/"normalized_email"\s+is\s+null/i);
  expect(text).not.toMatch(/substring\([^)]*normalized_email/i);
  expect(text).toMatch(/"email_domain"\s+is\s+null/i);
  expect(text).toMatch(/"blocked_at"\s+is\s+null/i);
  expect(text).toMatch(/"api_token_pepper"\s+is\s+null/i);
  expect(text).toMatch(/"openrouter_upstream_safety_identifier"\s+is\s+null/i);
  expect(counts).toEqual({
    'normalized-email': 1,
    'email-domain': 1,
    'blocked-at': 1,
    'blocked-user-pepper': 2,
    'safety-identifiers': 2,
  });

  const primarySelectSpy = jest.spyOn(db, 'select');
  const selectSpy = jest.spyOn(readDb, 'select');
  const missingBlockedAt = await countMissingBlockedAt();

  expect(missingBlockedAt).toBe(counts['blocked-at']);
  expect(primarySelectSpy).not.toHaveBeenCalled();
  expect(selectSpy).toHaveBeenCalledTimes(1);

  executeSpy.mockRestore();
  expect(await countMissingNormalizedEmails()).toBe(counts['normalized-email']);
  expect(await countMissingEmailDomains()).toBe(counts['email-domain']);
  expect(await countMissingBlockedUserPeppers()).toBe(counts['blocked-user-pepper']);
  expect(await countMissingSafetyIdentifiers()).toBe(counts['safety-identifiers']);
});

it('counts only normalized emails whose canonical form changes', async () => {
  await insertTestUser({ normalized_email: 'legacy@münchen.example' });
  await insertTestUser({ normalized_email: 'unchanged@münchen\u200c.example' });

  expect((await countMissingUserBackfills())['normalized-email']).toBe(1);
  expect(await countMissingNormalizedEmails()).toBe(1);
});
