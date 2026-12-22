import { getGravatarUrl } from '@/lib/gravatar';
import { isAllowedSalesDemoEmail } from './sales-demo-email';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import {
  SALES_DEMO_MEMBER_BLOCKED_REASON,
  SALES_DEMO_MEMBER_COUNT,
  ensureSalesDemoUsers,
  salesDemoMemberEmail,
  salesDemoMemberId,
  salesDemoMemberName,
} from './sales-demo';

describe('sales demo email allow-list', () => {
  it.each([['dev@kilocode.ai'], ['dev@anaconda.com']])('accepts %s', email => {
    expect(isAllowedSalesDemoEmail(email)).toBe(true);
  });

  it.each([['dev@gmail.com'], ['dev@example.com']])('rejects %s', email => {
    expect(isAllowedSalesDemoEmail(email)).toBe(false);
  });
});

describe('sales demo member helpers', () => {
  it('formats the first member email from the human name', () => {
    expect(salesDemoMemberEmail(1)).toBe('ava.chen@harborline.ai');
  });

  it('formats the last member name from the human name', () => {
    expect(salesDemoMemberName(25)).toBe('Nora Green');
  });

  it('emits a harborline.ai email for every member and never example.com', () => {
    for (let n = 1; n <= SALES_DEMO_MEMBER_COUNT; n++) {
      const email = salesDemoMemberEmail(n);
      expect(email).toMatch(/@harborline\.ai$/);
      expect(email).not.toMatch(/example\.com$/);
      expect(salesDemoMemberName(n)).toMatch(/^\S+ \S+$/);
    }
  });

  it('upserts all demo members in a single batched insert', async () => {
    const onConflictDoUpdate = jest.fn();
    const valuesCalls: unknown[] = [];
    const insert = jest.fn(() => ({
      values: (values: unknown) => {
        valuesCalls.push(values);
        return { onConflictDoUpdate };
      },
    }));
    const txn = { insert } as unknown as DrizzleTransaction;

    const ids = await ensureSalesDemoUsers(txn);

    expect(insert).toHaveBeenCalledTimes(1);
    expect(valuesCalls).toHaveLength(1);
    const rows = valuesCalls[0] as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(SALES_DEMO_MEMBER_COUNT);
    expect(ids).toEqual(
      Array.from({ length: SALES_DEMO_MEMBER_COUNT }, (_, index) => salesDemoMemberId(index + 1))
    );
    const email = salesDemoMemberEmail(1);
    expect(rows[0]).toEqual({
      id: salesDemoMemberId(1),
      google_user_email: email,
      google_user_name: salesDemoMemberName(1),
      google_user_image_url: getGravatarUrl(email, 'identicon'),
      stripe_customer_id: 'cus_sales_demo_01',
      normalized_email: email,
      blocked_at: expect.any(String),
      blocked_reason: SALES_DEMO_MEMBER_BLOCKED_REASON,
    });
    for (const row of rows) {
      expect(row.blocked_at).toEqual(expect.any(String));
      expect(row.blocked_reason).toBe(SALES_DEMO_MEMBER_BLOCKED_REASON);
    }
    expect(SALES_DEMO_MEMBER_BLOCKED_REASON).not.toMatch(/^(soft-deleted|deletion-in-progress)/);
    expect(onConflictDoUpdate).toHaveBeenCalledTimes(1);
    expect(onConflictDoUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        target: expect.anything(),
        set: expect.objectContaining({
          google_user_email: expect.anything(),
          google_user_name: expect.anything(),
          google_user_image_url: expect.anything(),
          normalized_email: expect.anything(),
          blocked_at: expect.anything(),
          blocked_reason: expect.anything(),
        }),
      })
    );
  });
});
