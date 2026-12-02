import { NextRequest } from 'next/server';
import { createHash } from 'node:crypto';
import {
  browserSessionSetup,
  startBrowserSignIn,
  type BrowserSessionSetup,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  createBrowserBinding,
  readBrowserAuthority,
  recoverBrowserAuthority,
  storeBrowserContinuation,
  type BrowserAuthority,
  type BrowserAuthorityRead,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { POST } from './route';
import { GET as start } from '../start/route';

jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session'),
  browserSessionSetup: jest.fn(),
  startBrowserSignIn: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/web-browser-authority'),
  createBrowserBinding: jest.fn(),
  readBrowserAuthority: jest.fn(),
  recoverBrowserAuthority: jest.fn(),
  storeBrowserContinuation: jest.fn(),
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
  generation: 'c405fe87-50b1-4532-b065-a496d7c8d57a',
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
  process.env.UTS_BROWSER_SESSION_COHORT = 'off';
  jest
    .mocked(browserSessionSetup)
    .mockImplementation((_runtime, _fetch, mode) => (mode === 'existing' ? serving : null));
});

afterEach(() => {
  delete process.env.UTS_BROWSER_SESSION_COHORT;
  expect(createBrowserBinding).not.toHaveBeenCalled();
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
  expect(recoverBrowserAuthority).not.toHaveBeenCalled();
});

test.each(['', legacy])('issuance off: no binding marker returns 404 (%j)', async cookie => {
  const response = await bind({ origin, cookie });
  expect(response.status).toBe(404);
  expect(response.headers.getSetCookie()).toEqual([]);
  expect(browserSessionSetup).toHaveBeenCalledTimes(1);
  expect(readBrowserAuthority).not.toHaveBeenCalled();
  expect(recoverBrowserAuthority).not.toHaveBeenCalled();
});

test.each<HeadersInit>([
  { origin: 'https://elsewhere.example.test', cookie: scoped },
  { origin, cookie: scoped, authorization: 'Bearer synthetic' },
])('issuance off: refuses a foreign origin or bearer before reading authority', async headers => {
  const response = await bind(headers);
  expect(response.status).toBe(403);
  expect(response.headers.getSetCookie()).toEqual([]);
  expect(readBrowserAuthority).not.toHaveBeenCalled();
  expect(recoverBrowserAuthority).not.toHaveBeenCalled();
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
    expect(recoverBrowserAuthority).not.toHaveBeenCalled();
  }
);

test.each([true, false])(
  'issuance on: only a winning recovery returns observed cookie clears (%s)',
  async won => {
    jest.mocked(browserSessionSetup).mockReturnValue(serving);
    const selected = { kind: 'recoverable', authority: live, retirement: 'expired' } as const;
    jest.mocked(readBrowserAuthority).mockResolvedValue(selected);
    const scopedName = `__Host-kilo-web-authority-${live.generation}`;
    const header = `${scoped}; ${scopedName}=original`;
    const clear = `${scopedName}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure`;
    jest
      .mocked(recoverBrowserAuthority)
      .mockResolvedValue(won ? { authority: ended, setCookies: [clear] } : undefined);
    const response = await bind({ origin, cookie: header });
    expect(response.status).toBe(won ? 204 : 503);
    expect(response.headers.getSetCookie()).toEqual(won ? [clear] : []);
    expect(recoverBrowserAuthority).toHaveBeenCalledWith(selected, header, true);
  }
);

