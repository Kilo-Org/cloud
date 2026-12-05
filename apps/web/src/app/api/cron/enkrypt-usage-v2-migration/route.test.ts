import { NextRequest } from 'next/server';

beforeEach(() => {
  process.env.CRON_SECRET = 'cron-secret';
});
jest.mock('@/lib/cron-run-lock', () => ({
  withCronRunLock: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  sentryLogger: jest.fn(() => jest.fn()),
  logExceptInTest: jest.fn(),
  warnExceptInTest: jest.fn(),
}));

import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import {
  api_kind,
  enkrypt_usage,
  enkrypt_usage_decision,
  enkrypt_usage_v2,
} from '@kilocode/db/schema';
import { withCronRunLock, type CronRunLockResult } from '@/lib/cron-run-lock';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { GET, maxDuration } from './route';

const mockLock = jest.mocked(withCronRunLock);

function request(authorization?: string): NextRequest {
  return new NextRequest('http://localhost:3000/api/cron/enkrypt-usage-v2-migration', {
    headers: authorization ? { authorization } : {},
  });
}

async function insertLegacyRow() {
  const user = await insertTestUser();
  const organization = await createTestOrganization(`enkrypt-cron-${randomUUID()}`, user.id, 0);
  await db.insert(api_kind).values({ api_kind: 'messages' }).onConflictDoNothing();
  await db.insert(enkrypt_usage_decision).values({ decision: 'blocked' }).onConflictDoNothing();
  const [kind] = await db.select().from(api_kind).where(eq(api_kind.api_kind, 'messages'));
  const [decision] = await db
    .select()
    .from(enkrypt_usage_decision)
    .where(eq(enkrypt_usage_decision.decision, 'blocked'));
  const [row] = await db
    .insert(enkrypt_usage)
    .values({
      organization_id: organization.id,
      kilo_user_id: user.id,
      api_kind_id: kind.api_kind_id,
      decision_id: decision.decision_id,
      charged_microdollars: 5,
    })
    .returning({ id: enkrypt_usage.id });
  return row.id;
}

describe('GET /api/cron/enkrypt-usage-v2-migration', () => {
  beforeEach(async () => {
    jest.clearAllMocks();
    await cleanupDbForTest();
    mockLock.mockImplementation((async (
      _name: string,
      _ttlMs: number,
      run: () => Promise<unknown>
    ) => ({
      locked: false,
      value: await run(),
    })) as unknown as typeof withCronRunLock);
  });

  afterAll(cleanupDbForTest);

  test.each([undefined, 'Bearer wrong-secret'])('rejects unauthorized requests: %s', async auth => {
    const id = await insertLegacyRow();

    const response = await GET(request(auth));

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: 'Unauthorized' });
    expect(mockLock).not.toHaveBeenCalled();
    const legacy = await db.select().from(enkrypt_usage).where(eq(enkrypt_usage.id, id));
    expect(legacy).toHaveLength(1);
  });

  test('holds the run lock for longer than the function can run', async () => {
    await GET(request('Bearer cron-secret'));

    expect(mockLock).toHaveBeenCalledTimes(1);
    const [name, ttlMs] = mockLock.mock.calls[0];
    expect(name).toBe('enkrypt-usage-v2-migration');
    expect(ttlMs).toBeGreaterThan(maxDuration * 1000);
  });

  test('skips the run with a 200 while a previous run holds the lock', async () => {
    const id = await insertLegacyRow();
    mockLock.mockResolvedValue({ locked: true } satisfies CronRunLockResult<never>);

    const response = await GET(request('Bearer cron-secret'));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      success: true,
      summary: { skipped: 'locked' },
    });
    const legacy = await db.select().from(enkrypt_usage).where(eq(enkrypt_usage.id, id));
    expect(legacy).toHaveLength(1);
  });

  test('moves legacy rows and reports the summary', async () => {
    const id = await insertLegacyRow();

    const response = await GET(request('Bearer cron-secret'));

    expect(response.status).toBe(200);
    const body = (await response.json()) as { success: boolean; summary: Record<string, unknown> };
    expect(body.success).toBe(true);
    expect(body.summary).toMatchObject({ moved: 1, skipped: 0, batches: 1, remaining: false });
    expect(typeof body.summary.durationMs).toBe('number');
    expect(await db.select().from(enkrypt_usage)).toEqual([]);
    const moved = await db.select().from(enkrypt_usage_v2);
    expect(moved.map(row => row.id)).toEqual([id]);
    const [line] = jest.mocked(logExceptInTest).mock.calls[0] as [string];
    expect(JSON.parse(line)).toMatchObject({ type: 'enkrypt_usage_v2_migration', moved: 1 });
  });
});
