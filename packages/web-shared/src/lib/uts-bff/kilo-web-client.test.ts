import { KILO_CHAT_USE_SCOPE, UTS_PATS_MANAGE_SCOPE } from '@kilocode/uts-contracts';
import { jwtVerify } from 'jose';
import type * as KeyModule from './kilo-web-key';
import { createKiloWebClient, USER_DATA_EXPORT_DOWNLOAD_SCOPE } from './kilo-web-client';

const mockSignClientAssertion = jest.fn<Promise<string>, unknown[]>(async () => 'test-assertion');
jest.mock('./kilo-web-key', () => ({
  ...jest.requireActual<Record<string, unknown>>('./kilo-web-key'),
  signClientAssertion: (...args: unknown[]) => mockSignClientAssertion(...args),
}));

const HANDLE = 'A'.repeat(43);
const PRODUCTION_ISSUER = 'https://uts.kiloapps.io';

async function signingKey() {
  const { privateKey } = await crypto.subtle.generateKey({ name: 'Ed25519' }, false, ['sign']);
  return { status: 'ready' as const, key: { kid: 'test-kid', privateKey } };
}

function clientWith(environment: 'production' | 'development' | 'staging', fetchImpl: jest.Mock) {
  return createKiloWebClient({
    environment,
    issuer: PRODUCTION_ISSUER,
    signingKey,
    fetch: fetchImpl as unknown as typeof fetch,
  });
}

