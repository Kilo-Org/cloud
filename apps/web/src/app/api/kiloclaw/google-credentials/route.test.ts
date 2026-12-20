import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { device_sessions, kiloclaw_instances, organization_memberships } from '@kilocode/db/schema';
import { classifyEnvelope, type GcpKmsEnvelope } from '@kilocode/encryption';
import { buildKiloClawGoogleTarballAad } from '@kilocode/kiloclaw-secret-catalog';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { generateApiToken, TOKEN_EXPIRY } from '@/lib/auth/kilo-token-signing';
import { createWebKmsEnvelopeSealer, type WebKmsEnvelopeSealer } from '@/lib/gcp/kms-envelope';
import type { KiloClawStatusReader } from '@/lib/kiloclaw/encryption';
import type { KiloClawInternalClient } from '@/lib/kiloclaw/kiloclaw-internal-client';
import * as handlers from './route';

jest.mock('@/lib/gcp/kms-envelope', () => ({ createWebKmsEnvelopeSealer: jest.fn() }));

const mockGetStatus = jest.fn<KiloClawStatusReader['getStatus']>();
const mockUpdate = jest.fn<KiloClawInternalClient['updateGoogleCredentials']>();
const mockSeal = jest.fn<WebKmsEnvelopeSealer['seal']>();

jest.mock('@/lib/kiloclaw/kiloclaw-internal-client', () => ({
  KiloClawInternalClient: class {
    getStatus(...args: Parameters<typeof mockGetStatus>) {
      return mockGetStatus(...args);
    }

    updateGoogleCredentials(...args: Parameters<typeof mockUpdate>) {
      return mockUpdate(...args);
    }
  },
}));

const endpoint = 'https://app.example.test/api/kiloclaw/google-credentials';
const payload = {
  gogConfigTarballBase64: 'Z29n',
  email: 'google@example.test',
  gmailPushOidcEmail: 'gmail-push@example.test',
};
const envelope: GcpKmsEnvelope = {
  scheme: 'gcp-kms-aes-256-gcm',
  version: 1,
  kmsKeyVersionName:
    'projects/test/locations/test/keyRings/test/cryptoKeys/kiloclaw-env/cryptoKeyVersions/1',
  wrappedDek: 'AAAA',
  iv: 'AAAAAAAAAAAAAAAA',
  tag: 'AAAAAAAAAAAAAAAAAAAAAA==',
  ciphertext: 'ZmFrZQ==',
};
const personalId = crypto.randomUUID();
const personalSandbox = `ki_${personalId.replaceAll('-', '')}`;
const orgInstanceId = crypto.randomUUID();
const orgSandbox = `ki_${orgInstanceId.replaceAll('-', '')}`;
const otherOrgInstanceId = crypto.randomUUID();
const legacyPersonalId = crypto.randomUUID();
const legacySandbox = 'live-do-legacy-sandbox';
let ownerId: string;
let memberId: string;
let ownerToken: string;
let memberToken: string;
let scopedToken: string;
let revokedToken: string;

beforeAll(async () => {
  const owner = await insertTestUser({ api_token_pepper: 'google-setup-owner-pepper' });
  const member = await insertTestUser({ api_token_pepper: 'google-setup-member-pepper' });
  ownerId = owner.id;
  memberId = member.id;
  const organization = await createTestOrganization('Google setup route test', owner.id, 0);
  await db.insert(organization_memberships).values({
    organization_id: organization.id,
    kilo_user_id: member.id,
    role: 'member',
  });
  await db.insert(kiloclaw_instances).values([
    { id: personalId, user_id: ownerId, sandbox_id: personalSandbox },
    { id: legacyPersonalId, user_id: memberId, sandbox_id: 'stored-legacy-sandbox' },
    {
      id: orgInstanceId,
      user_id: memberId,
      organization_id: organization.id,
      sandbox_id: orgSandbox,
    },
    {
      id: otherOrgInstanceId,
      user_id: ownerId,
      organization_id: organization.id,
      sandbox_id: `ki_${otherOrgInstanceId.replaceAll('-', '')}`,
    },
  ]);
  const deviceSessionId = crypto.randomUUID();
  await db.insert(device_sessions).values({
    id: deviceSessionId,
    kilo_user_id: ownerId,
    revoked_at: new Date().toISOString(),
    revoked_reason: 'logout',
  });
  const expiry = { expiresIn: TOKEN_EXPIRY.oneHour };
  ownerToken = await generateApiToken(owner, undefined, expiry);
  memberToken = await generateApiToken(member, undefined, expiry);
  scopedToken = await generateApiToken(owner, { organizationId: organization.id }, expiry);
  revokedToken = await generateApiToken(owner, { deviceSessionId }, expiry);
});

