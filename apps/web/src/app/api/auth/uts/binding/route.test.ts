import { NextRequest } from 'next/server';
import { createHash } from 'node:crypto';
import { captureException } from '@sentry/nextjs';
import {
  browserSessionSetup,
  startBrowserSignIn,
  type BrowserSessionSetup,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  getBrowserSessionState,
  getBrowserSessionStateWithAuthority,
} from '@kilocode/web-shared/lib/user/server';
import {
  createBrowserBinding,
  readBrowserAuthority,
  recoverBrowserAuthority,
  type BrowserAuthority,
  type BrowserAuthorityRead,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { checkFirewallRateLimit } from '@/lib/auth/firewall-rate-limit';
import { POST } from './route';
import { GET as start } from '../start/route';

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getBrowserSessionState: jest.fn(),
  getBrowserSessionStateWithAuthority: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => {
  const actual = jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session');
  const setup = jest.fn();
  return {
    ...actual,
    browserSessionSetup: setup,
    existingBrowserSessionSetup: () => setup(undefined, undefined, 'existing'),
    startBrowserSignIn: jest.fn(),
  };
});
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/web-browser-authority'),
  createBrowserBinding: jest.fn(),
  readBrowserAuthority: jest.fn(),
  recoverBrowserAuthority: jest.fn(),
}));
jest.mock('@/lib/auth/firewall-rate-limit', () => ({
  checkFirewallRateLimit: jest.fn(async () => 'allowed'),
}));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

const origin = 'https://app.example.test';
const httpOrigin = 'http://app.example.test';
const serving = { appOrigin: origin, environment: 'development' } as BrowserSessionSetup;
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

function bindFrom(originUrl: string, headers: HeadersInit) {
  return POST(new Request(`${originUrl}/api/auth/uts/binding`, { method: 'POST', headers }));
}

function envWith(overrides: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.VERCEL;
  delete env.VERCEL_ENV;
  delete env.VERCEL_TARGET_ENV;
  delete env.APP_URL_OVERRIDE;
  return { ...env, ...overrides };
}

beforeEach(() => {
  jest.resetAllMocks();
  jest.mocked(checkFirewallRateLimit).mockResolvedValue('allowed');
  jest
    .mocked(getBrowserSessionState)
    .mockResolvedValue({ status: 'signed_out', retirement: 'none' });
  jest
    .mocked(getBrowserSessionStateWithAuthority)
    .mockResolvedValue({ state: { status: 'signed_out', retirement: 'none' } });
  jest
    .mocked(browserSessionSetup)
    .mockImplementation((_runtime, _fetch, mode) => (mode === 'existing' ? serving : null));
});