function answer(scope: string) {
  return Response.json(
    {
      access_token: 'minted-token',
      token_type: 'Bearer',
      expires_in: 600,
      session_deadline: 2_000_000_000,
      scope,
    },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}

it('signs the exact local grant endpoint and preserves both fixed work scopes', async () => {
  const { signClientAssertion } = jest.requireActual<typeof KeyModule>('./kilo-web-key');
  mockSignClientAssertion.mockImplementationOnce((...args) =>
    Reflect.apply(signClientAssertion, undefined, args)
  );
  const issuer = 'http://127.0.0.1:9417';
  const target = 'security-config:7bf2d16d-3d8e-4e31-b0a2-7483db33d1e1';
  const org = '2b08af10-b705-4a89-8b05-2f423b497ab5';
  const grant = '414c4c0a-f89f-4e37-b545-3ef644a4d144';
  const { privateKey, publicKey } = await crypto.subtle.generateKey({ name: 'Ed25519' }, false, [
    'sign',
    'verify',
  ]);
  const scopes = [
    'cloud-agent-next:security-analysis.control',
    'kilo-gateway:security-analysis.inference',
  ] as const;
  const endpoint = `${issuer}/account/workflow-grants`;
  const client = createKiloWebClient({
    issuer,
    environment: 'development',
    signingKey: async () => ({ status: 'ready', key: { kid: 'fixture', privateKey } }),
    fetch: async (url, init) => {
      expect(url).toBe(endpoint);
      expect(init?.redirect).toBe('manual');
      const body = init?.body;
      if (!(body instanceof URLSearchParams)) throw new Error('Expected an OAuth form');
      expect(body.getAll('scope')).toEqual(scopes);
      expect(body.get('session_handle')).toBe(HANDLE);
      expect(body.get('org')).toBe(org);
      expect(body.get('target')).toBe(target);
      expect(body.get('purpose')).toBe('security-auto-analysis');
      const assertion = body.get('client_assertion');
      if (!assertion) throw new Error('Missing client assertion');
      await jwtVerify(assertion, publicKey, {
        audience: endpoint,
        issuer: 'kilo-web',
        subject: 'kilo-web',
      });
      return Response.json({ grant_id: grant }, { headers: { 'Cache-Control': 'no-store' } });
    },
  });
  await expect(
    client.createWorkflowGrant(HANDLE, {
      purpose: 'security-auto-analysis',
      scopes: [...scopes],
      target,
      org,
    })
  ).resolves.toEqual({ kind: 'ok', value: grant });
});

it('names the canonical Kilo Chat origin for its one chat target in production', async () => {
  let sent: URLSearchParams | undefined;
  const fetchImpl = jest.fn(async (_url: string, init: RequestInit) => {
    sent = init.body instanceof URLSearchParams ? init.body : undefined;
    return answer(KILO_CHAT_USE_SCOPE);
  });

  const outcome = await clientWith('production', fetchImpl).mintAccountToken(HANDLE, {
    scope: KILO_CHAT_USE_SCOPE,
  });
  expect(outcome).toEqual({ kind: 'ok', value: 'minted-token' });
  expect(sent?.get('scope')).toBe(KILO_CHAT_USE_SCOPE);
  expect(sent?.get('include_session_deadline')).toBe('true');
  expect(sent?.get('resource')).toBe('https://chat.kiloapps.io');
});

it('returns the session deadline next to a minted account token', async () => {
  let sent: URLSearchParams | undefined;
  const fetchImpl = jest.fn(async (_url: string, init: RequestInit) => {
    sent = init.body instanceof URLSearchParams ? init.body : undefined;
    return answer(KILO_CHAT_USE_SCOPE);
  });

  const outcome = await clientWith('production', fetchImpl).mintAccountTokenWithDeadline(HANDLE, {
    scope: KILO_CHAT_USE_SCOPE,
  });
  expect(outcome).toEqual({
    kind: 'ok',
    value: { token: 'minted-token', sessionDeadline: 2_000_000_000 },
  });
  expect(sent?.get('include_session_deadline')).toBe('true');
});

it('rejects a pre-aborted caller signal before key work', async () => {
  const fetchImpl = jest.fn();
  const outcome = await clientWith('production', fetchImpl).mintAccountTokenWithDeadline(
    HANDLE,
    { scope: KILO_CHAT_USE_SCOPE },
    AbortSignal.abort()
  );
  expect(outcome).toEqual({ kind: 'retryable', reason: 'timeout', retryAfterSeconds: null });
  expect(fetchImpl).not.toHaveBeenCalled();
});

it('stops a stalled signing step at the caller deadline without sending a request', async () => {
  const controller = new AbortController();
  const fetchImpl = jest.fn();
  const signing = Promise.withResolvers<string>();
  mockSignClientAssertion.mockImplementationOnce(() => {
    controller.abort(new DOMException('The operation timed out.', 'TimeoutError'));
    return signing.promise;
  });

  const outcome = await clientWith('production', fetchImpl).mintAccountTokenWithDeadline(
    HANDLE,
    { scope: KILO_CHAT_USE_SCOPE },
    controller.signal
  );
  // The abort settles the mint while signing is still pending: this line is reached before
  // `signing` is released below.
  expect(outcome).toEqual({ kind: 'retryable', reason: 'timeout', retryAfterSeconds: null });
  expect(fetchImpl).not.toHaveBeenCalled();

  signing.resolve('late-assertion');
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(fetchImpl).not.toHaveBeenCalled();
});

it('opts in when touching a session and accepts a response from the previous issuer', async () => {
  const fetchImpl = jest.fn(async (_url: string, { body }: RequestInit) => {
    expect(body).toBeInstanceOf(URLSearchParams);
    if (body instanceof URLSearchParams) {
      expect(body.get('include_session_deadline')).toBe('true');
    }
    return Response.json(
      {
        access_token: 'minted-token',
        token_type: 'Bearer',
        expires_in: 600,
        scope: 'uts:browser-session.read',
      },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  });
  await expect(clientWith('development', fetchImpl).touchSession(HANDLE)).resolves.toEqual({
    kind: 'ok',
    value: null,
  });
});

it('names the local Kilo Chat origin in development', async () => {
  let sent: URLSearchParams | undefined;
  const fetchImpl = jest.fn(async (_url: string, init: RequestInit) => {
    sent = init.body instanceof URLSearchParams ? init.body : undefined;
    return answer(KILO_CHAT_USE_SCOPE);
  });

  const outcome = await clientWith('development', fetchImpl).mintAccountToken(HANDLE, {
    scope: KILO_CHAT_USE_SCOPE,
  });
  expect(outcome.kind).toBe('ok');
  expect(sent?.get('resource')).toBe('http://localhost:8808');
});

it('keeps account credentials on the issuer resource', async () => {
  let sent: URLSearchParams | undefined;
  const fetchImpl = jest.fn(async (_url: string, init: RequestInit) => {
    sent = init.body instanceof URLSearchParams ? init.body : undefined;
    return answer(UTS_PATS_MANAGE_SCOPE);
  });

  await clientWith('production', fetchImpl).mintAccountToken(HANDLE, {
    scope: UTS_PATS_MANAGE_SCOPE,
  });
  expect(sent?.get('resource')).toBe(PRODUCTION_ISSUER);
});

it('refuses the chat target where the environment table names no Kilo Chat origin', async () => {
  const fetchImpl = jest.fn();
  const outcome = await clientWith('staging', fetchImpl).mintAccountToken(HANDLE, {
    scope: KILO_CHAT_USE_SCOPE,
  });
  expect(outcome).toMatchObject({ kind: 'failed', reason: 'refused', error: 'invalid_target' });
  expect(fetchImpl).not.toHaveBeenCalled();
});

describe.each(['session-ingest:sessions.read', 'session-ingest:sessions.share'] as const)(
  'Session Ingest target %s',
  scope => {
    it.each([
      ['production', 'https://ingest.kilosessions.ai'],
      ['development', 'http://localhost:8821'],
    ] as const)('mints only for the canonical %s resource', async (environment, origin) => {
      const fetchImpl = jest.fn(async (_url: string, init: RequestInit) => {
        const form = init.body;
        if (!(form instanceof URLSearchParams)) throw new Error('Expected a form body');
        expect(form.get('scope')).toBe(scope);
        expect(form.get('resource')).toBe(origin);
        expect(form.has('org')).toBe(false);
        return answer(scope);
      });
      await expect(
        clientWith(environment, fetchImpl).mintAccountToken(HANDLE, { scope })
      ).resolves.toEqual({ kind: 'ok', value: 'minted-token' });
    });

    it('refuses before calling the issuer where no resource is registered', async () => {
      const fetchImpl = jest.fn();
      await expect(
        clientWith('staging', fetchImpl).mintAccountToken(HANDLE, { scope })
      ).resolves.toMatchObject({ kind: 'failed', error: 'invalid_target' });
      expect(fetchImpl).not.toHaveBeenCalled();
    });
  }
);

it.each([
  ['production', 'https://user-data-export.kilosessions.ai'],
  ['development', 'http://localhost:8818'],
] as const)('mints the personal export-download scope at its %s origin', async (env, origin) => {
  const fetchImpl = jest.fn(async (_url: string, init: RequestInit) => {
    const form = new URLSearchParams(init.body instanceof URLSearchParams ? init.body : undefined);
    expect(form.get('scope')).toBe('user-data-export:exports.download');
    expect(form.get('resource')).toBe(origin);
    expect(form.has('org')).toBe(false);
    expect(init.redirect).toBe('manual');
    return answer(USER_DATA_EXPORT_DOWNLOAD_SCOPE);
  });
  await expect(
    clientWith(env, fetchImpl).mintAccountToken(HANDLE, { scope: USER_DATA_EXPORT_DOWNLOAD_SCOPE })
  ).resolves.toEqual({ kind: 'ok', value: 'minted-token' });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

it('refuses the export-download target where the origin is not registered', async () => {
  const fetchImpl = jest.fn();
  await expect(
    clientWith('staging', fetchImpl).mintAccountToken(HANDLE, {
      scope: USER_DATA_EXPORT_DOWNLOAD_SCOPE,
    })
  ).resolves.toMatchObject({ kind: 'failed', reason: 'refused', error: 'invalid_target' });
  expect(fetchImpl).not.toHaveBeenCalled();
});

it.each([
  ['production', 'https://cloud-agent-next.kilosessions.ai', 'cloud-agent-next:sessions.read'],
  ['development', 'http://localhost:8794', 'cloud-agent-next:sessions.read'],
  [
    'production',
    'https://cloud-agent-next.kilosessions.ai',
    'cloud-agent-next:worktrees.delete-sole-session',
  ],
  ['development', 'http://localhost:8794', 'cloud-agent-next:worktrees.delete-sole-session'],
] as const)(
  'mints against the canonical Cloud Agent %s resource %s for %s',
  async (environment, resource, scope) => {
    const fetchImpl = jest.fn(async (_url: string, { body }: RequestInit) => {
      expect(body).toBeInstanceOf(URLSearchParams);
      if (body instanceof URLSearchParams) {
        expect(body.get('scope')).toBe(scope);
        expect(body.get('resource')).toBe(resource);
        expect(body.has('org')).toBe(false);
      }
      return answer(scope);
    });
    await expect(
      clientWith(environment, fetchImpl).mintAccountToken(HANDLE, { scope })
    ).resolves.toEqual({
      kind: 'ok',
      value: 'minted-token',
    });
  }
);

it.each([
  'cloud-agent-next:sessions.read',
  'cloud-agent-next:worktrees.delete-sole-session',
] as const)('does not mint %s without a canonical Cloud Agent resource', async scope => {
  const fetchImpl = jest.fn();
  await expect(
    clientWith('staging', fetchImpl).mintAccountToken(HANDLE, { scope })
  ).resolves.toMatchObject({ kind: 'failed', reason: 'refused', error: 'invalid_target' });
  expect(fetchImpl).not.toHaveBeenCalled();
});
