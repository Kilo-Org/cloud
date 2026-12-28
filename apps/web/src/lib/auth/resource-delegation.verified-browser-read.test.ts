import { beforeEach, describe, expect, it } from '@jest/globals';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import type { User } from '@kilocode/db/schema';
import { CLOUD_AGENT_NEXT_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import { bumpBrowserSessionReadEpoch } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import type * as UserServer from '@kilocode/web-shared/lib/user/server';
import { createCloudAgentPersonalReadToken } from '@/lib/cloud-agent-next/request-control-token';
import {
  createVerifiedBrowserReadControlToken,
  type VerifiedBrowserReadContext,
} from './resource-delegation';

type FreshSessionReadArgs = Parameters<typeof UserServer.getUserFromSessionForCredentialIssuance>;

const mockFreshSessionRead = jest.fn<Promise<unknown>, FreshSessionReadArgs>();

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  ...jest.requireActual<typeof UserServer>('@kilocode/web-shared/lib/user/server'),
  getUserFromSessionForCredentialIssuance: (...args: FreshSessionReadArgs) =>
    mockFreshSessionRead(...args),
}));

const user = {
  id: 'user-verified-browser-read',
  api_token_pepper: 'pepper-1',
  blocked_at: null,
  blocked_reason: null,
} as User;

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function eligibleContext(): VerifiedBrowserReadContext {
  return {
    user,
    headersList: new Headers({ cookie: 'kilo-web-session=opaque' }),
    credential: 'uts_session',
    scopedUtsBrowserSession: true,
    utsBrowserSession: {
      handle: 'handle-1',
      expiresAt: nowSeconds() + 3600,
      generation: 'gen-1',
      reservationLive: false,
      sso: null,
    },
    utsBrowserSessionReadEpoch: globalThis.__kiloBrowserSessionReadEpoch ?? 0,
    webSessionId: 'web-session-1',
  };
}

const claimsSchema = z.object({
  kiloUserId: z.string(),
  apiTokenPepper: z.string().nullable(),
  env: z.string(),
  iat: z.number(),
  exp: z.number(),
  organizationId: z.string().optional(),
  ssoOrganizationId: z.string().optional(),
});

async function verifiedClaims(token: string) {
  return claimsSchema.parse(
    jwt.verify(token, await readNextAuthSecret(), { audience: CLOUD_AGENT_NEXT_AUDIENCE })
  );
}

