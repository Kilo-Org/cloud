// @jest-needs-db
import { NextRequest } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { bulkBlockUsers } from '@/lib/abuse/bulkBlock';
import { POST } from './route';

jest.mock('@kilocode/web-shared/lib/user/server', () => ({ getUserFromAuth: jest.fn() }));
jest.mock('@/lib/abuse/bulkBlock', () => ({ bulkBlockUsers: jest.fn() }));

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedBulkBlockUsers = jest.mocked(bulkBlockUsers);

describe('POST /admin/api/abuse/bulk-block request body', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockedGetUserFromAuth.mockResolvedValue({ user: { id: 'admin-1' } } as never);
  });

  it('returns 400 for malformed JSON body', async () => {
    const request = new NextRequest('http://localhost:3000/admin/api/abuse/bulk-block', {
      method: 'POST',
      body: 'not-json{',
      headers: { 'Content-Type': 'application/json' },
    });
    const response = await POST(request);

    expect(response.status).toBe(400);
    expect(mockedBulkBlockUsers).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toEqual({
      success: false,
      error: expect.stringContaining('Validation error'),
      foundIds: [],
    });
  });

  it('returns 403 when the bulk block targets a superadmin', async () => {
    mockedBulkBlockUsers.mockResolvedValue({
      success: false,
      error: 'Cannot bulk-block superadmin accounts',
      foundIds: ['regular-id'],
      forbiddenSuperadmin: true,
    });
    const request = new NextRequest('https://example.test/admin/api/abuse/bulk-block', {
      method: 'POST',
      body: JSON.stringify({
        kilo_user_emails_or_ids: ['superadmin-id', 'regular-id'],
        block_reason: 'test reason',
      }),
      headers: { 'Content-Type': 'application/json' },
    });
    const response = await POST(request);

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      success: false,
      error: 'Cannot bulk-block superadmin accounts',
      foundIds: ['regular-id'],
      forbiddenSuperadmin: true,
    });
  });

  it('returns 400 for an oversized list without running the bulk block', async () => {
    mockedBulkBlockUsers.mockResolvedValue({
      success: true,
      updatedCount: 0,
      alreadyBlockedCount: 0,
      skippedCount: 0,
      unconfirmedClosures: { 'session-ingest': 0, 'event-service': 0 },
    });
    const request = new NextRequest('http://localhost:3000/admin/api/abuse/bulk-block', {
      method: 'POST',
      body: JSON.stringify({
        kilo_user_emails_or_ids: Array.from({ length: 2001 }, (_, index) => `user-${index}`),
        block_reason: 'test reason',
      }),
      headers: { 'Content-Type': 'application/json' },
    });
    const response = await POST(request);

    expect(response.status).toBe(400);
    expect(mockedBulkBlockUsers).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toEqual({
      success: false,
      error: 'Validation error: Submit at most 2000 IDs or emails',
      foundIds: [],
    });
  });
});
