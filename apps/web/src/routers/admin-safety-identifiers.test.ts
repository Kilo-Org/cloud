import { createHash } from 'node:crypto';
import { http_ip } from '@kilocode/db';
import { applyTrackingIds } from '@kilocode/web-shared/lib/ai-gateway/providerHash';
import { OPENROUTER } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/openrouter';
import { VERCEL_AI_GATEWAY } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/vercel';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import { createAnonymousContext } from '@kilocode/web-shared/lib/anonymous';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { GET } from '@/app/api/cron/backfill-anonymous-safety-identifiers/route';
import { createSessionCallerForUser } from './test-utils';

jest.mock('@kilocode/web-shared/lib/redis', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/redis'),
  getDeferredRedisClient: async () => ({ get: async () => null, set: async () => 'OK' }),
  getRedisClient: async () => ({ eval: async () => 1 }),
}));

beforeEach(async () => {
  await cleanupDbForTest();
  jest.replaceProperty(process, 'env', {
    ...process.env,
    OPENROUTER_ORG_ID: 'synthetic-org',
    CRON_SECRET: 'synthetic-cron-secret',
  });
});

afterEach(() => jest.restoreAllMocks());

function gatewayId(ip: string, provider: typeof OPENROUTER | typeof VERCEL_AI_GATEWAY) {
  const request: GatewayRequest = {
    kind: 'chat_completions',
    body: { model: 'test-model', messages: [] },
  };
  applyTrackingIds(request, provider, createAnonymousContext(ip).id, null);
  const id = request.body.safety_identifier;
  if (typeof id !== 'string') throw new Error('Missing gateway safety identifier');
  return id;
}

it('indexes IPs only on authorized runs and resolves every gateway format for admins', async () => {
  const ips = ['192.0.2.1', '2001:db8::42'];
  await db.insert(http_ip).values(ips.map(ip => ({ http_ip: ip })));
  const admin = await insertTestUser({ is_admin: true });
  const caller = await createSessionCallerForUser(admin.id);
  const lookup = caller.admin.lookupSafetyIdentifier;
  const url = 'http://localhost/api/cron/backfill-anonymous-safety-identifiers';
  expect((await GET(new Request(url))).status).toBe(401);
  expect(await lookup(ips[0])).toEqual([]);
  const response = await GET(
    new Request(url, { headers: { authorization: 'Bearer synthetic-cron-secret' } })
  );
  expect(await response.json()).toEqual({ processed: 2, sweepComplete: true });

  for (const ip of ips) {
    const openRouterDownstream = gatewayId(ip, OPENROUTER);
    const vercelDownstream = gatewayId(ip, VERCEL_AI_GATEWAY);
    const openRouterUpstream = createHash('sha256')
      .update(`synthetic-org-${openRouterDownstream}-${openRouterDownstream}`)
      .digest('hex');
    const expected = [
      { kind: 'anonymous', ip, openRouterUpstream, openRouterDownstream, vercelDownstream },
    ];
    for (const value of [ip, openRouterUpstream, openRouterDownstream, vercelDownstream]) {
      expect(await lookup(` ${value} `)).toEqual(expected);
    }
    expect(await lookup(openRouterUpstream.toUpperCase())).toEqual(expected);
    expect(await lookup(Buffer.from(vercelDownstream, 'base64').toString('base64url'))).toEqual(
      expected
    );
  }
  expect(await lookup('0'.repeat(64))).toEqual([]);
  await expect(lookup('partial')).rejects.toMatchObject({ code: 'BAD_REQUEST' });

  // The two sources are independently indexed. A match in one must not hide the other.
  const ip = ips[0];
  const sharedId = gatewayId(ip, OPENROUTER);
  const user = await insertTestUser({
    signup_ip: ip,
    openrouter_downstream_safety_identifier: sharedId,
  });
  expect(await lookup(sharedId)).toMatchObject([
    { kind: 'user', id: user.id, openRouterUpstream: null, vercelDownstream: null },
    { kind: 'anonymous', ip },
  ]);
  expect(await lookup(ip)).toMatchObject([{ kind: 'anonymous', ip }]);
});

it('finds a registered account by any stored identifier without an IP record', async () => {
  const admin = await insertTestUser({ is_admin: true });
  const caller = await createSessionCallerForUser(admin.id);
  const openRouterUpstream = 'f'.repeat(64);
  const openRouterDownstream = createHash('sha256').update('account-openrouter').digest('base64');
  const vercelDownstream = createHash('sha256').update('account-vercel').digest('base64');
  const user = await insertTestUser({
    id: 'oauth/test-lookup',
    openrouter_upstream_safety_identifier: openRouterUpstream,
    openrouter_downstream_safety_identifier: openRouterDownstream,
    vercel_downstream_safety_identifier: vercelDownstream,
  });
  for (const id of [openRouterUpstream, openRouterDownstream, vercelDownstream]) {
    expect(await caller.admin.lookupSafetyIdentifier(id)).toEqual([
      {
        kind: 'user',
        id: user.id,
        email: user.google_user_email,
        openRouterUpstream,
        openRouterDownstream,
        vercelDownstream,
      },
    ]);
  }
});

it('denies non-admin lookups', async () => {
  const user = await insertTestUser({ is_admin: false });
  const caller = await createSessionCallerForUser(user.id);
  await expect(caller.admin.lookupSafetyIdentifier('192.0.2.1')).rejects.toThrow(
    'Admin access required'
  );
});
