import { describe, test, expect, jest } from '@jest/globals';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';

import {
  getCreditTransactionsForOrganization,
  getCreditTransactionsForOrganizationPage,
} from '@kilocode/web-shared/lib/creditTransactions';
import { db, pool } from '@kilocode/web-shared/lib/drizzle';
import { credit_transactions } from '@kilocode/db/schema';

function whereClause(text: string): string {
  const match = text.match(/\bwhere\s+(.+?)\s+order by\s/);
  return match ? match[1] : '';
}

describe('getCreditTransactionsForOrganizationPage', () => {
  test('pages 26 transactions into 25 entries and matches the summary for the excluded set', async () => {
    const user = await insertTestUser();
    const org = await createTestOrganization('page org', user.id, 0);

    const purchases = Array.from({ length: 26 }, () => ({
      kilo_user_id: user.id,
      organization_id: org.id,
      is_free: false,
      amount_microdollars: 1_000_000,
      description: 'purchase',
      expiry_date: '2026-11-01 12:34:56.789+00',
    }));
    await db.insert(credit_transactions).values(purchases);

    // kpo:consumption rows must be absent from both the page and the summary.
    await db.insert(credit_transactions).values([
      {
        kilo_user_id: user.id,
        organization_id: org.id,
        is_free: true,
        amount_microdollars: 5_000_000,
        credit_category: 'kpo:consumption:models',
        description: 'consumption',
      },
      {
        kilo_user_id: user.id,
        organization_id: org.id,
        is_free: true,
        amount_microdollars: 5_000_000,
        credit_category: 'kpo:consumption:models',
        description: 'consumption',
      },
    ]);

    const page = await getCreditTransactionsForOrganizationPage(org.id);

    expect(page.entries).toHaveLength(25);
    expect(page.hasMore).toBe(true);
    const lastEntry = page.entries[24]!;
    const [cursorCreatedAt, cursorId] = page.nextCursor!.split('|');
    expect(cursorId).toBe(lastEntry.id);
    expect(cursorCreatedAt).toMatch(
      /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?[+-]\d{2}(:\d{2})?$/
    );
    expect(lastEntry.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(new Date(cursorCreatedAt!).toISOString()).toBe(
      new Date(lastEntry.created_at).toISOString()
    );
    for (const entry of page.entries) {
      expect(entry.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      expect(entry.expiry_date).toBe('2026-11-01T12:34:56.789Z');
    }
    expect(page.entries.every(entry => !entry.credit_category?.startsWith('kpo:consumption'))).toBe(
      true
    );

    expect(page.summary).toEqual({
      total_promotional_musd: 0,
      total_purchased_musd: 26_000_000,
      credit_transaction_count: 26,
    });
  });

  test('returns empty entries, hasMore false, and zero summary for an empty organization', async () => {
    const user = await insertTestUser();
    const org = await createTestOrganization('empty page org', user.id, 0);

    const page = await getCreditTransactionsForOrganizationPage(org.id);

    expect(page.entries).toEqual([]);
    expect(page.hasMore).toBe(false);
    expect(page.nextCursor).toBeNull();
    expect(page.summary).toEqual({
      total_promotional_musd: 0,
      total_purchased_musd: 0,
      credit_transaction_count: 0,
    });
  });

  test('page SQL keeps the old where clause and adds id ordering plus limit+1', async () => {
    const user = await insertTestUser();
    const org = await createTestOrganization('sql page org', user.id, 0);

    const querySpy = jest.spyOn(pool, 'query');

    await getCreditTransactionsForOrganization(org.id);
    await getCreditTransactionsForOrganizationPage(org.id);

    const captured = (querySpy.mock.calls as unknown as unknown[][]).map(call => {
      const first = call[0];
      const text =
        typeof first === 'string' ? first : ((first as { text?: string } | null)?.text ?? '');
      return { text, params: (call[1] ?? []) as unknown[] };
    });

    const oldQuery = captured.find(call => call.text.includes('from "credit_transactions"'));
    const pageQuery = captured.find(call => call.text.includes('"id" desc'));

    expect(oldQuery).toBeDefined();
    expect(pageQuery).toBeDefined();

    expect(whereClause(pageQuery!.text)).toBe(whereClause(oldQuery!.text));

    expect(pageQuery!.text).toContain('"created_at" desc');
    expect(pageQuery!.text.indexOf('"created_at" desc')).toBeLessThan(
      pageQuery!.text.indexOf('"id" desc')
    );
    expect(oldQuery!.text).not.toContain('"id" desc');

    expect(pageQuery!.params).toContain(26);

    querySpy.mockRestore();
  });

  // An OFFSET cursor breaks here: a row inserted at the head between the two
  // requests shifts every later page, so page 2 repeats a page-1 row.
  test('keeps page 2 disjoint from page 1 when a new transaction lands between requests', async () => {
    const user = await insertTestUser();
    const org = await createTestOrganization('stable page org', user.id, 0);

    await db.insert(credit_transactions).values(
      Array.from({ length: 30 }, (_, index) => ({
        kilo_user_id: user.id,
        organization_id: org.id,
        is_free: false,
        amount_microdollars: 1_000_000,
        description: `purchase ${index}`,
      }))
    );

    const first = await getCreditTransactionsForOrganizationPage(org.id);
    expect(first.hasMore).toBe(true);

    await db.insert(credit_transactions).values({
      kilo_user_id: user.id,
      organization_id: org.id,
      is_free: false,
      amount_microdollars: 9_000_000,
      description: 'inserted between pages',
    });

    const second = await getCreditTransactionsForOrganizationPage(org.id, first.nextCursor);

    const firstIds = new Set(first.entries.map(entry => entry.id));
    expect(second.entries.some(entry => firstIds.has(entry.id))).toBe(false);
    expect(second.entries).toHaveLength(5);
  });

  test('a cursor without a usable timestamp reads as no cursor', async () => {
    const user = await insertTestUser();
    const org = await createTestOrganization('timestamp cursor org', user.id, 0);

    await db.insert(credit_transactions).values(
      Array.from({ length: 30 }, (_, index) => ({
        kilo_user_id: user.id,
        organization_id: org.id,
        is_free: false,
        amount_microdollars: 1_000_000,
        description: `purchase ${index}`,
      }))
    );

    const first = await getCreditTransactionsForOrganizationPage(org.id);
    const firstIds = first.entries.map(entry => entry.id);
    expect(first.hasMore).toBe(true);

    for (const cursor of [
      'not-a-timestamp|00000000-0000-4000-8000-000000000000',
      '2026-02-30 00:00:00+00|00000000-0000-4000-8000-000000000000',
    ]) {
      const page = await getCreditTransactionsForOrganizationPage(org.id, cursor);

      expect(page.entries.map(entry => entry.id)).toEqual(firstIds);
      expect(page.hasMore).toBe(true);
    }
  });

  test('a cursor without a usable id reads as no cursor', async () => {
    const user = await insertTestUser();
    const org = await createTestOrganization('id cursor org', user.id, 0);

    await db.insert(credit_transactions).values(
      Array.from({ length: 30 }, (_, index) => ({
        kilo_user_id: user.id,
        organization_id: org.id,
        is_free: false,
        amount_microdollars: 1_000_000,
        description: `purchase ${index}`,
      }))
    );

    const first = await getCreditTransactionsForOrganizationPage(org.id);
    expect(first.hasMore).toBe(true);
    const validCursor = first.nextCursor!;
    const createdAt = validCursor.slice(0, validCursor.indexOf('|'));

    // The timestamp segment is the one a valid cursor carries; only the id is malformed.
    const page = await getCreditTransactionsForOrganizationPage(org.id, `${createdAt}|not-a-uuid`);

    expect(page.entries.map(entry => entry.id)).toEqual(first.entries.map(entry => entry.id));
    expect(page.hasMore).toBe(true);
  });

  test('includeSummary false skips the summary query and omits summary across pages', async () => {
    const user = await insertTestUser();
    const org = await createTestOrganization('no summary org', user.id, 0);

    await db.insert(credit_transactions).values(
      Array.from({ length: 30 }, (_, index) => ({
        kilo_user_id: user.id,
        organization_id: org.id,
        is_free: false,
        amount_microdollars: 1_000_000,
        description: `purchase ${index}`,
      }))
    );

    const querySpy = jest.spyOn(pool, 'query');
    const summaryQueryCount = () =>
      (querySpy.mock.calls as unknown as unknown[][]).filter(call => {
        const first = call[0];
        const text =
          typeof first === 'string' ? first : ((first as { text?: string } | null)?.text ?? '');
        return text.includes('credit_transaction_count');
      }).length;

    try {
      const first = await getCreditTransactionsForOrganizationPage(org.id, undefined, {
        includeSummary: false,
      });

      expect(summaryQueryCount()).toBe(0);
      expect('summary' in first).toBe(false);
      expect(first.entries).toHaveLength(25);
      expect(first.hasMore).toBe(true);
      expect(first.nextCursor).not.toBeNull();

      const second = await getCreditTransactionsForOrganizationPage(org.id, first!.nextCursor, {
        includeSummary: false,
      });

      expect(summaryQueryCount()).toBe(0);
      expect('summary' in second).toBe(false);
      expect(second.entries).toHaveLength(5);
      expect(second.hasMore).toBe(false);
      expect(second.nextCursor).toBeNull();

      const firstIds = new Set(first.entries.map(entry => entry.id));
      expect(second.entries.some(entry => firstIds.has(entry.id))).toBe(false);

      const malformed = await getCreditTransactionsForOrganizationPage(
        org.id,
        'not-a-timestamp|00000000-0000-4000-8000-000000000000',
        { includeSummary: false }
      );

      expect(summaryQueryCount()).toBe(0);
      expect('summary' in malformed).toBe(false);
      expect(malformed.entries.map(entry => entry.id)).toEqual(
        first.entries.map(entry => entry.id)
      );
    } finally {
      querySpy.mockRestore();
    }
  });

  test('includeSummary true runs the summary query and returns summary', async () => {
    const user = await insertTestUser();
    const org = await createTestOrganization('explicit summary org', user.id, 0);

    const querySpy = jest.spyOn(pool, 'query');
    const summaryQueryCount = () =>
      (querySpy.mock.calls as unknown as unknown[][]).filter(call => {
        const first = call[0];
        const text =
          typeof first === 'string' ? first : ((first as { text?: string } | null)?.text ?? '');
        return text.includes('credit_transaction_count');
      }).length;

    try {
      const page = await getCreditTransactionsForOrganizationPage(org.id, undefined, {
        includeSummary: true,
      });

      expect(summaryQueryCount()).toBe(1);
      expect(page.summary).toEqual({
        total_promotional_musd: 0,
        total_purchased_musd: 0,
        credit_transaction_count: 0,
      });
    } finally {
      querySpy.mockRestore();
    }
  });
});