describe('createVerifiedBrowserReadControlToken', () => {
  beforeEach(() => {
    mockFreshSessionRead.mockClear();
  });

  it('mints a 60-second personal token from the verified session without a fresh read', async () => {
    const token = await createVerifiedBrowserReadControlToken(eligibleContext());

    expect(token).toEqual(expect.any(String));
    const claims = await verifiedClaims(token ?? '');
    expect(claims.kiloUserId).toBe(user.id);
    expect(claims.apiTokenPepper).toBe('pepper-1');
    expect(claims.env).toBe(process.env.NODE_ENV);
    expect(claims.exp - claims.iat).toBe(60);
    expect(claims.organizationId).toBeUndefined();
    expect(claims.ssoOrganizationId).toBeUndefined();
    expect(mockFreshSessionRead).not.toHaveBeenCalled();
  });

  it('stamps verified WorkOS SSO provenance when the UTS browser session signed in through SSO', async () => {
    const ctx = eligibleContext();
    const baseSession = ctx.utsBrowserSession;
    if (!baseSession) throw new Error('Expected UTS browser session fixture');
    const token = await createVerifiedBrowserReadControlToken({
      ...ctx,
      utsBrowserSession: {
        ...baseSession,
        sso: { organization: 'org_workos_verified', connection: 'conn_1' },
      },
    });

    const claims = await verifiedClaims(token ?? '');
    expect(claims.ssoOrganizationId).toBe('org_workos_verified');
  });

  it('omits ssoOrganizationId when an SSO browser session has a connection without a WorkOS organization', async () => {
    const ctx = eligibleContext();
    const baseSession = ctx.utsBrowserSession;
    if (!baseSession) throw new Error('Expected UTS browser session fixture');
    const token = await createVerifiedBrowserReadControlToken({
      ...ctx,
      utsBrowserSession: {
        ...baseSession,
        sso: { connection: 'conn_1', organization: null },
      },
    });

    expect(token).toEqual(expect.any(String));
    const claims = await verifiedClaims(token ?? '');
    expect(claims.ssoOrganizationId).toBeUndefined();
  });

  it.each(['', '   ', ' org_workos_padded '])(
    'omits ssoOrganizationId when WorkOS organization is invalid or untrimmed (%j)',
    async organization => {
      const ctx = eligibleContext();
      const baseSession = ctx.utsBrowserSession;
      if (!baseSession) throw new Error('Expected UTS browser session fixture');
      const token = await createVerifiedBrowserReadControlToken({
        ...ctx,
        utsBrowserSession: {
          ...baseSession,
          sso: { connection: 'conn_1', organization },
        },
      });

      expect(token).toEqual(expect.any(String));
      const claims = await verifiedClaims(token ?? '');
      expect(claims.ssoOrganizationId).toBeUndefined();
    }
  );

  it('never outlives the browser session', async () => {
    const ctx = eligibleContext();
    const session = { ...ctx.utsBrowserSession!, expiresAt: nowSeconds() + 20 };

    const token = await createVerifiedBrowserReadControlToken({
      ...ctx,
      utsBrowserSession: session,
    });

    const claims = await verifiedClaims(token ?? '');
    expect(claims.exp).toBeLessThanOrEqual(session.expiresAt);
  });

  const session = () => eligibleContext().utsBrowserSession!;

  it.each<[string, () => VerifiedBrowserReadContext]>([
    [
      'an Authorization header is present',
      () => ({ ...eligibleContext(), headersList: new Headers({ authorization: 'Bearer x' }) }),
    ],
    [
      'an empty Authorization header is present',
      () => ({ ...eligibleContext(), headersList: new Headers({ authorization: '' }) }),
    ],
    ['the credential is a legacy session', () => ({ ...eligibleContext(), credential: 'session' })],
    [
      'the session is not a scoped UTS session',
      () => ({ ...eligibleContext(), scopedUtsBrowserSession: undefined }),
    ],
    [
      'a reservation is live',
      () => ({ ...eligibleContext(), utsBrowserSession: { ...session(), reservationLive: true } }),
    ],
    [
      'the generation is null',
      () => ({ ...eligibleContext(), utsBrowserSession: { ...session(), generation: null } }),
    ],
    [
      'the session has expired',
      () => ({
        ...eligibleContext(),
        utsBrowserSession: { ...session(), expiresAt: nowSeconds() - 1 },
      }),
    ],
    [
      'the read epoch moved after the context was built',
      () => {
        const ctx = eligibleContext();
        bumpBrowserSessionReadEpoch();
        return ctx;
      },
    ],
    ['the web session id is missing', () => ({ ...eligibleContext(), webSessionId: undefined })],
    ['the web session id is empty', () => ({ ...eligibleContext(), webSessionId: '' })],
    [
      'a Cloud Agent authority is present',
      () => ({
        ...eligibleContext(),
        cloudAgentAuthority: {} as VerifiedBrowserReadContext['cloudAgentAuthority'],
      }),
    ],
    [
      'the account is blocked',
      () => ({ ...eligibleContext(), user: { ...user, blocked_reason: 'abuse' } }),
    ],
  ])('returns null when %s', async (_label, context) => {
    await expect(createVerifiedBrowserReadControlToken(context())).resolves.toBeNull();
    expect(mockFreshSessionRead).not.toHaveBeenCalled();
  });

  it('falls back to exactly one fresh session read for an ineligible request', async () => {
    mockFreshSessionRead.mockResolvedValueOnce({ user: null });

    await expect(
      createCloudAgentPersonalReadToken({ ...eligibleContext(), credential: 'session' })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(mockFreshSessionRead).toHaveBeenCalledTimes(1);
  });
});
