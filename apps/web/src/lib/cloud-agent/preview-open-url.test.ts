import type * as UtsContracts from '@kilocode/uts-contracts';
import type {
  BrowserAuthority,
  BrowserAuthorityRead,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';

const mockReadAuthority = jest.fn();
const mockSetup = jest.fn();
const mockCredentialIssuance = jest.fn();
const mockMintTicket = jest.fn();

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/config.server'),
  NEXTAUTH_URL: 'http://localhost:3000',
}));
let mockWorkerUrl = 'wss://worker.example.test';
jest.mock('@kilocode/web-shared/lib/dotenvx', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/dotenvx'),
  getEnvVariable: (name: string) =>
    name === 'NEXT_PUBLIC_CLOUD_AGENT_NEXT_WS_URL' ? mockWorkerUrl : '',
}));
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ db: {} }));
jest.mock('next/headers', () => ({
  headers: jest.fn(async () => new Headers({ cookie: 'synthetic-cookie' })),
}));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromSessionForCredentialIssuance: (...args: unknown[]) => mockCredentialIssuance(...args),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session'),
  existingBrowserSessionSetup: (...args: unknown[]) => mockSetup(...args),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/web-browser-authority'),
  readBrowserAuthority: (...args: unknown[]) => mockReadAuthority(...args),
}));

import { buildPreviewOpenUrl, issuePreviewOpen } from './preview-open-url';

const USER = 'synthetic-user';
const HANDLE = 'A'.repeat(43);
const WORKTREE = 'worktree_84e4feae-4ad1-417d-8174-d733b7452a2f' as const;
const TICKET = 'T'.repeat(43);
const AUTHORITY = {
  family: 'uts',
  user_id: USER,
  generation: '00000000-0000-4000-8000-000000000001',
  reservation_hash: null,
  reservation_action: null,
  reservation_expires_at: null,
  reservation_rotated: false,
} as unknown as BrowserAuthority;
const current: BrowserAuthorityRead = {
  kind: 'current',
  authority: AUTHORITY,
  credential: `${HANDLE}.none`,
};
const auth = {
  user: { id: USER },
  browserSessionFamily: 'uts',
  webSessionPepper: null,
  utsBrowserSession: {
    handle: HANDLE,
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    generation: AUTHORITY.generation,
    reservationLive: false,
    sso: null,
  },
};
const entry = { userId: USER, worktreeId: WORKTREE, port: 3000 };

beforeEach(() => {
  jest.clearAllMocks();
  mockWorkerUrl = 'wss://worker.example.test';
  mockCredentialIssuance.mockResolvedValue(auth);
  mockSetup.mockReturnValue({
    environment: 'development',
    issuer: 'http://localhost:8800',
    client: { mintAccountTicket: mockMintTicket },
  });
  mockReadAuthority.mockResolvedValue(current);
  mockMintTicket.mockResolvedValue({ kind: 'ok', value: { ticket: TICKET, expires_in: 60 } });
});

it('issues the ticket from a live primary authority naming the same handle', async () => {
  const result = await issuePreviewOpen(entry);

  expect(mockReadAuthority).toHaveBeenCalledWith('synthetic-cookie', false);
  expect(mockMintTicket).toHaveBeenCalledWith(
    HANDLE,
    expect.objectContaining({
      scope: 'cloud-agent-next:preview',
      purpose: 'preview',
      resource: 'cloud-agent-preview',
      resource_id: `preview/${WORKTREE}/3000`,
    })
  );
  expect(result.url).toContain('https://worker.example.test/preview/open');
  expect(result.url).toContain(`ticket=${TICKET}`);
  expect(result.url).toContain(`target=${WORKTREE}`);
});

it('encodes the requested path on the open hop', async () => {
  const result = await issuePreviewOpen(entry, '/app page?q=a&b=c#top');

  const url = new URL(result.url);
  expect(url.pathname).toBe('/preview/open');
  expect(url.searchParams.get('path')).toBe('/app page?q=a&b=c#top');
});

