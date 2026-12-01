import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { createHash, randomBytes } from 'node:crypto';
import {
  desktop_poll_token_provenance as provenance,
  device_auth_requests,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { eq, inArray } from 'drizzle-orm';
import { decodeJwt } from 'jose';
import {
  approveDeviceAuthRequest,
  cleanupExpiredDeviceAuthRequests,
  consumeDeviceAuthByDeviceCode,
  createDeviceAuthRequest,
  pollDeviceAuthRequest,
  type RequestingClient,
} from './device-auth';
import { cleanupExpiredDesktopPollTokenProvenance } from './desktop-poll-token-provenance';

const client = {
  clientId: 'kilo-cli',
  clientName: 'Kilo CLI',
  redirectOrigin: 'http://127.0.0.1:43115',
};
const digest = (token: string) => createHash('sha256').update(token).digest('base64url');

async function approvedPairing(requestingClient?: RequestingClient) {
  const user = await insertTestUser();
  const request = await createDeviceAuthRequest({ requestingClient, userAgent: 'Kilo CLI' });
  await approveDeviceAuthRequest(request.userCode, user.id, {
    confirmedClientId: requestingClient?.clientId,
  });
  return { user, request };
}

function requireToken(result: { token?: string }) {
  if (result.token === undefined) throw new Error('Approved pairing did not issue a token');
  return result.token;
}

async function evidenceFor(token: string) {
  const [row] = await db
    .select()
    .from(provenance)
    .where(eq(provenance.credential_hash, digest(token)));
  return row;
}

let priorFlag: string | undefined;
beforeEach(() => {
  priorFlag = process.env.UTS_DESKTOP_BRIDGE_PROVENANCE;
  process.env.UTS_DESKTOP_BRIDGE_PROVENANCE = 'on';
});
afterEach(() => {
  if (priorFlag === undefined) delete process.env.UTS_DESKTOP_BRIDGE_PROVENANCE;
  else process.env.UTS_DESKTOP_BRIDGE_PROVENANCE = priorFlag;
});

describe('desktop poll token provenance', () => {
  test('off preserves the legacy JWT shape and lifetime, with no provenance row', async () => {
    delete process.env.UTS_DESKTOP_BRIDGE_PROVENANCE;
    const { user, request } = await approvedPairing(client);
    const token = requireToken(await pollDeviceAuthRequest(request.code));
    const claims = decodeJwt(token);
    expect(Object.keys(claims).sort()).toEqual([
      'apiTokenPepper',
      'deviceAuthRequestCode',
      'env',
      'exp',
      'iat',
      'kiloUserId',
      'version',
    ]);
    expect(claims.kiloUserId).toBe(user.id);
    expect(claims.deviceAuthRequestCode === request.code).toBe(true);
    expect((claims.exp ?? 0) - (claims.iat ?? 0)).toBe(30 * 24 * 60 * 60);
    expect(await evidenceFor(token)).toBeUndefined();
  });

  test('records only the exact new JWT digest and expiry, surviving ordinary pairing cleanup', async () => {
    const { user, request } = await approvedPairing(client);
    const token = requireToken(await pollDeviceAuthRequest(request.code));
    const claims = decodeJwt(token);
    if (claims.exp === undefined) throw new Error('Poll token had no expiry');
    const expected = { credential_hash: digest(token), expires_at: new Date(claims.exp * 1000) };
    expect({ subject: claims.kiloUserId, hasDeviceSession: 'deviceSessionId' in claims }).toEqual({
      subject: user.id,
      hasDeviceSession: false,
    });
    expect(await evidenceFor(token)).toEqual(expected);
    await db
      .update(device_auth_requests)
      .set({ expires_at: new Date(0).toISOString() })
      .where(eq(device_auth_requests.id, request.requestId));
    await cleanupExpiredDeviceAuthRequests();
    expect(
      (
        await db
          .select({ id: device_auth_requests.id })
          .from(device_auth_requests)
          .where(eq(device_auth_requests.id, request.requestId))
      ).length
    ).toBe(0);
    expect(await evidenceFor(token)).toEqual(expected);
  });

  test('enabling recording does not backfill an already-minted poll token', async () => {
    delete process.env.UTS_DESKTOP_BRIDGE_PROVENANCE;
    const { request } = await approvedPairing(client);
    const token = requireToken(await pollDeviceAuthRequest(request.code));
    process.env.UTS_DESKTOP_BRIDGE_PROVENANCE = 'on';
    expect((await pollDeviceAuthRequest(request.code)).status).toBe('expired');
    expect(await evidenceFor(token)).toBeUndefined();
  });

  test.each([
    ['user-agent only', undefined],
    [
      'client identifier with a different display name',
      { ...client, clientName: 'Different Client' },
    ],
    [
      'client identifier with a different redirect',
      { ...client, redirectOrigin: 'https://example.invalid' },
    ],
  ] as const)('does not record %s', async (_label, requestingClient) => {
    const { request } = await approvedPairing(requestingClient);
    const token = requireToken(await pollDeviceAuthRequest(request.code));
    expect(await evidenceFor(token)).toBeUndefined();
  });

  test('does not record the separate device-code mint, even when it carries the same poll claim', async () => {
    const { request } = await approvedPairing(client);
    const token = requireToken(await consumeDeviceAuthByDeviceCode(request.deviceCode));
    expect(decodeJwt(token).deviceAuthRequestCode === request.code).toBe(true);
    expect(await evidenceFor(token)).toBeUndefined();
  });

  test('only the winning redemption records provenance', async () => {
    const { request } = await approvedPairing(client);
    const results = await Promise.all([
      pollDeviceAuthRequest(request.code),
      pollDeviceAuthRequest(request.code),
    ]);
    expect(results.map(result => result.status).sort()).toEqual(['approved', 'expired']);
    const winner = results.find(result => result.status === 'approved');
    if (winner === undefined) throw new Error('Missing winning redemption');
    const token = requireToken(winner);
    expect((await evidenceFor(token))?.credential_hash).toBe(digest(token));
  });

  test('cleans up expired evidence without removing live evidence while recording is off', async () => {
    delete process.env.UTS_DESKTOP_BRIDGE_PROVENANCE;
    const expired = digest(randomBytes(32).toString('base64url'));
    const live = digest(randomBytes(32).toString('base64url'));
    await db.insert(provenance).values([
      { credential_hash: expired, expires_at: new Date(0) },
      { credential_hash: live, expires_at: new Date(Date.now() + 60_000) },
    ]);
    await cleanupExpiredDesktopPollTokenProvenance();
    const rows = await db
      .select({ hash: provenance.credential_hash })
      .from(provenance)
      .where(inArray(provenance.credential_hash, [expired, live]));
    expect(rows).toEqual([{ hash: live }]);
  });
});
