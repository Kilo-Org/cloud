jest.mock('@/lib/auth/auth-audit', () => ({
  recordAuthEvent: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/server-secret', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/server-secret'),
  readServerSecret: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/redis', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/redis'),
  getRedisClient: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => {
  const actual = jest.requireActual<typeof BrowserSessionModule>(
    '@kilocode/web-shared/lib/uts-bff/browser-session'
  );
  return {
    ...actual,
    browserSessionSetup: () => ({
      environment: 'production',
      issuer: 'https://uts.example.test',
      redirectUri: 'https://app.example.test/api/auth/uts/callback',
      appOrigin: 'https://app.example.test',
      cookies: { session: '__Host-kilo-web-session', transaction: '__Host-kilo-web-tx' },
      client: { signRecoveryRequest: async () => ({ kind: 'failed' }) },
    }),
    completeBrowserSignIn: jest.fn(),
  };
});
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => {
  const actual = jest.requireActual<typeof AuthorityModule>(
    '@kilocode/web-shared/lib/uts-bff/web-browser-authority'
  );
  return {
    ...actual,
    browserReservationIsLive: jest.fn(),
    consumeBrowserContinuation: jest.fn(),
    createBrowserBinding: jest.fn(),
    publishBrowserAuthority: jest.fn(),
    readBrowserAuthority: jest.fn(),
    readBrowserContinuation: jest.fn(),
    releaseBrowserAuthority: jest.fn(),
    staleBrowserAuthorityCookies: jest.fn(),
    storeBrowserContinuation: jest.fn(),
  };
});
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-signin-ramp', () => {
  const actual = jest.requireActual<typeof RampModule>(
    '@kilocode/web-shared/lib/uts-bff/browser-signin-ramp'
  );
  return {
    ...actual,
    readBrowserSignInStage: jest.fn(),
    startIsAdmitted: jest.fn(),
    utsBrowserSessionServesAccount: jest.fn(),
  };
});
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getBrowserSessionState: jest.fn(),
  getUserFromSessionForCredentialIssuance: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/posthog-feature-flags', () => ({
  readFeatureFlagValue: jest.fn(),
  readFeatureFlagPayload: jest.fn(async () => ({ status: 'ok', payload: null })),
}));

import { NextRequest } from 'next/server';
import { recordAuthEvent } from '@/lib/auth/auth-audit';
import { completeBrowserSignIn } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  readBrowserSignInStage,
  startIsAdmitted,
} from '@kilocode/web-shared/lib/uts-bff/browser-signin-ramp';
import { getBrowserSessionState } from '@kilocode/web-shared/lib/user/server';
import {
  browserReservationIsLive,
  consumeBrowserContinuation,
  publishBrowserAuthority,
  readBrowserAuthority,
  readBrowserContinuation,
  staleBrowserAuthorityCookies,
  storeBrowserContinuation,
  type BrowserAuthority,
  type BrowserContinuation,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import type * as BrowserSessionModule from '@kilocode/web-shared/lib/uts-bff/browser-session';
import type * as AuthorityModule from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import type * as RampModule from '@kilocode/web-shared/lib/uts-bff/browser-signin-ramp';
import { GET as callback } from '../../callback/route';
import { GET as initiate } from './route';

const authority = {
  binding_hash: 'b'.repeat(64),
  generation: '00000000-0000-4000-8000-000000000001',
  state: 'initial',
  user_id: null,
  reservation_hash: null,
  reservation_action: null,
  reservation_rotated: false,
  reservation_expires_at: null,
} as BrowserAuthority;

let stored: { proof: string; continuation: BrowserContinuation } | undefined;

beforeEach(() => {
  jest.resetAllMocks();
  stored = undefined;
  jest.mocked(recordAuthEvent).mockResolvedValue(undefined);
  jest.mocked(readBrowserSignInStage).mockResolvedValue({ kind: 'complete' });
  jest.mocked(startIsAdmitted).mockResolvedValue(true);
  jest.mocked(getBrowserSessionState).mockResolvedValue({ status: 'signed_out' });
  jest.mocked(readBrowserAuthority).mockResolvedValue({ kind: 'initial', authority });
  jest.mocked(staleBrowserAuthorityCookies).mockReturnValue([]);
  jest.mocked(browserReservationIsLive).mockReturnValue(false);
  jest.mocked(storeBrowserContinuation).mockImplementation(async proof => {
    stored = {
      proof,
      continuation: {
        generation: authority.generation,
        binding_hash: authority.binding_hash,
        kind: 'uts_start',
        facts: null,
        user_id: null,
      } as BrowserContinuation,
    };
  });
  jest
    .mocked(readBrowserContinuation)
    .mockImplementation(async (proof, kind) =>
      kind === 'uts_start' && stored?.proof === proof ? stored.continuation : undefined
    );
  jest
    .mocked(consumeBrowserContinuation)
    .mockImplementation(async (proof, _authority, kind) =>
      kind === 'uts_start' && stored?.proof === proof ? stored.continuation : undefined
    );
  jest
    .mocked(publishBrowserAuthority)
    .mockResolvedValue(['__Host-kilo-web-authority-new=credential; Path=/']);
});

test('the continuation the IdP start stores is the one the callback accepts', async () => {
  jest
    .mocked(completeBrowserSignIn)
    .mockImplementation(async (_setup, _request, _admit, reserve) => {
      const reserved = await reserve?.(stored?.proof ?? '', 'synthetic-code');
      expect(reserved?.kind).toBe('ready');
      return {
        kind: 'signed_in',
        userId: 'user-1',
        location: 'https://app.example.test/',
        expiresAt: '2099-01-01T00:00:00Z',
        setCookies: ['__Host-kilo-web-session=handle.none; Path=/'],
      };
    });

  const started = await initiate(
    new NextRequest(
      'https://app.example.test/api/auth/uts/sso/initiate?connection_id=conn_01E4ZCR3C56J083X43JQXF3JK5',
      { headers: { host: 'app.example.test' } }
    )
  );
  expect(started.status).toBe(303);
  const state = new URL(started.headers.get('location') ?? '').searchParams.get('state');
  if (state === null) throw new Error('the start named no state');
  expect(stored?.proof).toBe(state);
  // The start stored exactly the continuation kind the callback consumes.
  expect(storeBrowserContinuation).toHaveBeenCalledWith(
    state,
    authority,
    { kind: 'uts_start' },
    600
  );

  const response = await callback(
    new NextRequest(
      `https://app.example.test/api/auth/uts/callback?${new URLSearchParams({
        code: 'synthetic-code',
        state,
      })}`,
      { headers: { host: 'app.example.test' } }
    )
  );
  expect(response.status).toBe(303);
  expect(consumeBrowserContinuation).toHaveBeenCalledWith(
    state,
    authority,
    'uts_start',
    'issue',
    expect.anything(),
    undefined,
    undefined
  );
  expect(publishBrowserAuthority).toHaveBeenCalled();
  expect(response.headers.getSetCookie()).toContain(
    '__Host-kilo-web-authority-new=credential; Path=/'
  );
});
