/* eslint-disable @typescript-eslint/no-require-imports -- @swc/jest does not hoist jest.mock above imports, so the mocked module and route handler are required after registration. */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { NextRequest } from 'next/server';

const mockLimit =
  jest.fn<(limit: number) => Promise<Array<{ content_type: string; data_base64: string }>>>();
const mockWhere = jest.fn(() => ({ limit: mockLimit }));
const mockInnerJoin = jest.fn(() => ({ where: mockWhere }));
const mockFrom = jest.fn(() => ({ innerJoin: mockInnerJoin }));
const mockSelect = jest.fn(() => ({ from: mockFrom }));

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  readDb: {
    select: mockSelect,
  },
}));

const { GET } = require('./route') as {
  GET: (request: NextRequest, context: { params: Promise<{ id: string }> }) => Promise<Response>;
};

const VALID_ID = '12345678-1234-4234-8234-123456789abc';

describe('GET /api/avatars/[id]', () => {
  beforeEach(() => {
    mockSelect.mockClear();
    mockFrom.mockClear();
    mockInnerJoin.mockClear();
    mockWhere.mockClear();
    mockLimit.mockReset();
  });

  it('returns 404 without querying the database for non-UUID ids', async () => {
    const request = new NextRequest('https://app.kilo.ai/api/avatars/not-a-uuid');
    const response = await GET(request, { params: Promise.resolve({ id: 'not-a-uuid' }) });

    expect(response.status).toBe(404);
    expect(mockSelect).not.toHaveBeenCalled();
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
  });

  it('returns 404 when the avatar row does not exist or its owner is blocked', async () => {
    mockLimit.mockResolvedValue([]);
    const request = new NextRequest(`https://app.kilo.ai/api/avatars/${VALID_ID}`);
    const response = await GET(request, { params: Promise.resolve({ id: VALID_ID }) });

    expect(response.status).toBe(404);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(mockSelect).toHaveBeenCalledTimes(1);
    expect(mockInnerJoin).toHaveBeenCalledTimes(1);
    expect(mockWhere).toHaveBeenCalledTimes(1);
    expect(mockLimit).toHaveBeenCalledWith(1);
  });

  it('returns 404 when the stored content_type is not in the allowlist', async () => {
    mockLimit.mockResolvedValue([
      {
        content_type: 'image/svg+xml',
        data_base64: Buffer.from('<svg></svg>').toString('base64'),
      },
    ]);
    const request = new NextRequest(`https://app.kilo.ai/api/avatars/${VALID_ID}`);
    const response = await GET(request, { params: Promise.resolve({ id: VALID_ID }) });

    expect(response.status).toBe(404);
  });

  it('serves raw image bytes from readDb with bounded CDN caching and strict security headers', async () => {
    const rawBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    mockLimit.mockResolvedValue([
      {
        content_type: 'image/png',
        data_base64: rawBytes.toString('base64'),
      },
    ]);
    const request = new NextRequest(`https://app.kilo.ai/api/avatars/${VALID_ID}`);
    const response = await GET(request, { params: Promise.resolve({ id: VALID_ID }) });

    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('image/png');
    expect(response.headers.get('Content-Length')).toBe(String(rawBytes.byteLength));
    expect(response.headers.get('Cache-Control')).toBe('public, max-age=3600, s-maxage=86400');
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(response.headers.get('Content-Security-Policy')).toBe("default-src 'none'; sandbox");
    expect(response.headers.get('Cross-Origin-Resource-Policy')).toBe('cross-origin');

    const body = Buffer.from(await response.arrayBuffer());
    expect(body.equals(rawBytes)).toBe(true);
  });
});
