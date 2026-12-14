import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NextRequest } from 'next/server';
import { AuditEventSchema } from '@kilocode/sts-contracts';

jest.mock('@/lib/auth/passkey', () => ({
  readSignInTicket: jest.fn(),
  consumeSignInTicket: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/user/find-user-by-id', () => ({ findUserById: jest.fn() }));
jest.mock('@/lib/user', () => ({
  createOrUpdateUser: jest.fn(),
  findUserBySignInCodeEmail: jest.fn(),
  findUserIdByAuthProvider: jest.fn(),
  SsoRequiredDomainError: class SsoRequiredDomainError extends Error {},
}));
jest.mock('@kilocode/web-shared/lib/user/account-status', () => ({ isBlockedAccount: jest.fn() }));
jest.mock('@/lib/auth/email-signin-eligibility', () => ({
  checkDomainSignInEligibility: jest.fn(),
}));
jest.mock('@/lib/auth/native-token-rate-limit', () => ({
  isNativeTokenAddressRateLimited: jest.fn(),
  checkNativeTokenUserRateLimit: jest.fn(),
}));
jest.mock('@/lib/auth/native-admission', () => ({
  ...jest.requireActual('@/lib/auth/native-admission'),
  requireAdmissionPayload: jest.fn(),
  verifyAdmissionAsync: jest.fn(),
}));
jest.mock('@/lib/auth/native-admission-telemetry', () => ({
  startNativeTokenTelemetry: () => new Proxy({}, { get: () => jest.fn() }),
}));
jest.mock('@/lib/auth/device-sessions', () => ({
  createDeviceSession: jest.fn(),
  createDeviceSessionWithAttestedKey: jest.fn(),
  createDeviceSessionWithCredentials: jest.fn(),
  revokeDeviceSession: jest.fn(),
}));
jest.mock('@/lib/auth/pending-link', () => ({
  createPendingLinkForDifferentOAuth: jest.fn(),
  getPendingLinkMethods: jest.fn(),
  resolvePendingLinkForUser: jest.fn(),
}));
jest.mock('@/lib/auth/new-sign-in-check', () => ({ scheduleNewSignInCheck: jest.fn() }));
jest.mock('@/lib/auth/sign-in-context', () => ({ nativeSignInDevice: jest.fn(() => 'device') }));
jest.mock('@/lib/auth/auth-audit', () => ({
  auditAuthRoute: async (_request: unknown, _attempt: unknown, run: () => Promise<Response>) =>
    run(),
  authAuditRequestFromHeaders: () => ({}),
}));
jest.mock('@kilocode/web-shared/lib/posthog', () => ({
  __esModule: true,
  default: () => ({ capture: jest.fn() }),
}));
jest.mock('@sentry/nextjs', () => ({ captureMessage: jest.fn() }));

import { POST } from './route';
import { readSignInTicket } from '@/lib/auth/passkey';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { checkDomainSignInEligibility } from '@/lib/auth/email-signin-eligibility';
import {
  isNativeTokenAddressRateLimited,
  checkNativeTokenUserRateLimit,
} from '@/lib/auth/native-token-rate-limit';
import { requireAdmissionPayload, verifyAdmissionAsync } from '@/lib/auth/native-admission';
import { createDeviceSessionWithCredentials } from '@/lib/auth/device-sessions';
import { resolvePendingLinkForUser } from '@/lib/auth/pending-link';

const mockReadTicket = jest.mocked(readSignInTicket);
const mockFindUser = jest.mocked(findUserById);
const mockBlocked = jest.mocked(isBlockedAccount);
const mockEligibility = jest.mocked(checkDomainSignInEligibility);
const mockAddressLimit = jest.mocked(isNativeTokenAddressRateLimited);
const mockUserLimit = jest.mocked(checkNativeTokenUserRateLimit);
const mockAdmission = jest.mocked(requireAdmissionPayload);
const mockVerifyAdmission = jest.mocked(verifyAdmissionAsync);
const mockPair = jest.mocked(createDeviceSessionWithCredentials);
const mockPendingLink = jest.mocked(resolvePendingLinkForUser);

const VERSION = 'dpl_0123456789abcdefGHIJKLMNOP';

describe('POST /api/auth/native/token passkey branch issuance receipts', () => {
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
    directory = await mkdtemp(join(tmpdir(), 'passkey-receipts-'));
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

    mockAddressLimit.mockResolvedValue(false);
    mockUserLimit.mockResolvedValue('allowed');
    mockAdmission.mockReturnValue({
      platform: 'ios',
      kind: 'assertion',
      challenge: 'challenge',
      payload: 'integrity',
    });
    mockVerifyAdmission.mockResolvedValue({ ok: true, platform: 'ios' });
    mockReadTicket.mockResolvedValue({ kilo_user_id: 'user-1' } as never);
    mockFindUser.mockResolvedValue({
      id: 'user-1',
      google_user_email: 'user@example.com',
    } as never);
    mockBlocked.mockReturnValue(false);
    mockEligibility.mockResolvedValue({ ok: true, existingUser: true });
    mockPendingLink.mockResolvedValue(undefined);
    mockPair.mockResolvedValue({
      sessionId: 'session-1',
      token: 'access',
      refreshToken: 'refresh',
      expiresIn: 3600,
    });
  });

  afterAll(async () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(directory, { recursive: true, force: true });
  });

  const request = () =>
    new NextRequest('http://localhost:3000/api/auth/native/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'passkey',
        ticket: 'ticket',
        supportsRefresh: true,
        admission: { platform: 'ios' },
      }),
    });

  async function receipts() {
    const text = await readFile(outbox, 'utf8').catch(() => '');
    return text
      .split('\n')
      .filter(line => line.length > 0)
      .map(line => AuditEventSchema.parse(JSON.parse(line)));
  }

  it('records the refreshed passkey pair as exactly one access and one refresh receipt', async () => {
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      token: 'access',
      refreshToken: 'refresh',
      created: false,
    });

    const events = await receipts();
    expect(events).toHaveLength(2);
    expect(events.map(event => event.data.attributes)).toMatchObject([
      { route: 'native_token', family: 'legacy', kind: 'access', change: 'created' },
      { route: 'native_token', family: 'legacy', kind: 'refresh', change: 'created' },
    ]);
  });

  it('records nothing when the redeemed ticket is rejected', async () => {
    mockPair.mockResolvedValue(null as never);
    expect((await POST(request())).status).toBe(401);
    expect(await receipts()).toEqual([]);
  });
});