afterEach(() => {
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

test.each(['saved', 'store failed', 'generator threw', 'lost CAS'] as const)(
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
      state: 'synthetic-state',
      location,
      setCookie: transaction,
    });
    if (stage === 'generator threw') {
      jest.mocked(startBrowserSignIn).mockImplementation(() => {
        throw new Error('synthetic generator failure');
      });
    }
    if (stage === 'store failed') {
      jest
        .mocked(recoverBrowserAuthority)
        .mockRejectedValueOnce(new Error('Synthetic recovery persistence failure'));
    }
    const response = await start(
      new NextRequest(`${origin}/api/auth/uts/start`, {
        headers: { 'sec-fetch-site': 'same-origin', cookie: header },
      })
    );
    expect(response.status).toBe(stage === 'saved' ? 303 : 503);
    expect(response.headers.getSetCookie()).toEqual(stage === 'saved' ? [transaction, clear] : []);
    expect(response.headers.get('location')).toBe(stage === 'saved' ? location : null);

    if (stage === 'saved') {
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
    const recovery = { ...ended, last_end_hash: 'browser-start-recovery' };
    jest
      .mocked(readBrowserAuthority)
      .mockResolvedValueOnce(original)
      .mockResolvedValueOnce({ kind: 'ended', authority: recovery });
    const commit = jest.mocked(recoverBrowserAuthority);
    const committed = { authority: recovery, setCookies: [clear] };
    commit.mockResolvedValueOnce(committed);
    if (saved) commit.mockResolvedValueOnce(committed);
    else commit.mockRejectedValueOnce(new Error('Synthetic recovery persistence failure'));
    const transaction = '__Host-kilo-web-tx-synthetic=proof';
    jest.mocked(startBrowserSignIn).mockReturnValue({
      state: 'synthetic-state',
      location: 'https://issuer.example.test/authorize?state=synthetic-state',
      setCookie: transaction,
    });
    const request = () =>
      new NextRequest(`${origin}/api/auth/uts/start`, {
        headers: { 'sec-fetch-site': 'same-origin', cookie },
      });
    const lost = await start(request());
    expect(lost.status).toBe(303);
    expect(lost.headers.getSetCookie()).toEqual([transaction, clear]);
    const repeated = await start(request());
    expect(repeated.status).toBe(saved ? 303 : 503);
    expect(repeated.headers.getSetCookie()).toEqual(saved ? [transaction, clear] : [clear]);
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

test('binding returns 429 before createBrowserBinding when uts-browser-start is limited', async () => {
  jest.mocked(browserSessionSetup).mockReturnValue(serving);
  jest.mocked(readBrowserAuthority).mockResolvedValue({ kind: 'unbound' });
  jest.mocked(checkFirewallRateLimit).mockResolvedValueOnce('limited');
  const response = await bind({ origin, 'x-vercel-forwarded-for': '203.0.113.10' });
  expect(response.status).toBe(429);
  expect(createBrowserBinding).not.toHaveBeenCalled();
  expect(checkFirewallRateLimit).toHaveBeenCalledWith(
    'uts-browser-start',
    expect.objectContaining({
      source: 'uts_browser_start',
      rateLimitKey: 'uts-browser-start:203.0.113.10',
    })
  );
});

test('binding fails open when uts-browser-start returns unavailable', async () => {
  jest.mocked(browserSessionSetup).mockReturnValue(serving);
  jest.mocked(readBrowserAuthority).mockResolvedValue({ kind: 'unbound' });
  jest.mocked(checkFirewallRateLimit).mockResolvedValueOnce('unavailable');
  jest
    .mocked(createBrowserBinding)
    .mockResolvedValueOnce(
      '__Host-kilo-web-binding-new=val; Path=/; HttpOnly; SameSite=Lax; Secure'
    );
  const response = await bind({ origin });
  expect(response.status).toBe(204);
  expect(createBrowserBinding).toHaveBeenCalledTimes(1);
  jest.mocked(createBrowserBinding).mockClear();
});

const productionRuntimes = [{ NODE_ENV: 'production' }, { NODE_ENV: 'test', VERCEL: '1' }] as const;

test.each(productionRuntimes)(
  'production runtime derives secure authority for an HTTP setup origin on binding reads and expired cookies (%j)',
  async runtime => {
    const setup = { appOrigin: httpOrigin, environment: 'production' } as BrowserSessionSetup;
    const old = '__Host-kilo-web-authority-00000000-0000-4000-8000-000000000001';
    const current = `__Host-kilo-web-authority-${live.generation}`;
    const cookie = `${scoped}; ${old}=old; ${current}=current`;
    jest.mocked(browserSessionSetup).mockReturnValue(setup);
    jest.mocked(readBrowserAuthority).mockResolvedValue({
      kind: 'current',
      authority: live,
      credential: 'synthetic',
    });
    const replaced = jest.replaceProperty(process, 'env', envWith(runtime));
    try {
      const response = await bindFrom(httpOrigin, { origin: httpOrigin, cookie });
      expect(response.status).toBe(204);
      expect(response.headers.getSetCookie()).toEqual([
        `${old}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure`,
      ]);
      expect(readBrowserAuthority).toHaveBeenCalledWith(cookie, true);
    } finally {
      replaced.restore();
    }
  }
);

test.each(productionRuntimes)(
  'production runtime derives secure browser binding for an HTTP setup origin (%j)',
  async runtime => {
    const setup = { appOrigin: httpOrigin, environment: 'production' } as BrowserSessionSetup;
    const created =
      '__Host-kilo-web-binding-new=val; Path=/; Max-Age=600; HttpOnly; SameSite=Lax; Secure';
    jest.mocked(browserSessionSetup).mockReturnValue(setup);
    jest.mocked(readBrowserAuthority).mockResolvedValue({ kind: 'unbound' });
    jest.mocked(createBrowserBinding).mockResolvedValueOnce(created);
    const replaced = jest.replaceProperty(process, 'env', envWith(runtime));
    try {
      const response = await bindFrom(httpOrigin, { origin: httpOrigin });
      expect(response.status).toBe(204);
      expect(readBrowserAuthority).toHaveBeenCalledWith(null, true);
      expect(createBrowserBinding).toHaveBeenCalledWith(true);
      expect(response.headers.getSetCookie()).toEqual([created]);
    } finally {
      replaced.restore();
      jest.mocked(createBrowserBinding).mockClear();
    }
  }
);

test('non-production runtime derives non-secure authority for an HTTP setup origin', async () => {
  const setup = { appOrigin: httpOrigin, environment: 'production' } as BrowserSessionSetup;
  const created = 'kilo-web-binding-new=val; Path=/; Max-Age=600; HttpOnly; SameSite=Lax';
  jest.mocked(browserSessionSetup).mockReturnValue(setup);
  jest.mocked(readBrowserAuthority).mockResolvedValue({ kind: 'unbound' });
  jest.mocked(createBrowserBinding).mockResolvedValueOnce(created);
  const replaced = jest.replaceProperty(process, 'env', envWith({ NODE_ENV: 'test' }));
  try {
    const response = await bindFrom(httpOrigin, { origin: httpOrigin });
    expect(response.status).toBe(204);
    expect(readBrowserAuthority).toHaveBeenCalledWith(null, false);
    expect(createBrowserBinding).toHaveBeenCalledWith(false);
    expect(response.headers.getSetCookie()).toEqual([created]);
  } finally {
    replaced.restore();
    jest.mocked(createBrowserBinding).mockClear();
  }
});

function errorEvents(spy: jest.SpyInstance): Array<Record<string, unknown>> {
  return spy.mock.calls.flatMap(call => {
    try {
      const parsed = JSON.parse(String(call[0]));
      return parsed?.event === 'uts.binding.error' ? [parsed] : [];
    } catch {
      return [];
    }
  });
}

test.each([
  [
    'read_authority',
    () => jest.mocked(readBrowserAuthority).mockRejectedValue(new Error('read secret')),
  ],
  [
    'recover_authority',
    () => {
      jest.mocked(browserSessionSetup).mockReturnValue(serving);
      jest
        .mocked(readBrowserAuthority)
        .mockResolvedValue({ kind: 'recoverable', authority: live, retirement: 'expired' });
      jest.mocked(recoverBrowserAuthority).mockRejectedValue(new Error('recovery secret'));
    },
  ],
  [
    'rate_limit',
    () => {
      jest.mocked(browserSessionSetup).mockReturnValue(serving);
      jest.mocked(readBrowserAuthority).mockResolvedValue({ kind: 'unbound' });
      jest.mocked(checkFirewallRateLimit).mockRejectedValueOnce(new Error('rate limit secret'));
    },
  ],
])(
  'unexpected %s failure returns 503 and reports bounded error attribution',
  async (operation, arrange) => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      arrange();
      const response = await bind({ origin, cookie: scoped });
      expect(response.status).toBe(503);
      const events = errorEvents(errorSpy);
      expect(events).toHaveLength(1);
      expect(events[0]).toEqual({
        event: 'uts.binding.error',
        route: '/api/auth/uts/binding',
        operation,
        errorName: 'Error',
      });
      const logged = errorSpy.mock.calls.map(call => String(call[0])).join('\n');
      expect(logged).not.toContain('secret');
      expect(logged).not.toContain('b'.repeat(43));
      expect(captureException).toHaveBeenCalledTimes(1);
      const [reportedError, options] = jest.mocked(captureException).mock.calls[0] as [
        Error,
        { tags: Record<string, string> },
      ];
      expect(reportedError).toBeInstanceOf(Error);
      expect(reportedError.message).toBe('UTS browser binding request failed');
      expect(reportedError.name).toBe('Error');
      expect(reportedError.cause).toBeUndefined();
      expect(options).toEqual({
        tags: {
          route: '/api/auth/uts/binding',
          operation,
          errorName: 'Error',
        },
      });
    } finally {
      errorSpy.mockRestore();
    }
  }
);

