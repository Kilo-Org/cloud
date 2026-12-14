import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NextRequest } from 'next/server';
import { AuditEventSchema } from '@kilocode/sts-contracts';

process.env.NEXTAUTH_SECRET ||= 'test-nextauth-secret';

jest.mock('@/lib/device-auth/device-auth', () => ({
  ...jest.requireActual('@/lib/device-auth/device-auth'),
  pollDeviceAuthRequest: jest.fn(),
}));
jest.mock('@/lib/auth/auth-audit', () => ({
  auditAuthRoute: async (_request: unknown, _attempt: unknown, run: () => Promise<Response>) =>
    run(),
  authAuditRequestFromHeaders: () => ({}),
}));
jest.mock('@/lib/device-auth/device-auth-viewer-token');
jest.mock('@vercel/firewall');
jest.mock('@sentry/nextjs');

import { GET } from './route';
import { pollDeviceAuthRequest } from '@/lib/device-auth/device-auth';
import { checkRateLimit } from '@vercel/firewall';

const mockPoll = jest.mocked(pollDeviceAuthRequest);
const mockCheckRateLimit = jest.mocked(checkRateLimit);
const VERSION = 'dpl_0123456789abcdefGHIJKLMNOP';

describe('GET /api/device-auth/codes/[code] issuance receipts', () => {
  let directory: string;
  let outbox: string;
  const touched = [
    'CREDENTIAL_ISSUANCE_RECEIPTS',
    'CREDENTIAL_ISSUANCE_RECEIPTS_OUTBOX',
    'VERCEL_DEPLOYMENT_ID',
    'IS_IN_AUTOMATED_TEST',
    'VERCEL',
    'VERCEL_ENV',
    'VERCEL_TARGET_ENV',
  ] as const;
  const saved = Object.fromEntries(touched.map(key => [key, process.env[key]]));

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'legacy-poll-receipts-'));
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockCheckRateLimit.mockResolvedValue({ rateLimited: false } as never);
    outbox = join(directory, `${crypto.randomUUID()}.jsonl`);
    process.env.CREDENTIAL_ISSUANCE_RECEIPTS = 'true';
    process.env.CREDENTIAL_ISSUANCE_RECEIPTS_OUTBOX = outbox;
    process.env.VERCEL_DEPLOYMENT_ID = VERSION;
    process.env.IS_IN_AUTOMATED_TEST = '1';
    delete process.env.VERCEL;
    delete process.env.VERCEL_ENV;
    delete process.env.VERCEL_TARGET_ENV;
  });

  afterAll(async () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(directory, { recursive: true, force: true });
  });

  const poll = (headers: Record<string, string> = {}) =>
    GET(new NextRequest('http://localhost:3000', { headers }), {
      params: Promise.resolve({ code: 'poll-secret' }),
    });

  async function receipts() {
    const text = await readFile(outbox, 'utf8').catch(() => '');
    return text
      .split('\n')
      .filter(line => line.length > 0)
      .map(line => AuditEventSchema.parse(JSON.parse(line)));
  }

  it('records the redeemed 30-day access credential once at the approved response', async () => {
    mockPoll.mockResolvedValue({
      status: 'approved',
      token: 'access',
      userId: 'user-1',
      userEmail: 'user@example.com',
      requestId: 'request-1',
      requestingClient: null,
      clientConfirmed: false,
    });

    const response = await poll({ 'x-kilo-client': 'released-cli/9.9.9' });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: 'approved', token: 'access' });

    const events = await receipts();
    expect(events).toHaveLength(1);
    expect(events[0].data.attributes).toEqual({
      producer: 'web',
      route: 'device_auth_codes',
      version: VERSION,
      family: 'legacy',
      kind: 'access',
      flow: 'device_code',
      change: 'created',
    });
    expect(events[0].data.actor).toEqual({ kind: 'system', id: 'web' });
    expect(JSON.stringify(events)).not.toContain('released-cli');
    expect(JSON.stringify(events)).not.toContain('user@example.com');
  });

  it('records nothing for a pending, denied or expired poll', async () => {
    for (const result of [
      { status: 'pending' as const },
      { status: 'denied' as const, requestId: 'request-1', userId: 'user-1' },
      { status: 'expired' as const, requestId: 'request-1' },
    ]) {
      mockPoll.mockResolvedValue(result);
      const response = await poll();
      expect(response.status).toBeGreaterThanOrEqual(202);
    }
    expect(await receipts()).toEqual([]);
  });
});