beforeEach(() => {
  jest.mocked(createWebKmsEnvelopeSealer).mockReset().mockReturnValue({ seal: mockSeal });
  mockSeal.mockReset().mockResolvedValue(envelope);
  mockGetStatus.mockReset().mockResolvedValue({ sandboxId: legacySandbox });
  mockUpdate.mockReset().mockResolvedValue({ googleConnected: true });
});

function post(body = JSON.stringify(payload), token?: string) {
  return new Request(endpoint, {
    method: 'POST',
    body,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
  });
}

function expectResponse(response: Response, status: number) {
  expect(response.status).toBe(status);
  expect(response.headers.get('cache-control')).toBe('no-store');
}

function expectNoWrite() {
  expect(createWebKmsEnvelopeSealer).not.toHaveBeenCalled();
  expect(mockGetStatus).not.toHaveBeenCalled();
  expect(mockUpdate).not.toHaveBeenCalled();
}

async function expectSealedUpload(
  token: string,
  instanceId: string | undefined,
  target: { userId: string; instanceId: string; sandboxId: string }
) {
  const response = await handlers.POST(post(JSON.stringify({ ...payload, instanceId }), token));
  expectResponse(response, 200);
  expect(await response.json()).toEqual({ success: true });
  expect(createWebKmsEnvelopeSealer).toHaveBeenCalledWith('kiloclaw-env');
  expect(mockSeal).toHaveBeenCalledWith(
    payload.gogConfigTarballBase64,
    buildKiloClawGoogleTarballAad(target.sandboxId)
  );
  expect(mockUpdate).toHaveBeenCalledWith(
    target.userId,
    {
      googleCredentials: {
        gogConfigTarball: envelope,
        email: payload.email,
        gmailPushOidcEmail: payload.gmailPushOidcEmail,
      },
    },
    target.instanceId
  );
}