it('keeps a ws worker origin and its port on the open hop', () => {
  mockWorkerUrl = 'ws://worker.example.test:8794';

  const url = new URL(buildPreviewOpenUrl(TICKET, '/app page?q=a&b=c#top'));
  expect(url.origin).toBe('http://worker.example.test:8794');
  expect(url.pathname).toBe('/preview/open');
  expect(url.searchParams.get('ticket')).toBe(TICKET);
  expect(url.searchParams.get('path')).toBe('/app page?q=a&b=c#top');
});

it('derives the open hop path and ticket audience from the shared preview contract', async () => {
  await jest.isolateModulesAsync(async () => {
    try {
      const actual = await jest.requireActual<typeof UtsContracts>('@kilocode/uts-contracts');
      jest.doMock('@kilocode/uts-contracts', () => ({
        ...actual,
        UTS_PREVIEW_OPEN_PATH: '/sentinel/open',
        UTS_PREVIEW_TICKET_AUDIENCE: 'sentinel-audience',
      }));
      const fresh = await import('./preview-open-url');

      const openUrl = new URL(fresh.buildPreviewOpenUrl(TICKET));
      expect(openUrl.pathname).toBe('/sentinel/open');

      const result = await fresh.issuePreviewOpen(entry);
      expect(mockMintTicket).toHaveBeenCalledWith(
        HANDLE,
        expect.objectContaining({ resource: 'sentinel-audience' })
      );
      expect(result.url).toContain('https://worker.example.test/sentinel/open');
    } finally {
      jest.dontMock('@kilocode/uts-contracts');
    }
  });
});

it('fails when the Worker URL is unset', () => {
  mockWorkerUrl = '';

  let error: unknown;
  try {
    buildPreviewOpenUrl(TICKET);
  } catch (caught) {
    error = caught;
  }
  expect(error).toMatchObject({
    code: 'PRECONDITION_FAILED',
    message: 'Preview is not configured',
  });
});

it.each([
  ['an ended authority', { kind: 'ended', authority: AUTHORITY }],
  [
    'another account',
    {
      kind: 'current',
      authority: { ...AUTHORITY, user_id: 'someone-else' },
      credential: `${HANDLE}.none`,
    },
  ],
  [
    'a live sign-out reservation',
    {
      kind: 'current',
      authority: {
        ...AUTHORITY,
        reservation_hash: 'reservation',
        reservation_action: 'end',
        reservation_expires_at: new Date(Date.now() + 60_000).toISOString(),
      },
      credential: `${HANDLE}.none`,
    },
  ],
  [
    'another handle',
    { kind: 'current', authority: AUTHORITY, credential: `${'B'.repeat(43)}.none` },
  ],
] as const)('refuses %s before the ticket', async (_name, authority) => {
  mockReadAuthority.mockResolvedValue(authority);

  await expect(issuePreviewOpen(entry)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  expect(mockMintTicket).not.toHaveBeenCalled();
});

it('refuses an expired browser session before the ticket', async () => {
  mockCredentialIssuance.mockResolvedValue({
    ...auth,
    utsBrowserSession: {
      ...auth.utsBrowserSession,
      expiresAt: Math.floor(Date.now() / 1000) - 1,
    },
  });

  await expect(issuePreviewOpen(entry)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  expect(mockMintTicket).not.toHaveBeenCalled();
});

it('refuses a binding another pepper rotated before the ticket', async () => {
  mockCredentialIssuance.mockResolvedValue({ ...auth, webSessionPepper: 'rotated' });

  await expect(issuePreviewOpen(entry)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  expect(mockMintTicket).not.toHaveBeenCalled();
});

it('answers an unreadable authority as unavailable', async () => {
  mockReadAuthority.mockResolvedValue({ kind: 'unavailable' });

  await expect(issuePreviewOpen(entry)).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  expect(mockMintTicket).not.toHaveBeenCalled();
});
