import { NextRequest, NextResponse } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { PUT } from './route';

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/web-shared/lib/user/server'),
  getUserFromAuth: jest.fn(),
}));

jest.mock('next/headers', () => ({ headers: async () => new Headers(), cookies: jest.fn() }));

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);

function upsertRequest(body: string) {
  return new NextRequest('http://localhost:3000/admin/api/enrichment-data/upsert', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body,
  });
}

describe('PUT /admin/api/enrichment-data/upsert', () => {
  it('refuses an unauthenticated caller without reading the body', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: null,
      authFailedResponse: NextResponse.json(
        { success: false, error: 'Unauthorized' },
        { status: 401 }
      ),
    } as never);
    const request = upsertRequest('not-json{');

    const response = await PUT(request);

    expect(response.status).toBe(401);
    expect(request.bodyUsed).toBe(false);
  });

  it.each([
    ['a body over the byte bound', JSON.stringify({ pad: 'x'.repeat(1024 * 1024) }), 413],
    ['a body that is not JSON', 'not-json{', 400],
  ])('refuses %s', async (_label, body, status) => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: 'admin-1', is_admin: true },
      authFailedResponse: null,
      credential: 'session',
    } as never);

    expect((await PUT(upsertRequest(body))).status).toBe(status);
  });
});