test('create_binding failure reports PostgreSQL SQLSTATE without leaking error message or cookies', async () => {
  const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  const failure = Object.assign(new Error('database secret failure'), {
    cause: { code: '23505' },
  });
  try {
    jest.mocked(browserSessionSetup).mockReturnValue(serving);
    jest.mocked(readBrowserAuthority).mockResolvedValue({ kind: 'unbound' });
    jest.mocked(createBrowserBinding).mockRejectedValueOnce(failure);
    const response = await bind({ origin, cookie: scoped });
    expect(response.status).toBe(503);
    const events = errorEvents(errorSpy);
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      event: 'uts.binding.error',
      route: '/api/auth/uts/binding',
      operation: 'create_binding',
      errorName: 'Error',
      errorCode: '23505',
    });
    const logged = errorSpy.mock.calls.map(call => String(call[0])).join('\n');
    expect(logged).not.toContain('database secret failure');
    expect(logged).not.toContain('b'.repeat(43));
    const [reportedError, options] = jest.mocked(captureException).mock.calls[0] as [
      Error,
      { tags: Record<string, string> },
    ];
    expect(reportedError).not.toBe(failure);
    expect(reportedError.message).toBe('UTS browser binding request failed');
    expect(reportedError.name).toBe('Error');
    expect(reportedError.cause).toBeUndefined();
    expect(options).toEqual({
      tags: {
        route: '/api/auth/uts/binding',
        operation: 'create_binding',
        errorName: 'Error',
        errorCode: '23505',
      },
    });
  } finally {
    errorSpy.mockRestore();
    jest.mocked(createBrowserBinding).mockClear();
  }
});

