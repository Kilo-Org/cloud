import type { BrowserSessionSetup } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import type { KiloWebClient } from '@kilocode/web-shared/lib/uts-bff/kilo-web-client';
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session'),
  existingBrowserSessionSetup: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/web-session-revocation', () => ({
  readWebSessionPepper: jest.fn(),
}));

import { BITBUCKET_REPOSITORIES_READ_SCOPE } from '@kilocode/web-shared/lib/uts-bff/kilo-web-client';
import {
  GIT_TOKEN_SERVICE_PRODUCTION_ORIGIN,
  STS_GIT_TOKEN_SERVICE_AUDIENCE,
} from '@kilocode/sts-contracts';
import { UTS_RESOURCE_ORIGINS } from '@kilocode/uts-contracts';
import { existingBrowserSessionSetup } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { readWebSessionPepper } from '@kilocode/web-shared/lib/web-session-revocation';
import { mintForgeAccountToken, type ForgeBrowserSession } from './forge-token-mint';

const ISSUER = 'http://localhost:8800';
const ORG = '123e4567-e89b-12d3-a456-426614174030';
const SID = '123e4567-e89b-12d3-a456-426614174031';
const HANDLE = 'A'.repeat(43);
const NOW = 1_800_000_000;
const DEADLINE = NOW + 600;
const mintAccountTokenWithDeadline = jest.fn();

const session: ForgeBrowserSession = {
  userId: 'user-1',
  headersList: new Headers({ cookie: 'kilo-web-authority-abc=secret' }),
  scopedUtsBrowserSession: true,
  webSessionId: SID,
  webSessionPepper: 'pepper',
  utsBrowserSession: {
    handle: HANDLE,
    expiresAt: DEADLINE,
    generation: SID,
    reservationLive: false,
    sso: null,
  },
};

