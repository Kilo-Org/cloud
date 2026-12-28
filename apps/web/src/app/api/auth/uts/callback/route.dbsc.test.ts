import { NextRequest } from 'next/server';
import { completeBrowserSignIn } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { dbscRegistrationScope, verifyDbscChallenge } from '@kilocode/web-shared/lib/uts-bff/dbsc';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import {
  consumeBrowserContinuation,
  publishBrowserAuthority,
  readBrowserAuthority,
  type BrowserAuthority,
  type BrowserContinuation,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { createAfterSignInAttributionProofCookie } from '@/lib/auth/after-sign-in-attribution-proof';
import { recordAuthEvent } from '@/lib/auth/auth-audit';
import { GET } from './route';

jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session'),
  browserSessionSetup: () => ({
    appOrigin: 'https://app.example.test',
    environment: 'production',
    cookies: { session: '__Host-kilo-web-session', transaction: '__Host-kilo-web-tx' },
  }),
  completeBrowserSignIn: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/web-browser-authority'),
  consumeBrowserContinuation: jest.fn(),
  publishBrowserAuthority: jest.fn(),
  readBrowserAuthority: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/tokens', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/tokens'),
  readNextAuthSecret: jest.fn(),
}));
jest.mock('@/lib/auth/after-sign-in-attribution-proof', () => ({
  createAfterSignInAttributionProofCookie: jest.fn(),
}));
jest.mock('@/lib/auth/auth-audit', () => ({
  ...jest.requireActual('@/lib/auth/auth-audit'),
  recordAuthEvent: jest.fn(),
}));

const APP = 'https://app.example.test';
const SECRET = 'test-only-dbsc-secret';
const USER = 'user-dbsc-callback';
const state = 's'.repeat(43);
const initial = {
  generation: 'original',
  binding_hash: 'original-browser',
  user_id: null,
  state: 'initial',
  reservation_hash: null,
  reservation_action: null,
  reservation_rotated: false,
  reservation_expires_at: null,
} as BrowserAuthority;
const startProof = {
  generation: initial.generation,
  binding_hash: initial.binding_hash,
  kind: 'uts_start',
  facts: null,
  user_id: null,
} as BrowserContinuation;

function callback() {
  return GET(
    new NextRequest(
      `${APP}/api/auth/uts/callback?${new URLSearchParams({ code: 'synthetic-code', state })}`
    )
  );
}

beforeEach(() => {
  jest.resetAllMocks();
  jest.mocked(readNextAuthSecret).mockResolvedValue(SECRET);
  jest.mocked(readBrowserAuthority).mockResolvedValue({ kind: 'initial', authority: initial });
  jest.mocked(consumeBrowserContinuation).mockResolvedValue(startProof);
  jest.mocked(publishBrowserAuthority).mockResolvedValue(['__Host-kilo-web-authority-new=x']);
  jest.mocked(createAfterSignInAttributionProofCookie).mockResolvedValue(null);
  jest.mocked(recordAuthEvent).mockResolvedValue(undefined);
  jest
    .mocked(completeBrowserSignIn)
    .mockImplementation(async (_setup, _request, _admit, reserve) => {
      expect((await reserve?.(state, 'synthetic-code'))?.kind).toBe('ready');
      return {
        kind: 'signed_in',
        userId: USER,
        location: `${APP}/profile`,
        expiresAt: '2099-01-01T00:00:00Z',
        credential: 'issuer-credential',
        setCookies: [],
      };
    });
});

test('sign-in offers DBSC registration for the published generation on supported origins', async () => {
  const response = await callback();

  expect(response.status).toBe(303);
  expect(response.headers.get('location')).toBe(`${APP}/profile`);
  const match =
    /^\(ES256 RS256\);path="\/api\/auth\/uts\/dbsc\/register";challenge="([^"]+)"$/.exec(
      response.headers.get('secure-session-registration') ?? ''
    );
  expect(match).not.toBeNull();
  const challenge = match?.[1] ?? '';
  const published = jest.mocked(publishBrowserAuthority).mock.calls[0]?.[2];
  if (published === undefined) throw new Error('No authority was published');
  expect(
    verifyDbscChallenge(SECRET, challenge, dbscRegistrationScope(APP, published.generation))
  ).toBe(true);
  expect(
    verifyDbscChallenge(SECRET, challenge, dbscRegistrationScope(APP, initial.generation))
  ).toBe(false);
});

test('an unreadable challenge key still completes the sign-in, without the offer', async () => {
  jest.mocked(readNextAuthSecret).mockRejectedValue(new Error('unavailable'));
  const response = await callback();

  expect(response.status).toBe(303);
  expect(response.headers.get('location')).toBe(`${APP}/profile`);
  expect(response.headers.getSetCookie()).toContain('__Host-kilo-web-authority-new=x');
  expect(response.headers.get('secure-session-registration')).toBeNull();
});
