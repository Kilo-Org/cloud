import { NextRequest } from 'next/server';
import { captureException } from '@sentry/nextjs';
import { restoreSalesDemoOrganization, salesDemoMemberId } from '@/lib/organizations/sales-demo';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

beforeEach(() => {
  process.env.CRON_SECRET = 'cron-secret';
});

jest.mock('@/lib/organizations/sales-demo', () => ({
  ...jest.requireActual('@/lib/organizations/sales-demo'),
  restoreSalesDemoOrganization: jest.fn(),
}));

import { db } from '@kilocode/web-shared/lib/drizzle';
import { kilocode_users, organizations } from '@kilocode/db/schema';
import { inArray } from 'drizzle-orm';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import type { User } from '@kilocode/db/schema';
import { deleteAllSalesDemoOrgs } from '@/tests/helpers/sales-demo.helper';
import { GET } from './route';

const mockedCaptureException = jest.mocked(captureException);
const mockedRestoreSalesDemoOrganization = jest.mocked(restoreSalesDemoOrganization);

describe('GET /api/cron/sales-demo-reset failure handling', () => {
  let admin: User;
  let target: User;

  beforeAll(async () => {
    await deleteAllSalesDemoOrgs();

    admin = await insertTestUser({
      google_user_email: 'sales-demo-cron-failure-admin@kilocode.ai',
      google_user_name: 'Sales Demo Cron Failure Admin',
      is_admin: true,
    });

    target = await insertTestUser({
      google_user_email: 'sales-demo-cron-failure-target@kilocode.ai',
      google_user_name: 'Sales Demo Cron Failure Target',
      normalized_email: 'sales-demo-cron-failure-target@kilocode.ai',
    });
  });

  afterAll(async () => {
    await deleteAllSalesDemoOrgs();
    const demoIds = Array.from({ length: 25 }, (_, i) => salesDemoMemberId(i + 1));
    await db
      .delete(kilocode_users)
      .where(inArray(kilocode_users.id, [admin.id, target.id, ...demoIds]));
  });

  it('logs, captures the exception, counts the failure, and still returns 200', async () => {
    mockedRestoreSalesDemoOrganization.mockRejectedValueOnce(new Error('boom'));

    await db.insert(organizations).values({
      name: 'Sales Demo Cron Failure',
      created_by_kilo_user_id: target.id,
      settings: { is_sales_demo: true },
    });

    const response = await GET(
      new NextRequest('http://localhost:3000/api/cron/sales-demo-reset', {
        method: 'GET',
        headers: { authorization: 'Bearer cron-secret' },
      })
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ reset: 0, failed: 1 });
    expect(mockedCaptureException).toHaveBeenCalledTimes(1);
    expect(mockedRestoreSalesDemoOrganization).toHaveBeenCalledTimes(1);
  });
});