function tokenWith(overrides: Record<string, unknown> = {}): string {
  const claims = {
    iss: ISSUER,
    exp: DEADLINE,
    aud: 'git-token-service',
    sub: 'user-1',
    client_id: 'kilo-web',
    iat: NOW,
    jti: '123e4567-e89b-12d3-a456-426614174099',
    scope: BITBUCKET_REPOSITORIES_READ_SCOPE,
    org: ORG,
    sid: SID,
    env: 'development',
    ...overrides,
  };
  return `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;
}

let minted: { token: string; sessionDeadline: number };

beforeEach(() => {
  jest.resetAllMocks();
  jest.spyOn(Date, 'now').mockReturnValue(NOW * 1000);
  minted = { token: tokenWith(), sessionDeadline: DEADLINE };
  const client: KiloWebClient = {
    signRecoveryRequest: jest.fn(),
    exchangeCode: jest.fn(),
    readSession: jest.fn(),
    touchSession: jest.fn(),
    mintAccountToken: jest.fn(),
    mintAccountTokenWithDeadline,
    mintAccountTicket: jest.fn(),
    startMethodAdd: jest.fn(),
    createWorkflowGrant: jest.fn(),
    endAllSessions: jest.fn(),
    endSession: jest.fn(),
    listDevices: jest.fn(),
    revokeDevice: jest.fn(),
  };
  const setup: BrowserSessionSetup = {
    environment: 'development',
    issuer: ISSUER,
    redirectUri: 'https://app.example.test/api/auth/uts/callback',
    appOrigin: 'https://app.example.test',
    cookies: { session: 'kilo-web-session', transaction: 'kilo-web-transaction' },
    client,
  };
  jest.mocked(existingBrowserSessionSetup).mockReturnValue(setup);
  jest.mocked(readWebSessionPepper).mockResolvedValue('pepper');
  mintAccountTokenWithDeadline.mockResolvedValue({ kind: 'ok', value: minted });
});

afterEach(() => {
  jest.restoreAllMocks();
});

it('maps the shared git-token-service origin and audience in the resource table', () => {
  expect(UTS_RESOURCE_ORIGINS.production[GIT_TOKEN_SERVICE_PRODUCTION_ORIGIN]).toBe(
    STS_GIT_TOKEN_SERVICE_AUDIENCE
  );
});

it('mints the canonical organization-bound scope from the browser session', async () => {
  await expect(mintForgeAccountToken({ ...session }, ORG)).resolves.toEqual({
    kind: 'issued',
    token: minted.token,
  });
  expect(mintAccountTokenWithDeadline).toHaveBeenCalledWith(
    HANDLE,
    { scope: BITBUCKET_REPOSITORIES_READ_SCOPE, org: ORG },
    undefined
  );
});

it('canonicalizes an uppercase organization for the request and the claim check', async () => {
  await expect(mintForgeAccountToken(session, ORG.toUpperCase())).resolves.toEqual({
    kind: 'issued',
    token: minted.token,
  });
  expect(mintAccountTokenWithDeadline).toHaveBeenCalledWith(
    HANDLE,
    { scope: BITBUCKET_REPOSITORIES_READ_SCOPE, org: ORG },
    undefined
  );
});

it('refuses when the request did not arrive through a UTS browser session', async () => {
  await expect(
    mintForgeAccountToken({ ...session, scopedUtsBrowserSession: false }, ORG)
  ).resolves.toEqual({ kind: 'refused' });
  expect(existingBrowserSessionSetup).not.toHaveBeenCalled();
});

it('refuses a request that carries an Authorization bearer', async () => {
  await expect(
    mintForgeAccountToken(
      {
        ...session,
        headersList: new Headers({ authorization: 'Bearer x' }),
      },
      ORG
    )
  ).resolves.toEqual({ kind: 'refused' });
});

it('refuses an unscoped browser session without minting', async () => {
  await expect(
    mintForgeAccountToken({ ...session, utsBrowserSession: undefined }, ORG)
  ).resolves.toEqual({ kind: 'refused' });
  expect(mintAccountTokenWithDeadline).not.toHaveBeenCalled();
});

it('refuses an ended session and a retryable mint', async () => {
  mintAccountTokenWithDeadline.mockResolvedValueOnce({ kind: 'invalid_session' });
  await expect(mintForgeAccountToken(session, ORG)).resolves.toEqual({ kind: 'refused' });

  mintAccountTokenWithDeadline.mockResolvedValueOnce({ kind: 'retryable', reason: 'unavailable' });
  await expect(mintForgeAccountToken(session, ORG)).resolves.toEqual({ kind: 'retryable' });
});

it('refuses a malformed mint answer', async () => {
  mintAccountTokenWithDeadline.mockResolvedValueOnce({
    kind: 'failed',
    reason: 'malformed_response',
    error: null,
    httpStatus: 200,
  });
  await expect(mintForgeAccountToken(session, ORG)).resolves.toEqual({ kind: 'refused' });
});

it('refuses a token that outlives the browser session', async () => {
  mintAccountTokenWithDeadline.mockResolvedValueOnce({
    kind: 'ok',
    value: { ...minted, sessionDeadline: NOW + 60 },
  });
  await expect(mintForgeAccountToken(session, ORG)).resolves.toEqual({ kind: 'refused' });
});

it('refuses a mint whose issuer omits the session deadline', async () => {
  mintAccountTokenWithDeadline.mockResolvedValueOnce({
    kind: 'ok',
    value: { token: minted.token, sessionDeadline: null },
  });
  await expect(mintForgeAccountToken(session, ORG)).resolves.toEqual({ kind: 'refused' });
});

it('refuses a token whose payload cannot be decoded', async () => {
  mintAccountTokenWithDeadline.mockResolvedValueOnce({
    kind: 'ok',
    value: { token: 'not-a-jwt', sessionDeadline: DEADLINE },
  });
  await expect(mintForgeAccountToken(session, ORG)).resolves.toEqual({ kind: 'refused' });
});

it('refuses a mint whose claims name another subject, session, organization or scope', async () => {
  for (const overrides of [
    { sub: 'user-2' },
    { sid: '123e4567-e89b-12d3-a456-426614174032' },
    { org: '123e4567-e89b-12d3-a456-426614174033' },
    { aud: 'uts', scope: 'uts:pats.manage' },
    { scope: 'git-token-service:bitbucket.pull-requests.read' },
    { client_id: 'kilo-cli' },
    { act: { sub: 'workload' } },
  ]) {
    mintAccountTokenWithDeadline.mockResolvedValueOnce({
      kind: 'ok',
      value: { token: tokenWith(overrides), sessionDeadline: DEADLINE },
    });
    await expect(mintForgeAccountToken(session, ORG)).resolves.toEqual({ kind: 'refused' });
  }
});

it('re-reads the current pepper for a deferred mint and refuses a rotated one', async () => {
  const deferred = { ...session, deferred: true };

  await expect(mintForgeAccountToken(deferred, ORG)).resolves.toEqual({
    kind: 'issued',
    token: minted.token,
  });
  expect(readWebSessionPepper).toHaveBeenCalledWith('user-1');

  mintAccountTokenWithDeadline.mockClear();
  jest.mocked(readWebSessionPepper).mockResolvedValue('rotated');
  await expect(mintForgeAccountToken(deferred, ORG)).resolves.toEqual({ kind: 'refused' });
  expect(mintAccountTokenWithDeadline).not.toHaveBeenCalled();
});

it('refuses a deferred mint when the current pepper cannot be read', async () => {
  jest.mocked(readWebSessionPepper).mockRejectedValue(new Error('primary unavailable'));

  await expect(mintForgeAccountToken({ ...session, deferred: true }, ORG)).resolves.toEqual({
    kind: 'refused',
  });
  expect(mintAccountTokenWithDeadline).not.toHaveBeenCalled();
});

it('never reads the session module when UTS browser sessions are off', async () => {
  jest.mocked(existingBrowserSessionSetup).mockReturnValue(null);
  await expect(mintForgeAccountToken(session, ORG)).resolves.toEqual({ kind: 'refused' });
  expect(mintAccountTokenWithDeadline).not.toHaveBeenCalled();
});