test.each(['saved', 'store failed', 'malformed redirect', 'generator threw', 'lost CAS'] as const)(
  'same-origin UTS start settles committed recovery without issuing on failure: %s',
  async stage => {
    jest.mocked(browserSessionSetup).mockReturnValue(serving);
    const selected = { kind: 'recoverable', authority: live, retirement: 'expired' } as const;
    jest.mocked(readBrowserAuthority).mockResolvedValue(selected);
    const scopedName = `__Host-kilo-web-authority-${live.generation}`;
    const header = `${scoped}; ${scopedName}=original`;
    const clear = `${scopedName}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure`;
    const successor = { ...ended, generation: 'efecc73d-6890-4912-bfff-00d0fc8cdddf' };
    jest
      .mocked(recoverBrowserAuthority)
      .mockResolvedValue(
        stage === 'lost CAS' ? undefined : { authority: successor, setCookies: [clear] }
      );
    const location = 'https://issuer.example.test/authorize?state=synthetic-state';
    const transaction = '__Host-kilo-web-tx-synthetic=proof';
    jest.mocked(startBrowserSignIn).mockReturnValue({
      location: stage === 'malformed redirect' ? 'https://[' : location,
      setCookie: transaction,
    });
    if (stage === 'generator threw') {
      jest.mocked(startBrowserSignIn).mockImplementation(() => {
        throw new Error('synthetic generator failure');
      });
    }
    if (stage === 'store failed') {
      jest
        .mocked(storeBrowserContinuation)
        .mockRejectedValue(new Error('synthetic persistence failure'));
    } else {
      jest.mocked(storeBrowserContinuation).mockResolvedValue(undefined);
    }
    const response = await start(
      new NextRequest(`${origin}/api/auth/uts/start`, {
        headers: { 'sec-fetch-site': 'same-origin', cookie: header },
      })
    );
    expect(response.status).toBe(stage === 'saved' ? 303 : 503);
    expect(response.headers.getSetCookie()).toEqual(
      stage === 'saved' ? [transaction, clear] : stage === 'lost CAS' ? [] : [clear]
    );
    if (stage === 'saved' || stage === 'store failed') {
      expect(storeBrowserContinuation).toHaveBeenCalledWith(
        'synthetic-state',
        successor,
        { kind: 'uts_start' },
        600
      );
    } else {
      expect(storeBrowserContinuation).not.toHaveBeenCalled();
    }
    if (stage === 'lost CAS') expect(startBrowserSignIn).not.toHaveBeenCalled();

    if (stage === 'store failed') {
      const laterName = '__Host-kilo-web-authority-c8f8867f-0e74-4ab8-8406-7dba15a28f50';
      const issued = new Response(null, {
        headers: { 'set-cookie': `${laterName}=new; Path=/; Secure` },
      });
      for (const order of [
        [response, issued],
        [issued, response],
      ]) {
        const jar = new Map([
          [scopedName, 'original'],
          [legacy.split('=')[0], 'older-unscoped'],
        ]);
        for (const reply of order) {
          for (const cookie of reply.headers.getSetCookie()) {
            const [name, value] = cookie.split(';')[0].split('=');
            if (cookie.includes('Max-Age=0')) jar.delete(name);
            else jar.set(name, value);
          }
        }
        expect(jar.get(laterName)).toBe('new');
        expect(jar.has(scopedName)).toBe(false);
        expect(jar.get(legacy.split('=')[0])).toBe('older-unscoped');
      }
    }
  }
);

test.each([true, false])(
  'UTS start re-clears the same old cookie after a lost recovery reply (saving=%s)',
  async saved => {
    jest.mocked(browserSessionSetup).mockReturnValue(serving);
    const oldName = `__Host-kilo-web-authority-${live.generation}`;
    const cookie = `${scoped}; ${oldName}=old`;
    const clear = `${oldName}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure`;
    const original = { kind: 'recoverable', authority: live, retirement: 'expired' } as const;
    jest
      .mocked(readBrowserAuthority)
      .mockResolvedValueOnce(original)
      .mockResolvedValueOnce({ kind: 'ended', authority: ended });
    jest
      .mocked(recoverBrowserAuthority)
      .mockResolvedValueOnce({ authority: ended, setCookies: [clear] });
    const transaction = '__Host-kilo-web-tx-synthetic=proof';
    jest.mocked(startBrowserSignIn).mockReturnValue({
      location: 'https://issuer.example.test/authorize?state=synthetic-state',
      setCookie: transaction,
    });
    jest.mocked(storeBrowserContinuation).mockRejectedValueOnce(new Error('lost first handoff'));
    if (saved) jest.mocked(storeBrowserContinuation).mockResolvedValueOnce(undefined);
    else
      jest
        .mocked(storeBrowserContinuation)
        .mockRejectedValueOnce(new Error('retry handoff failed'));
    const request = () =>
      new NextRequest(`${origin}/api/auth/uts/start`, {
        headers: { 'sec-fetch-site': 'same-origin', cookie },
      });
    const lost = await start(request());
    expect(lost.status).toBe(503);
    expect(lost.headers.getSetCookie()).toEqual([clear]);
    const repeated = await start(request());
    expect(repeated.status).toBe(saved ? 303 : 503);
    expect(repeated.headers.getSetCookie()).toEqual(saved ? [transaction, clear] : [clear]);
    expect(jest.mocked(readBrowserAuthority).mock.calls).toEqual([
      [cookie, true],
      [cookie, true],
    ]);
    expect(recoverBrowserAuthority).toHaveBeenCalledTimes(1);
  }
);

test.each([true, false])(
  'binding expires only stale observed names on current authority (issuance=%s)',
  async issuance => {
    if (issuance) jest.mocked(browserSessionSetup).mockReturnValue(serving);
    const old = '__Host-kilo-web-authority-ea6e3457-0adf-4a95-8112-fcfd35472b12';
    const current = `__Host-kilo-web-authority-${live.generation}`;
    jest
      .mocked(readBrowserAuthority)
      .mockResolvedValue({ kind: 'current', authority: live, credential: 'current' });
    const response = await bind({ origin, cookie: `${scoped}; ${old}=old; ${current}=current` });
    expect(response.status).toBe(issuance ? 204 : 409);
    expect(response.headers.getSetCookie()).toEqual([
      `${old}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure`,
    ]);
    expect(readBrowserAuthority).toHaveBeenCalledTimes(1);
    expect(recoverBrowserAuthority).not.toHaveBeenCalled();
  }
);
