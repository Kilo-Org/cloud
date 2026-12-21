import { STS_ISSUERS } from '@kilocode/sts-contracts';
import { webStsDeployment } from '@/lib/internal-api-auth';
import { stsServiceTokenFrom } from '@kilocode/web-shared/lib/sts-service-tokens';
import {
  decodeBrowserSessionCookie,
  existingBrowserSessionSetup,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { isBrowserSessionBindingCurrent } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { readBrowserAuthority } from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { readWebSessionPepper } from '@kilocode/web-shared/lib/web-session-revocation';
import { createGitForgeGrant, resolveGitForgeGrantSession } from './git-forge-grants';

jest.mock('@/lib/internal-api-auth', () => ({ webStsDeployment: jest.fn() }));

jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  stsServiceTokenFrom: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  existingBrowserSessionSetup: jest.fn(),
  decodeBrowserSessionCookie: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  readBrowserAuthority: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/web-session-revocation', () => ({
  readWebSessionPepper: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session-config', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/uts-bff/browser-session-config'
  ),
  utsBrowserSessionServingEnvironment: jest.fn(() => 'production'),
  isBrowserSessionBindingCurrent: jest.fn(),
}));

const USER = 'user-1';
const ORG = '123e4567-e89b-12d3-a456-426614174030';
const SCOPE = 'git-token-service:github-user-authorizations.read';

const mockWebStsDeployment = jest.mocked(webStsDeployment);
const mockStsServiceTokenFrom = jest.mocked(stsServiceTokenFrom);
const mockExistingBrowserSessionSetup = jest.mocked(existingBrowserSessionSetup);
const mockDecodeBrowserSessionCookie = jest.mocked(decodeBrowserSessionCookie);
const mockIsBrowserSessionBindingCurrent = jest.mocked(isBrowserSessionBindingCurrent);
const mockReadBrowserAuthority = jest.mocked(readBrowserAuthority);
const mockReadWebSessionPepper = jest.mocked(readWebSessionPepper);

let fetchSpy: jest.SpyInstance;

beforeEach(() => {
  jest.clearAllMocks();
  fetchSpy = jest.spyOn(globalThis, 'fetch');
  mockWebStsDeployment.mockResolvedValue({
    environment: 'production',
    issuer: STS_ISSUERS.production,
    origin: 'https://app.example.test',
  });
  mockStsServiceTokenFrom.mockResolvedValue('synthetic-sts-token');
});

afterEach(() => {
  fetchSpy.mockRestore();
});

describe('resolveGitForgeGrantSession', () => {
  const H = new Headers({ cookie: 'session-cookie' });
  const mockCreateWorkflowGrant = jest.fn();
  const setup = {
    client: { createWorkflowGrant: mockCreateWorkflowGrant },
  } as unknown as NonNullable<ReturnType<typeof existingBrowserSessionSetup>>;

  beforeEach(() => {
    mockExistingBrowserSessionSetup.mockReturnValue(setup);
    mockReadBrowserAuthority.mockResolvedValue({
      kind: 'current',
      authority: { family: 'uts', user_id: USER },
      credential: 'encoded-cookie',
    } as unknown as Awaited<ReturnType<typeof readBrowserAuthority>>);
    mockDecodeBrowserSessionCookie.mockReturnValue({
      handle: 'session-handle',
      binding: 'binding',
    });
    mockIsBrowserSessionBindingCurrent.mockReturnValue(true);
    mockReadWebSessionPepper.mockResolvedValue('pepper');
    mockCreateWorkflowGrant.mockResolvedValue({ kind: 'ok', value: 'grant-1' });
  });

  it('validates the browser session and pepper once, then mints from the same session', async () => {
    const session = await resolveGitForgeGrantSession(H, USER);
    expect(session.kind).toBe('ok');
    if (session.kind !== 'ok') throw new Error('expected a usable session');

    await expect(session.createGrant({ scopes: ['scope-a'], org: ORG })).resolves.toEqual({
      kind: 'created',
      grantId: 'grant-1',
    });
    await expect(session.createGrant({ scopes: ['scope-b'] })).resolves.toEqual({
      kind: 'created',
      grantId: 'grant-1',
    });

    expect(mockReadWebSessionPepper).toHaveBeenCalledTimes(1);
    expect(mockDecodeBrowserSessionCookie).toHaveBeenCalledTimes(1);
    expect(mockCreateWorkflowGrant).toHaveBeenCalledTimes(2);
    expect(mockCreateWorkflowGrant).toHaveBeenLastCalledWith('session-handle', {
      purpose: 'git-forge',
      scopes: ['scope-b'],
    });
  });

  it('denies a request that carries a bearer authorization header', async () => {
    const session = await resolveGitForgeGrantSession(
      new Headers({ authorization: 'Bearer fixture' }),
      USER
    );

    expect(session).toEqual({ kind: 'denied' });
    expect(mockReadBrowserAuthority).not.toHaveBeenCalled();
  });

  it('reports unavailable without a browser session setup or a current pepper', async () => {
    mockExistingBrowserSessionSetup.mockReturnValueOnce(null);
    await expect(resolveGitForgeGrantSession(H, USER)).resolves.toEqual({ kind: 'unavailable' });

    mockReadWebSessionPepper.mockRejectedValueOnce(new Error('pepper lookup failed'));
    await expect(resolveGitForgeGrantSession(H, USER)).resolves.toEqual({ kind: 'unavailable' });
  });

  it('denies a stale session binding and maps a failed mint by status', async () => {
    mockIsBrowserSessionBindingCurrent.mockReturnValueOnce(false);
    await expect(resolveGitForgeGrantSession(H, USER)).resolves.toEqual({ kind: 'denied' });

    mockCreateWorkflowGrant.mockResolvedValueOnce({ kind: 'failed', httpStatus: 403 });
    const denied = await resolveGitForgeGrantSession(H, USER);
    if (denied.kind !== 'ok') throw new Error('expected a usable session');
    await expect(denied.createGrant({ scopes: [SCOPE] })).resolves.toEqual({ kind: 'denied' });

    mockCreateWorkflowGrant.mockResolvedValueOnce({ kind: 'failed', httpStatus: 503 });
    const unavailable = await resolveGitForgeGrantSession(H, USER);
    if (unavailable.kind !== 'ok') throw new Error('expected a usable session');
    await expect(unavailable.createGrant({ scopes: [SCOPE] })).resolves.toEqual({
      kind: 'unavailable',
    });
  });

  it('keeps createGitForgeGrant behavior for existing callers', async () => {
    await expect(createGitForgeGrant(H, USER, { scopes: [SCOPE], org: ORG })).resolves.toEqual({
      kind: 'created',
      grantId: 'grant-1',
    });
  });
});
