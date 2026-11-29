import { createHash } from 'node:crypto';
import {
  browserSessionSetup,
  type BrowserSessionSetup,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  createBrowserBinding,
  readBrowserAuthority,
  recoverBrowserAuthority,
  type BrowserAuthority,
  type BrowserAuthorityRead,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { POST } from './route';

jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session'),
  browserSessionSetup: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/web-browser-authority'),
  createBrowserBinding: jest.fn(),
  readBrowserAuthority: jest.fn(),
  recoverBrowserAuthority: jest.fn(),
}));

const origin = 'https://app.example.test';
const serving = { appOrigin: origin, environment: 'staging' } as BrowserSessionSetup;
const binding = 'b'.repeat(43);
const bindingHash = createHash('sha256').update(binding).digest('hex');
const legacy = 'next-auth.session-token=older-unscoped';
const scoped = `__Host-kilo-web-binding-${bindingHash}=${binding}; ${legacy}`;
const ended: BrowserAuthority = {
  binding_hash: bindingHash,
  generation: '08da171e-c889-481e-8799-a37f55f27dd3',
  state: 'ended',
  family: null,
  user_id: null,
  credential_hash: null,
  expires_at: '2099-01-01T00:00:00Z',
  binding_expires_at: '2099-01-01T00:00:00Z',
  reservation_hash: null,
  reservation_action: null,
  reservation_rotated: false,
  reservation_expires_at: null,
  last_end_hash: null,
};
const live: BrowserAuthority = {
  ...ended,
  state: 'live',
  family: 'uts',
  user_id: 'synthetic-subject',
  credential_hash: 'synthetic-digest',
};

function bind(headers: HeadersInit) {
  return POST(new Request(`${origin}/api/auth/uts/binding`, { method: 'POST', headers }));
}

beforeEach(() => {
  jest.resetAllMocks();
  jest
    .mocked(browserSessionSetup)
    .mockImplementation((_runtime, _fetch, mode) => (mode === 'existing' ? serving : null));
});

afterEach(() => {
  expect(createBrowserBinding).not.toHaveBeenCalled();
  expect(recoverBrowserAuthority).not.toHaveBeenCalled();
});

test('issuance off: accepts the original same-origin ended binding without setting cookies', async () => {
  jest.mocked(readBrowserAuthority).mockResolvedValue({ kind: 'ended', authority: ended });
  const response = await bind({ origin, cookie: scoped });
  expect(response.status).toBe(204);
  expect(response.headers.getSetCookie()).toEqual([]);
  expect(response.headers.get('location')).toBeNull();
  expect(readBrowserAuthority).toHaveBeenCalledTimes(1);
  expect(readBrowserAuthority).toHaveBeenCalledWith(scoped, true);
  expect(browserSessionSetup).toHaveBeenNthCalledWith(2, undefined, undefined, 'existing');
});

test.each(['', legacy])('issuance off: no binding marker returns 404 (%j)', async cookie => {
  const response = await bind({ origin, cookie });
  expect(response.status).toBe(404);
  expect(response.headers.getSetCookie()).toEqual([]);
  expect(browserSessionSetup).toHaveBeenCalledTimes(1);
  expect(readBrowserAuthority).not.toHaveBeenCalled();
});

test.each<HeadersInit>([
  { origin: 'https://elsewhere.example.test', cookie: scoped },
  { origin, cookie: scoped, authorization: 'Bearer synthetic' },
])('issuance off: refuses a foreign origin or bearer before reading authority', async headers => {
  const response = await bind(headers);
  expect(response.status).toBe(403);
  expect(response.headers.getSetCookie()).toEqual([]);
  expect(readBrowserAuthority).not.toHaveBeenCalled();
});

test.each<{ selected: BrowserAuthorityRead; status: number }>([
  { selected: { kind: 'current', authority: live, credential: 'synthetic' }, status: 409 },
  { selected: { kind: 'missing_credential', authority: live }, status: 409 },
  { selected: { kind: 'recoverable', authority: live, retirement: 'expired' }, status: 409 },
  { selected: { kind: 'unavailable' }, status: 503 },
])(
  'issuance off: non-ended authority returns $status without renewal or fallback',
  async ({ selected, status }) => {
    jest.mocked(readBrowserAuthority).mockResolvedValue(selected);
    const response = await bind({ origin, cookie: scoped });
    expect(response.status).toBe(status);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(response.headers.get('location')).toBeNull();
    expect(readBrowserAuthority).toHaveBeenCalledTimes(1);
  }
);