test.each([
  ['a non-Error throw', 'sensitive string throw', 'NonError'],
  [
    'a malformed error name',
    Object.assign(new Error('secret message'), { name: 'bad name secret=value' }),
    'Error',
  ],
])('reports %s with a bounded error name', async (_label, thrown, expectedName) => {
  const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    jest.mocked(readBrowserAuthority).mockRejectedValue(thrown);
    const response = await bind({ origin, cookie: scoped });
    expect(response.status).toBe(503);
    const events = errorEvents(errorSpy);
    expect(events).toHaveLength(1);
    expect(events[0]?.errorName).toBe(expectedName);
    const [reportedError, options] = jest.mocked(captureException).mock.calls[0] as [
      Error,
      { tags: Record<string, string> },
    ];
    expect(reportedError).not.toBe(thrown);
    expect(reportedError.message).toBe('UTS browser binding request failed');
    expect(reportedError.name).toBe(expectedName);
    expect(reportedError.cause).toBeUndefined();
    expect(options).toEqual({
      tags: {
        route: '/api/auth/uts/binding',
        operation: 'read_authority',
        errorName: expectedName,
      },
    });
  } finally {
    errorSpy.mockRestore();
  }
});

test('canary binding and proof markers in thrown errors never reach console.error or captureException', async () => {
  const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  const bindingCanary = 'CANARY_BINDING_MARKER_7f3a';
  const proofCanary = 'CANARY_PROOF_MARKER_2b9c';
  const marker = `${bindingCanary}:${proofCanary}`;
  const thrown = Object.assign(new Error(`message ${marker}`), {
    name: 'Error',
    cause: new Error(`cause ${marker}`),
    stack: `Error: ${marker}\n    at canary (${marker}:1:1)`,
    extra: marker,
  });
  try {
    jest.mocked(readBrowserAuthority).mockRejectedValueOnce(thrown);
    expect((await bind({ origin, cookie: scoped })).status).toBe(503);

    jest.mocked(readBrowserAuthority).mockRejectedValueOnce(marker);
    expect((await bind({ origin, cookie: scoped })).status).toBe(503);

    const logged = errorSpy.mock.calls.map(call => String(call[0])).join('\n');
    expect(logged).not.toContain(bindingCanary);
    expect(logged).not.toContain(proofCanary);

    const captured = jest.mocked(captureException).mock.calls;
    expect(captured).toHaveLength(2);
    for (const [reportedError, options] of captured as Array<
      [Error, { tags: Record<string, string> }]
    >) {
      expect(reportedError.message).toBe('UTS browser binding request failed');
      expect(reportedError.message).not.toContain(bindingCanary);
      expect(reportedError.message).not.toContain(proofCanary);
      expect(reportedError.stack ?? '').not.toContain(bindingCanary);
      expect(reportedError.stack ?? '').not.toContain(proofCanary);
      expect(reportedError.cause).toBeUndefined();
      expect(JSON.stringify(options)).not.toContain(bindingCanary);
      expect(JSON.stringify(options)).not.toContain(proofCanary);
      expect(Object.getOwnPropertyNames(reportedError).sort()).toEqual([
        'message',
        'name',
        'stack',
      ]);
    }
  } finally {
    errorSpy.mockRestore();
  }
});

