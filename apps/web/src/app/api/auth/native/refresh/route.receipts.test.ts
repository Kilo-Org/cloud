import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NextRequest } from 'next/server';
import { AuditEventSchema } from '@kilocode/sts-contracts';

jest.mock('@/lib/auth/device-sessions');
jest.mock('@/lib/auth/native-token-rate-limit', () => ({
  isNativeTokenAddressRateLimited: jest.fn(async () => false),
}));

import { POST } from './route';
import { rotateRefreshToken } from '@/lib/auth/device-sessions';

const mockRotate = jest.mocked(rotateRefreshToken);
const VERSION = 'dpl_0123456789abcdefGHIJKLMNOP';

describe('POST /api/auth/native/refresh issuance receipts', () => {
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
    directory = await mkdtemp(join(tmpdir(), 'refresh-receipts-'));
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

  const request = () =>
    new NextRequest('http://localhost:3000/api/auth/native/refresh', {
      method: 'POST',
      body: JSON.stringify({ refreshToken: 'refresh' }),
      headers: { 'Content-Type': 'application/json' },
    });

  async function receipts() {
    const text = await readFile(outbox, 'utf8').catch(() => '');
    return text
      .split('\n')
      .filter(line => line.length > 0)
      .map(line => AuditEventSchema.parse(JSON.parse(line)));
  }

  it('records a rotating refresh as an extended access and a new refresh credential', async () => {
    mockRotate.mockResolvedValue({
      ok: true,
      token: 'new-access',
      refreshToken: 'new-refresh',
      expiresIn: 3600,
    });

    expect((await POST(request())).status).toBe(200);

    const events = await receipts();
    expect(events.map(event => event.data.attributes)).toMatchObject([
      {
        route: 'native_refresh',
        kind: 'access',
        flow: 'refresh_token',
        change: 'validity_extended',
      },
      { route: 'native_refresh', kind: 'refresh', flow: 'refresh_token', change: 'created' },
    ]);
    expect(events.map(event => event.data.activityId)).toEqual([3, 1]);
  });

  it('records nothing for a refused rotation', async () => {
    mockRotate.mockResolvedValue({ ok: false, error: 'SESSION_REVOKED' });

    expect((await POST(request())).status).toBe(401);
    expect(await receipts()).toEqual([]);
  });
});
