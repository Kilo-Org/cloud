import { UTS_SSO_RESOLVE_SCOPE, UtsSsoDomainsResponseSchema } from '@kilocode/uts-contracts';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { verifyInternalServiceCall } from '@/lib/internal-api-auth';
import { POST } from './route';

jest.mock('@/lib/internal-api-auth', () => ({
  verifyInternalServiceCall: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    select: jest.fn(),
  },
}));

const mockVerify = verifyInternalServiceCall as jest.MockedFunction<
  typeof verifyInternalServiceCall
>;

function mockDbRows(rows: Array<{ domain: string }>) {
  const where = jest.fn().mockResolvedValue(rows);
  const innerJoin = jest.fn().mockReturnValue({ where });
  const from = jest.fn().mockReturnValue({ innerJoin });
  (db.select as jest.Mock).mockReturnValue({ from });
}

describe('POST /api/internal/uts/sso/domains', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockVerify.mockResolvedValue({ ok: true } as never);
  });

  it('rejects unauthorized callers using UTS_SSO_RESOLVE_SCOPE', async () => {
    mockVerify.mockResolvedValue({
      ok: false,
      response: Response.json({ error: 'unauthorized' }, { status: 401 }),
    });

    const response = await POST(
      new Request('http://localhost:3000/api/internal/uts/sso/domains', { method: 'POST' })
    );
    expect(response.status).toBe(401);
    expect(mockVerify).toHaveBeenCalledWith(
      expect.any(Request),
      [{ scope: UTS_SSO_RESOLVE_SCOPE, workload: 'uts', caller: 'uts' }],
      { outcome: 'retry' }
    );
  });

  it('returns sorted, deduplicated, normalized (including IDN punycode) SSO domains with Cache-Control: no-store', async () => {
    mockDbRows([
      { domain: 'Zebra.Example' },
      { domain: 'acme.example' },
      { domain: ' ACME.EXAMPLE ' },
      { domain: 'bücher.example' },
    ]);

    const response = await POST(
      new Request('http://localhost:3000/api/internal/uts/sso/domains', { method: 'POST' })
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body = UtsSsoDomainsResponseSchema.parse(await response.json());
    expect(body).toEqual({
      outcome: 'ok',
      domains: ['acme.example', 'xn--bcher-kva.example', 'zebra.example'],
    });
  });

  it('fails closed with 503 retry if any stored domain row is invalid', async () => {
    mockDbRows([{ domain: 'acme.example' }, { domain: 'invalid domain with spaces' }]);
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const response = await POST(
        new Request('http://localhost:3000/api/internal/uts/sso/domains', { method: 'POST' })
      );
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ outcome: 'retry' });
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('returns 503 retry when the database query fails', async () => {
    const where = jest.fn().mockRejectedValue(new Error('db_down'));
    const innerJoin = jest.fn().mockReturnValue({ where });
    const from = jest.fn().mockReturnValue({ innerJoin });
    (db.select as jest.Mock).mockReturnValue({ from });

    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const response = await POST(
        new Request('http://localhost:3000/api/internal/uts/sso/domains', { method: 'POST' })
      );
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ outcome: 'retry' });
    } finally {
      errorSpy.mockRestore();
    }
  });
});