test('expected unavailable and lost-CAS 503 outcomes are not reported as unexpected errors', async () => {
  const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    jest.mocked(browserSessionSetup).mockReturnValue(serving);
    jest.mocked(readBrowserAuthority).mockResolvedValueOnce({ kind: 'unavailable' });
    expect((await bind({ origin, cookie: scoped })).status).toBe(503);

    jest
      .mocked(readBrowserAuthority)
      .mockResolvedValueOnce({ kind: 'recoverable', authority: live, retirement: 'expired' });
    jest.mocked(recoverBrowserAuthority).mockResolvedValueOnce(undefined);
    expect((await bind({ origin, cookie: scoped })).status).toBe(503);

    expect(errorEvents(errorSpy)).toEqual([]);
    expect(captureException).not.toHaveBeenCalled();
  } finally {
    errorSpy.mockRestore();
  }
});

test.each(productionRuntimes)(
  'production runtime derives secure authority when starting and recovering with an HTTP setup origin (%j)',
  async runtime => {
    const setup = { appOrigin: httpOrigin, environment: 'production' } as BrowserSessionSetup;
    const selected = { kind: 'recoverable', authority: live, retirement: 'expired' } as const;
    const header = `${scoped}; __Host-kilo-web-authority-${live.generation}=original`;
    const clear = `__Host-kilo-web-authority-${live.generation}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure`;
    const transaction = '__Host-kilo-web-tx-synthetic=proof';
    jest.mocked(browserSessionSetup).mockReturnValue(setup);
    jest.mocked(readBrowserAuthority).mockResolvedValue(selected);
    jest
      .mocked(recoverBrowserAuthority)
      .mockResolvedValue({ authority: ended, setCookies: [clear] });
    jest.mocked(startBrowserSignIn).mockReturnValue({
      state: 'synthetic-state',
      location: 'https://issuer.example.test/authorize?state=synthetic-state',
      setCookie: transaction,
    });
    const replaced = jest.replaceProperty(process, 'env', envWith(runtime));
    try {
      const response = await start(
        new NextRequest(`${httpOrigin}/api/auth/uts/start`, {
          headers: { 'sec-fetch-site': 'same-origin', cookie: header },
        })
      );
      expect(response.status).toBe(303);
      expect(response.headers.getSetCookie()).toEqual([transaction, clear]);
      expect(readBrowserAuthority).toHaveBeenCalledWith(header, true);
      expect(recoverBrowserAuthority).toHaveBeenCalledWith(
        selected,
        header,
        true,
        'synthetic-state'
      );
    } finally {
      replaced.restore();
    }
  }
);