describe('/api/kiloclaw/google-credentials', () => {
  it('refuses missing, invalid, expired and revoked bearers before any seal or worker request', async () => {
    for (const token of [undefined, 'not-a-token', revokedToken]) {
      expectResponse(await handlers.POST(post(undefined, token)), 401);
    }
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 2 * 60 * 60 * 1000);
    try {
      expectResponse(await handlers.POST(post(undefined, ownerToken)), 401);
    } finally {
      clock.mockRestore();
    }
    expectNoWrite();
  });

  it('refuses a JWT with stale account pepper', async () => {
    const stale = await generateApiToken(
      {
        ...(await insertTestUser({ api_token_pepper: 'current-pepper' })),
        api_token_pepper: 'old-pepper',
      },
      undefined,
      { expiresIn: TOKEN_EXPIRY.oneHour }
    );
    expectResponse(await handlers.POST(post(undefined, stale)), 401);
    expectNoWrite();
  });

  it('preflights token and target without writing', async () => {
    expectResponse(await handlers.GET(new Request(endpoint)), 401);
    const headers = { authorization: `Bearer ${ownerToken}` };
    expectResponse(await handlers.GET(new Request(endpoint, { headers })), 200);
    expectResponse(
      await handlers.GET(new Request(`${endpoint}?instanceId=${legacyPersonalId}`, { headers })),
      403
    );
    expectNoWrite();
  });

  it('refuses unauthorized personal and org instances, out-of-scope targets, and missing instances', async () => {
    const uploadTo = (instanceId: string, token: string) =>
      handlers.POST(post(JSON.stringify({ ...payload, instanceId }), token));
    expectResponse(await uploadTo(personalId, memberToken), 403);
    expectResponse(await uploadTo(otherOrgInstanceId, memberToken), 403);
    expectResponse(await uploadTo(personalId, scopedToken), 403);
    expectResponse(await handlers.POST(post(undefined, scopedToken)), 403);
    expectResponse(await uploadTo(crypto.randomUUID(), ownerToken), 404);
    expectNoWrite();
  });

  it('seals for the active personal instance without looking up its ki_ sandbox', async () => {
    await expectSealedUpload(ownerToken, undefined, {
      userId: ownerId,
      instanceId: personalId,
      sandboxId: personalSandbox,
    });
    expect(mockGetStatus).not.toHaveBeenCalled();
  });

  it('uses the live DO sandbox for a legacy row and writes back to that same instance', async () => {
    await expectSealedUpload(memberToken, legacyPersonalId, {
      userId: memberId,
      instanceId: legacyPersonalId,
      sandboxId: legacySandbox,
    });
    expect(mockGetStatus).toHaveBeenCalledTimes(1);
    expect(mockGetStatus).toHaveBeenCalledWith(memberId, legacyPersonalId);
  });

  it('uses the owner identity for an organization admin targeting a member instance', async () => {
    await expectSealedUpload(scopedToken, orgInstanceId, {
      userId: memberId,
      instanceId: orgInstanceId,
      sandboxId: orgSandbox,
    });
  });

  it('lets an organization member upload to their own instance', async () => {
    await expectSealedUpload(memberToken, orgInstanceId, {
      userId: memberId,
      instanceId: orgInstanceId,
      sandboxId: orgSandbox,
    });
  });

  it('refuses a legacy instance whose live status does not have a sandbox', async () => {
    mockGetStatus.mockResolvedValue({ sandboxId: null });
    expectResponse(await handlers.POST(post(undefined, memberToken)), 409);
    expect(mockGetStatus).toHaveBeenCalledWith(memberId, legacyPersonalId);
    expect(mockSeal).not.toHaveBeenCalled();
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('does not store an RSA envelope after KMS fails', async () => {
    mockSeal.mockRejectedValue(new Error('KMS unavailable'));
    expectResponse(await handlers.POST(post(undefined, ownerToken)), 503);
    expect(mockSeal).toHaveBeenCalledTimes(1);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('does not report success when the worker does not confirm the write', async () => {
    mockUpdate.mockResolvedValue({ googleConnected: false });
    expectResponse(await handlers.POST(post(undefined, ownerToken)), 502);
  });

  it('uses legacy RSA outside production without fetching the legacy sandbox', async () => {
    jest.mocked(createWebKmsEnvelopeSealer).mockReturnValue(undefined);
    const { gogConfigTarballBase64, email } = payload;
    const body = JSON.stringify({ gogConfigTarballBase64, email });
    expectResponse(await handlers.POST(post(body, memberToken)), 200);
    const update = mockUpdate.mock.lastCall;
    expect(update?.[0]).toBe(memberId);
    expect(update?.[2]).toBe(legacyPersonalId);
    expect(classifyEnvelope(update?.[1].googleCredentials.gogConfigTarball)).toBe('legacy-rsa');
    expect(update?.[1].googleCredentials).not.toHaveProperty('gmailPushOidcEmail');
    expect(mockGetStatus).not.toHaveBeenCalled();
  });

  it('bounds requests with no Content-Length before any seal or worker request', async () => {
    const oversized = post(`${JSON.stringify(payload)}${' '.repeat(2 * 1024 * 1024)}`, ownerToken);
    expect(oversized.headers.get('content-length')).toBeNull();
    expectResponse(await handlers.POST(oversized), 400);
    expectNoWrite();
  });

  it.each<readonly [string, () => string]>([
    ['malformed JSON', () => '{'],
    ['invalid Base64', () => JSON.stringify({ ...payload, gogConfigTarballBase64: 'no!' })],
    [
      'oversized tarball',
      () =>
        JSON.stringify({
          ...payload,
          gogConfigTarballBase64: 'A'.repeat(1_500_004),
        }),
    ],
    ['invalid email', () => JSON.stringify({ ...payload, email: 'not-an-email' })],
    [
      'invalid push email',
      () => JSON.stringify({ ...payload, gmailPushOidcEmail: 'not-an-email' }),
    ],
    ['invalid instance ID', () => JSON.stringify({ ...payload, instanceId: 'not-a-uuid' })],
    ['unknown field', () => JSON.stringify({ ...payload, userId: ownerId })],
  ])('rejects %s before any seal or worker request', async (_label, body) => {
    expectResponse(await handlers.POST(post(body(), ownerToken)), 400);
    expectNoWrite();
  });
});
