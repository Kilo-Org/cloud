import { NextRequest } from 'next/server';

const mockAuthorize = jest.fn();
const mockFindFirst = jest.fn();

jest.mock('@/lib/internal-api-auth', () => ({
  authorizeInternalStsOnlyRequest: (...args: unknown[]) => mockAuthorize(...args),
}));

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    query: {
      kilocode_users: {
        findFirst: (...args: unknown[]) => mockFindFirst(...args),
      },
    },
  },
}));

import { POST } from './route';

function req(body: unknown): NextRequest {
  return new NextRequest('https://app.kilo.ai/api/internal/read-access/eligibility', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('POST /api/internal/read-access/eligibility', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockAuthorize.mockResolvedValue({
      credential: 'sts',
      scope: 'web:internal-read-proxy.eligibility.read',
    });
  });

  it('returns eligible with live permissionGeneration for active permitted admin', async () => {
    mockFindFirst.mockResolvedValue({
      id: 'user-1',
      is_admin: true,
      can_use_internal_read_proxy: true,
      blocked_at: null,
      blocked_reason: null,
      internal_read_proxy_generation: 3,
    });
    const res = await POST(req({ subject: 'user-1' }));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ status: 'eligible', permissionGeneration: 3 });
  });

  it('returns denied when permission missing, non-admin, blocked (reason or timestamp-only), or missing', async () => {
    mockFindFirst.mockResolvedValueOnce({
      id: 'user-1',
      is_admin: true,
      can_use_internal_read_proxy: false,
      blocked_at: null,
      blocked_reason: null,
      internal_read_proxy_generation: 2,
    });
    expect(await (await POST(req({ subject: 'user-1' }))).json()).toEqual({
      status: 'denied',
      reason: 'permission_missing',
    });

    mockFindFirst.mockResolvedValueOnce({
      id: 'user-2',
      is_admin: false,
      can_use_internal_read_proxy: true,
      blocked_at: null,
      blocked_reason: null,
      internal_read_proxy_generation: 1,
    });
    expect(await (await POST(req({ subject: 'user-2' }))).json()).toEqual({
      status: 'denied',
      reason: 'not_admin',
    });

    mockFindFirst.mockResolvedValueOnce({
      id: 'user-3',
      is_admin: true,
      can_use_internal_read_proxy: true,
      blocked_at: null,
      blocked_reason: 'abuse',
      internal_read_proxy_generation: 1,
    });
    expect(await (await POST(req({ subject: 'user-3' }))).json()).toEqual({
      status: 'denied',
      reason: 'blocked',
    });

    // Timestamp-only block (blocked_at set, blocked_reason null) must also be denied.
    mockFindFirst.mockResolvedValueOnce({
      id: 'user-4',
      is_admin: true,
      can_use_internal_read_proxy: true,
      blocked_at: '2026-12-10T00:00:00.000Z',
      blocked_reason: null,
      internal_read_proxy_generation: 1,
    });
    expect(await (await POST(req({ subject: 'user-4' }))).json()).toEqual({
      status: 'denied',
      reason: 'blocked',
    });

    mockFindFirst.mockResolvedValueOnce(null);
    expect(await (await POST(req({ subject: 'missing' }))).json()).toEqual({
      status: 'denied',
      reason: 'not_found',
    });
  });

  it('returns 400 on an oversized request body without querying the database', async () => {
    const padded = new NextRequest('https://app.kilo.ai/api/internal/read-access/eligibility', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: `${' '.repeat(5000)}${JSON.stringify({ subject: 'user-1' })}`,
    });
    const res = await POST(padded);
    expect(res.status).toBe(400);
    expect(mockFindFirst).not.toHaveBeenCalled();
  });

  it('returns 400 when a declared Content-Length exceeds the body bound', async () => {
    const declared = new NextRequest('https://app.kilo.ai/api/internal/read-access/eligibility', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': '5000' },
      body: JSON.stringify({ subject: 'user-1' }),
    });
    const res = await POST(declared);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid body' });
    expect(mockFindFirst).not.toHaveBeenCalled();
  });

  it('returns 400 on malformed request body', async () => {
    const res = await POST(req({ subject: '' }));
    expect(res.status).toBe(400);
  });
});
