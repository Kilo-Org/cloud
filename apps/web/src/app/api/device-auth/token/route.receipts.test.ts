import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuditEventSchema } from '@kilocode/sts-contracts';

jest.mock('@/lib/device-auth/device-auth', () => ({
  consumeDeviceAuthByDeviceCode: jest.fn(),
}));
jest.mock('@vercel/firewall', () => ({
  checkRateLimit: jest.fn(async () => ({ rateLimited: false })),
}));
jest.mock('@/lib/auth/auth-audit', () => ({
  auditAuthRoute: async (_request: unknown, _attempt: unknown, run: () => Promise<Response>) =>
    run(),
  authAuditRequestFromHeaders: () => ({}),
}));

import { POST } from './route';
import { consumeDeviceAuthByDeviceCode } from '@/lib/device-auth/device-auth';

const mockConsume = jest.mocked(consumeDeviceAuthByDeviceCode);
const VERSION = 'dpl_0123456789abcdefGHIJKLMNOP';

function request(headers: Record<string, string> = {}) {
  return new Request('http://localhost:3000/api/device-auth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ deviceCode: 'device-code', supportsRefresh: true }),
  });
}

describe('POST /api/device-auth/token issuance receipts', () => {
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
    directory = await mkdtemp(join(tmpdir(), 'device-receipts-'));
    outbox = join(directory, 'outbox.jsonl');
  });

  beforeEach(() => {
    jest.clearAllMocks();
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

  async function receipts() {
    const text = await readFile(outbox, 'utf8').catch(() => '');
    return text
      .split('\n')
      .filter(line => line.length > 0)
      .map(line => AuditEventSchema.parse(JSON.parse(line)));
  }

  it('records the redeemed access and refresh pair once', async () => {
    mockConsume.mockResolvedValue({
      status: 'approved',
      token: 'access',
      refreshToken: 'refresh',
      expiresIn: 3600,
      userId: 'user-1',
      userEmail: 'user@example.com',
      requestId: 'request-1',
    });

    const response = await POST(request());
    expect(response.status).toBe(200);

    const events = await receipts();
    expect(events.map(event => event.data.attributes)).toMatchObject([
      { route: 'device_auth_token', kind: 'access', flow: 'device_code', change: 'created' },
      { route: 'device_auth_token', kind: 'refresh', flow: 'device_code', change: 'created' },
    ]);
    expect(events.every(event => event.data.actor.id === 'web')).toBe(true);
  });

  it('records an access-only redemption and ignores a client-supplied header', async () => {
    mockConsume.mockResolvedValue({
      status: 'approved',
      token: 'access',
      userId: 'user-1',
      userEmail: 'user@example.com',
      requestId: 'request-1',
    });

    const response = await POST(request({ 'x-kilo-client': 'released-cli/9.9.9' }));
    expect(response.status).toBe(200);

    const events = await receipts();
    expect(events).toHaveLength(1);
    expect(events[0].data.attributes).toMatchObject({
      route: 'device_auth_token',
      kind: 'access',
      family: 'legacy',
    });
    expect(JSON.stringify(events)).not.toContain('released-cli');
  });

  it('records nothing for a pending, denied, expired or non-redeeming poll', async () => {
    for (const result of [
      { status: 'pending' as const },
      { status: 'denied' as const, requestId: 'request-1', userId: 'user-1' },
      { status: 'expired' as const, requestId: 'request-1' },
      { status: 'consumed' as const, requestId: 'request-1' },
    ]) {
      mockConsume.mockResolvedValue(result);
      const response = await POST(request());
      expect(response.status).toBeGreaterThanOrEqual(202);
    }
    expect(await receipts()).toEqual([]);
  });
});
