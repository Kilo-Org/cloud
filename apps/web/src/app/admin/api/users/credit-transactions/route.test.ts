import { NextRequest } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { db, pool } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { credit_transactions } from '@kilocode/db/schema';
import { GET } from './route';

jest.mock('@kilocode/web-shared/lib/user/server');

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);

function requestFor(query: string): NextRequest {
  return new NextRequest(`https://example.test/admin/api/users/credit-transactions?${query}`);
}

describe('GET /admin/api/users/credit-transactions', () => {
  it('returns creator details and excludes organization transactions', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const recipient = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });

    await db.insert(credit_transactions).values([
      {
        kilo_user_id: recipient.id,
        created_by_kilo_user_id: admin.id,
        amount_microdollars: 1_000_000,
        is_free: true,
      },
      {
        kilo_user_id: recipient.id,
        created_by_kilo_user_id: admin.id,
        organization_id: crypto.randomUUID(),
        amount_microdollars: 2_000_000,
        is_free: true,
      },
    ]);

    const response = await GET(requestFor(`kilo_user_id=${encodeURIComponent(recipient.id)}`));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.credit_transactions).toHaveLength(1);
    expect(body.credit_transactions[0]).toMatchObject({
      created_by_kilo_user_id: admin.id,
      created_by_user_name: admin.google_user_name,
      created_by_user_email: admin.google_user_email,
    });
    expect(body.summary).toEqual({ total_count: 1, total_microdollars: 1_000_000 });
    expect(body.has_more).toBe(false);
    expect(body.next_cursor).toBeNull();
  });

  it('returns null creator fields for historical transactions', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const recipient = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });

    await db.insert(credit_transactions).values({
      kilo_user_id: recipient.id,
      amount_microdollars: 1_000_000,
      is_free: true,
    });

    const response = await GET(requestFor(`kilo_user_id=${encodeURIComponent(recipient.id)}`));
    const body = await response.json();

    expect(body.credit_transactions[0]).toMatchObject({
      created_by_kilo_user_id: null,
      created_by_user_name: null,
      created_by_user_email: null,
    });
  });

  it('keyset-pages tied timestamps disjointly under concurrent head inserts and reports full totals', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const recipient = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });

    const createdAt = '2026-01-01 00:00:00.000+00';
    const originalIds = Array.from({ length: 30 }, () => crypto.randomUUID());
    const amounts = originalIds.map((_, index) => 1_000_000 + index);
    await db.insert(credit_transactions).values(
      originalIds.map((id, index) => ({
        id,
        kilo_user_id: recipient.id,
        created_by_kilo_user_id: admin.id,
        created_at: createdAt,
        amount_microdollars: amounts[index]!,
        is_free: false,
        description: `tied transaction ${index}`,
      }))
    );
    await db.insert(credit_transactions).values({
      kilo_user_id: recipient.id,
      created_by_kilo_user_id: admin.id,
      organization_id: crypto.randomUUID(),
      created_at: createdAt,
      amount_microdollars: 9_000_000,
      is_free: false,
      description: 'organization transaction',
    });

    const personalTotal = amounts.reduce((sum, amount) => sum + amount, 0);
    const firstResponse = await GET(requestFor(`kilo_user_id=${encodeURIComponent(recipient.id)}`));
    const firstBody = await firstResponse.json();

    expect(firstResponse.status).toBe(200);
    expect(firstBody.credit_transactions).toHaveLength(25);
    expect(firstBody.has_more).toBe(true);
    expect(firstBody.next_cursor).toMatch(/\|/);
    expect(firstBody.summary).toEqual({
      total_count: 30,
      total_microdollars: personalTotal,
    });
    expect(firstBody.credit_transactions[0].created_at).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
    );

    // A newer row lands at the head between requests; keyset paging must not
    // repeat or skip the older tied rows.
    await db.insert(credit_transactions).values({
      kilo_user_id: recipient.id,
      created_by_kilo_user_id: admin.id,
      created_at: '2026-02-01 00:00:00.000+00',
      amount_microdollars: 5_000_000,
      is_free: false,
      description: 'inserted between pages',
    });

    const secondResponse = await GET(
      requestFor(
        `kilo_user_id=${encodeURIComponent(recipient.id)}&cursor=${encodeURIComponent(firstBody.next_cursor)}`
      )
    );
    const secondBody = await secondResponse.json();

    expect(secondResponse.status).toBe(200);
    expect(secondBody.credit_transactions).toHaveLength(5);
    expect(secondBody.has_more).toBe(false);
    expect(secondBody.next_cursor).toBeNull();

    const firstIds = new Set(firstBody.credit_transactions.map((tx: { id: string }) => tx.id));
    expect(secondBody.credit_transactions.some((tx: { id: string }) => firstIds.has(tx.id))).toBe(
      false
    );
    expect(
      [...firstBody.credit_transactions, ...secondBody.credit_transactions]
        .map((tx: { id: string }) => tx.id)
        .sort()
    ).toEqual([...originalIds].sort());
    expect(secondBody.summary).toEqual({
      total_count: 31,
      total_microdollars: personalTotal + 5_000_000,
    });
  });

  it('bounds the page query with limit+1, joins creators only after the page subquery, and avoids OFFSET', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const recipient = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });

    await db.insert(credit_transactions).values({
      kilo_user_id: recipient.id,
      created_by_kilo_user_id: admin.id,
      amount_microdollars: 1_000_000,
      is_free: true,
    });

    const querySpy = jest.spyOn(pool, 'query');
    const response = await GET(requestFor(`kilo_user_id=${encodeURIComponent(recipient.id)}`));
    expect(response.status).toBe(200);

    const captured = (querySpy.mock.calls as unknown as unknown[][]).map(call => {
      const first = call[0];
      const text =
        typeof first === 'string' ? first : ((first as { text?: string } | null)?.text ?? '');
      return { text, params: (call[1] ?? []) as unknown[] };
    });
    querySpy.mockRestore();

    const pageQuery = captured.find(
      call => call.text.includes('"credit_transactions_page"') && /\bleft join\b/i.test(call.text)
    );
    const summaryQuery = captured.find(
      call => /count\(\*\)/i.test(call.text) && /sum\(/i.test(call.text)
    );

    expect(pageQuery).toBeDefined();
    expect(pageQuery!.text).not.toMatch(/\boffset\b/i);
    expect(pageQuery!.params).toContain(26);

    const pageSource = pageQuery!.text.slice(
      0,
      pageQuery!.text.search(/\)\s+"credit_transactions_page"\s+left join\b/i)
    );
    const aliasJoin = pageQuery!.text.match(
      /\)\s+"credit_transactions_page"\s+left join\s+"kilocode_users"\s+on\b/i
    );
    expect(aliasJoin).not.toBeNull();
    expect(pageSource).toMatch(/\blimit\b/i);
    expect(pageQuery!.text.match(/\bleft join\b/gi)).toHaveLength(1);

    const outerQuery = pageQuery!.text.slice(aliasJoin!.index);
    expect(outerQuery).toMatch(/\border by\b/i);
    expect(outerQuery).toContain('"credit_transactions_page"."created_at" desc');
    expect(outerQuery).toContain('"credit_transactions_page"."id" desc');
    expect(outerQuery.indexOf('"credit_transactions_page"."created_at" desc')).toBeLessThan(
      outerQuery.indexOf('"credit_transactions_page"."id" desc')
    );

    expect(summaryQuery).toBeDefined();
    expect(summaryQuery!.text).not.toMatch(/\bleft join\b/i);
  });

  it('skips the summary aggregate and returns summary null when include_summary=false', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const recipient = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });

    await db.insert(credit_transactions).values({
      kilo_user_id: recipient.id,
      created_by_kilo_user_id: admin.id,
      amount_microdollars: 3_000_000,
      is_free: true,
    });

    const querySpy = jest.spyOn(pool, 'query');
    const response = await GET(
      requestFor(`kilo_user_id=${encodeURIComponent(recipient.id)}&include_summary=false`)
    );
    const body = await response.json();

    const captured = (querySpy.mock.calls as unknown as unknown[][]).map(call => {
      const first = call[0];
      return typeof first === 'string' ? first : ((first as { text?: string } | null)?.text ?? '');
    });
    querySpy.mockRestore();

    expect(response.status).toBe(200);
    expect(body.credit_transactions).toHaveLength(1);
    expect(body.summary).toBeNull();
    expect(
      captured.some(
        text => text.includes('"credit_transactions_page"') && /\bleft join\b/i.test(text)
      )
    ).toBe(true);
    expect(captured.some(text => /count\(\*\)/i.test(text) && /sum\(/i.test(text))).toBe(false);
  });

  it('rejects missing user id, malformed cursors, invalid limits, and invalid include_summary', async () => {
    const admin = await insertTestUser({ is_admin: true });
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });

    const queries = [
      '',
      `kilo_user_id=${encodeURIComponent('user')}&cursor=not-a-cursor`,
      `kilo_user_id=${encodeURIComponent('user')}&cursor=not-a-timestamp%7C00000000-0000-4000-8000-000000000000`,
      `kilo_user_id=${encodeURIComponent('user')}&limit=0`,
      `kilo_user_id=${encodeURIComponent('user')}&limit=101`,
      `kilo_user_id=${encodeURIComponent('user')}&limit=abc`,
      `kilo_user_id=${encodeURIComponent('user')}&include_summary=maybe`,
      `kilo_user_id=${encodeURIComponent('user')}&include_summary=TRUE`,
      `kilo_user_id=${encodeURIComponent('user')}&include_summary=`,
    ];

    for (const query of queries) {
      const response = await GET(requestFor(query));
      expect(response.status).toBe(400);
      const body = await response.json();
      expect(typeof body.error).toBe('string');
    }
  });
});
