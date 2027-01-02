import {
  BFF_RESOURCE_SCOPES,
  INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE,
  KILO_API_DEV_FIXTURES_WRITE_SCOPE,
  KILO_CHAT_USE_SCOPE,
  SANDBOX_V1_SCOPES,
  STS_SECRET_CRUD_SCOPE,
  UTS_BROWSER_READ_PROXY_MINT_PARAM,
  UTS_BROWSER_RECOVERY_CLEAR_PARAM,
  UTS_BROWSER_REVOKE_KID_PARAM,
  UTS_BROWSER_SECRET_CRUD_WRITE_PARAM,
  UTS_KEYS_REVOKE_KID_SCOPE,
  UTS_PATS_MANAGE_SCOPE,
  UTS_RECOVERY_CLEAR_SCOPE,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import {
  createKiloWebClient,
  USER_DATA_EXPORT_DISPATCH_SCOPE,
  USER_DATA_EXPORT_DOWNLOAD_SCOPE,
} from './kilo-web-client';

const mockSignClientAssertion = jest.fn<Promise<string>, unknown[]>(async () => 'test-assertion');
jest.mock('./kilo-web-key', () => ({
  ...jest.requireActual<Record<string, unknown>>('./kilo-web-key'),
  signClientAssertion: (...args: unknown[]) => mockSignClientAssertion(...args),
}));

const HANDLE = 'A'.repeat(43);
const PRODUCTION_ISSUER = 'https://uts.kiloapps.io';

async function signingKey() {
  const { privateKey } = await crypto.subtle.generateKey({ name: 'Ed25519' }, false, ['sign']);
  return { status: 'ready' as const, key: { kid: 'test-kid', alg: 'EdDSA' as const, privateKey } };
}

function clientWith(environment: UtsEnvironment, fetchImpl: jest.Mock) {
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

it('signs the local issuer identifier and preserves both fixed work scopes', async () => {
  const issuer = 'http://127.0.0.1:9417';
  const target = 'security-config:7bf2d16d-3d8e-4e31-b0a2-7483db33d1e1';
  const org = '2b08af10-b705-4a89-8b05-2f423b497ab5';
  const grant = '414c4c0a-f89f-4e37-b545-3ef644a4d144';
  const key = await signingKey();
  const scopes = [
    'cloud-agent-next:security-analysis.control',
    'kilo-gateway:security-analysis.inference',
  ] as const;
  const endpoint = `${issuer}/account/workflow-grants`;
  const client = createKiloWebClient({
    issuer,
    environment: 'development',
    signingKey: async () => key,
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
      expect(body.get('client_assertion')).toBe('test-assertion');
      expect(mockSignClientAssertion).toHaveBeenLastCalledWith(key.key, issuer, undefined);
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

it('sends the approved Factory activation and repository in the local grant form', async () => {
  const grantId = crypto.randomUUID();
  const org = crypto.randomUUID();
  const idempotencyKey = crypto.randomUUID();
  const factory = {
    workspaceId: crypto.randomUUID(),
    workflowId: crypto.randomUUID(),
    activationVersion: crypto.randomUUID(),
    repository: 'org/repo',
  };
  const client = createKiloWebClient({
    issuer: 'http://127.0.0.1:9417',
    environment: 'development',
    signingKey,
    fetch: async (url, init) => {
      expect(url).toBe('http://127.0.0.1:9417/account/workflow-grants');
      const body = init?.body;
      if (!(body instanceof URLSearchParams)) throw new Error('Expected an OAuth form');
      expect(body.get('purpose')).toBe('factory-workflow');
      expect(body.getAll('scope')).toEqual([SANDBOX_V1_SCOPES.use]);
      expect(body.get('org')).toBe(org);
      expect(body.get('factory')).toBe(JSON.stringify(factory));
      expect(body.get('idempotency_key')).toBe(idempotencyKey);
      expect(body.has('target')).toBe(false);
      return Response.json({ grant_id: grantId }, { headers: { 'Cache-Control': 'no-store' } });
    },
  });
  await expect(
    client.createWorkflowGrant(HANDLE, {
      purpose: 'factory-workflow',
      scopes: [SANDBOX_V1_SCOPES.use],
      org,
      factory,
      idempotency_key: idempotencyKey,
    })
  ).resolves.toEqual({ kind: 'ok', value: grantId });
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

it('clears its own call budget after the issuer answers', async () => {
  const key = await signingKey();
  jest.useFakeTimers();
  try {
    let signal: AbortSignal | null | undefined;
    const client = createKiloWebClient({
      environment: 'production',
      issuer: PRODUCTION_ISSUER,
      signingKey: async () => key,
      fetch: async (_url, init) => {
        signal = init?.signal;
        return answer(KILO_CHAT_USE_SCOPE);
      },
    });
    const mint = client.mintAccountTokenWithDeadline(HANDLE, { scope: KILO_CHAT_USE_SCOPE });
    expect(jest.getTimerCount()).toBe(1);
    await expect(mint).resolves.toMatchObject({ kind: 'ok' });
    expect(jest.getTimerCount()).toBe(0);
    jest.advanceTimersByTime(8_000);
    expect(signal?.aborted).toBe(false);
  } finally {
    jest.useRealTimers();
  }
});

it('cancels a stalled transport at the internal budget even without a caller signal', async () => {
  const key = await signingKey();
  jest.useFakeTimers();
  try {
    const reached = Promise.withResolvers<AbortSignal | null | undefined>();
    const client = createKiloWebClient({
      environment: 'production',
      issuer: PRODUCTION_ISSUER,
      signingKey: async () => key,
      fetch: (_url, init) => {
        reached.resolve(init?.signal);
        return new Promise<Response>(() => undefined);
      },
    });
    const mint = client.mintAccountTokenWithDeadline(HANDLE, { scope: KILO_CHAT_USE_SCOPE });
    const signal = await reached.promise;
    await jest.advanceTimersByTimeAsync(8_000);
    await expect(mint).resolves.toEqual({
      kind: 'retryable',
      reason: 'timeout',
      retryAfterSeconds: null,
    });
    expect(signal?.aborted).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
  } finally {
    jest.useRealTimers();
  }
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
  let includeDeadline = false;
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
        ...(includeDeadline ? { session_deadline: 2_000_000_000 } : {}),
      },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  });
  await expect(clientWith('development', fetchImpl).touchSession(HANDLE)).resolves.toEqual({
    kind: 'ok',
    value: { sessionDeadline: null },
  });
  includeDeadline = true;
  await expect(clientWith('development', fetchImpl).touchSession(HANDLE)).resolves.toEqual({
    kind: 'ok',
    value: { sessionDeadline: 2_000_000_000 },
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

it.each(['session-sync:grants.exchange', KILO_API_DEV_FIXTURES_WRITE_SCOPE])(
  'refuses development-only %s in production',
  async scope => {
    const fetchImpl = jest.fn();
    const outcome = await clientWith('production', fetchImpl).mintAccountToken(HANDLE, { scope });
    expect(outcome).toMatchObject({ kind: 'failed', error: 'invalid_target' });
    expect(fetchImpl).not.toHaveBeenCalled();
  }
);

it.each([
  ['session-sync:grants.exchange', 'http://localhost:8817'],
  [KILO_API_DEV_FIXTURES_WRITE_SCOPE, 'http://localhost:3000'],
])('names the local resource for %s in development', async (scope, origin) => {
  const fetchImpl = jest.fn(async (_url: string, init: RequestInit) => {
    const form = init.body;
    if (!(form instanceof URLSearchParams)) throw new Error('Expected a form body');
    expect(form.get('scope')).toBe(scope);
    expect(form.get('resource')).toBe(origin);
    expect(form.has('org')).toBe(false);
    return answer(scope);
  });
  expect(await clientWith('development', fetchImpl).mintAccountToken(HANDLE, { scope })).toEqual({
    kind: 'ok',
    value: 'minted-token',
  });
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

it('mints the Event subscription scope for the canonical Event Service resource', async () => {
  const scope = 'event-service:events.subscribe';
  let sent: URLSearchParams | undefined;
  const fetchImpl = jest.fn(async (_url: string, init: RequestInit) => {
    sent = init.body instanceof URLSearchParams ? init.body : undefined;
    return answer(scope);
  });

  await expect(
    clientWith('development', fetchImpl).mintAccountToken(HANDLE, { scope })
  ).resolves.toEqual({ kind: 'ok', value: 'minted-token' });
  expect(sent?.get('scope')).toBe(scope);
  expect(sent?.get('resource')).toBe('http://localhost:8809');
});

it('mints the GitHub disconnect scope for the canonical Git Token Service resource', async () => {
  const scope = 'git-token-service:github-user-authorizations.disconnect';
  let sent: URLSearchParams | undefined;
  const fetchImpl = jest.fn(async (_url: string, init: RequestInit) => {
    sent = init.body instanceof URLSearchParams ? init.body : undefined;
    return answer(scope);
  });

  await expect(
    clientWith('production', fetchImpl).mintAccountToken(HANDLE, { scope })
  ).resolves.toEqual({ kind: 'ok', value: 'minted-token' });
  expect(sent?.get('scope')).toBe(scope);
  expect(sent?.get('resource')).toBe('https://git-token-service.kilosessions.ai');
});

describe.each([
  'session-ingest:sessions.read',
  'session-ingest:sessions.share',
  'session-ingest:sessions.delete-personal',
] as const)('Session Ingest target %s', scope => {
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
});

it.each([
  ['production', 'https://user-data-export.kilosessions.ai', USER_DATA_EXPORT_DOWNLOAD_SCOPE],
  ['development', 'http://localhost:8818', USER_DATA_EXPORT_DOWNLOAD_SCOPE],
  ['production', 'https://user-data-export.kilosessions.ai', USER_DATA_EXPORT_DISPATCH_SCOPE],
  ['development', 'http://localhost:8818', USER_DATA_EXPORT_DISPATCH_SCOPE],
] as const)('mints at the %s origin %s for %s', async (env, origin, scope) => {
  const fetchImpl = jest.fn(async (_url: string, init: RequestInit) => {
    const form = new URLSearchParams(init.body instanceof URLSearchParams ? init.body : undefined);
    expect(form.get('scope')).toBe(scope);
    expect(form.get('resource')).toBe(origin);
    expect(form.has('org')).toBe(false);
    expect(init.redirect).toBe('manual');
    return answer(scope);
  });
  await expect(clientWith(env, fetchImpl).mintAccountToken(HANDLE, { scope })).resolves.toEqual({
    kind: 'ok',
    value: 'minted-token',
  });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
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
  [
    'production',
    'https://cloud-agent-next.kilosessions.ai',
    'cloud-agent-next:environment-build.read',
  ],
  ['development', 'http://localhost:8794', 'cloud-agent-next:environment-build.read'],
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

it.each(['pages-dev:tools.use', 'uts:security.read', 'session-ingest:sessions.write'])(
  'refuses %s, which is not an account-mint scope, before calling the issuer',
  async scope => {
    const fetchImpl = jest.fn();
    await expect(
      clientWith('production', fetchImpl).mintAccountToken(HANDLE, { scope })
    ).resolves.toMatchObject({ kind: 'failed', reason: 'refused', error: 'invalid_target' });
    expect(fetchImpl).not.toHaveBeenCalled();
  }
);

it.each([...BFF_RESOURCE_SCOPES])(
  'mints %s, which the resource-token routes offer, in production',
  async scope => {
    const fetchImpl = jest.fn(async () => answer(scope));
    await expect(
      clientWith('production', fetchImpl).mintAccountToken(HANDLE, { scope })
    ).resolves.toEqual({ kind: 'ok', value: 'minted-token' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  }
);

it('asks for the session deadline and parses it', async () => {
  const sent: URLSearchParams[] = [];
  const fetchImpl = jest.fn(async (_url: string, init: RequestInit) => {
    sent.push(new URLSearchParams(init.body instanceof URLSearchParams ? init.body : undefined));
    return Response.json(
      {
        access_token: 'minted-token',
        token_type: 'Bearer',
        expires_in: 600,
        scope: KILO_CHAT_USE_SCOPE,
        session_deadline: 1_800_000_000,
      },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  });
  const client = clientWith('production', fetchImpl);

  await expect(
    client.mintAccountTokenWithDeadline(HANDLE, { scope: KILO_CHAT_USE_SCOPE })
  ).resolves.toEqual({
    kind: 'ok',
    value: { token: 'minted-token', sessionDeadline: 1_800_000_000 },
  });
  await expect(client.mintAccountToken(HANDLE, { scope: KILO_CHAT_USE_SCOPE })).resolves.toEqual({
    kind: 'ok',
    value: 'minted-token',
  });

  expect(sent[0]?.get('include_session_deadline')).toBe('true');
  expect(sent[1]?.get('include_session_deadline')).toBe('true');
});

it('accepts a mint from an issuer rolled back before it sends the session deadline', async () => {
  const fetchImpl = jest.fn(async () =>
    Response.json(
      {
        access_token: 'minted-token',
        token_type: 'Bearer',
        expires_in: 600,
        scope: KILO_CHAT_USE_SCOPE,
      },
      { headers: { 'Cache-Control': 'no-store' } }
    )
  );
  await expect(
    clientWith('production', fetchImpl).mintAccountTokenWithDeadline(HANDLE, {
      scope: KILO_CHAT_USE_SCOPE,
    })
  ).resolves.toEqual({
    kind: 'ok',
    value: { token: 'minted-token', sessionDeadline: null },
  });
});

it.each([
  'cloud-agent-next:allocation-offers.read',
  'cloud-agent-next:org-message-result.read',
  'cloud-agent-next:org-session-history.hydrate',
] as const)('requests the Cloud Agent resource and tenant for %s', async scope => {
  const org = '11111111-1111-4111-8111-111111111111';
  const fetchImpl = jest.fn(async (_url: string, { body }: RequestInit) => {
    expect(body).toBeInstanceOf(URLSearchParams);
    if (body instanceof URLSearchParams) {
      expect(body.get('scope')).toBe(scope);
      expect(body.get('org')).toBe(org);
      expect(body.get('resource')).toBe('http://localhost:8794');
    }
    return answer(scope);
  });
  await expect(
    clientWith('development', fetchImpl).mintAccountToken(HANDLE, { scope, org })
  ).resolves.toEqual({ kind: 'ok', value: 'minted-token' });
});

it('names the git-token-service origin for the repository-list target', async () => {
  const scope = 'git-token-service:bitbucket.repositories.read';
  let sent: URLSearchParams | undefined;
  const fetchImpl = jest.fn(async (_url: string, init: RequestInit) => {
    sent = init.body instanceof URLSearchParams ? init.body : undefined;
    return answer(scope);
  });

  await expect(
    clientWith('production', fetchImpl).mintAccountTokenWithDeadline(HANDLE, {
      scope,
      org: '123e4567-e89b-12d3-a456-426614174030',
    })
  ).resolves.toEqual({
    kind: 'ok',
    value: { token: 'minted-token', sessionDeadline: 2_000_000_000 },
  });
  expect(sent?.get('resource')).toBe('https://git-token-service.kilosessions.ai');
});

it('encodes revoke_kid on uts:keys.revoke-kid mints only when provided', async () => {
  const kid = `uts-token-03-${'A'.repeat(43)}`;
  const sent: URLSearchParams[] = [];
  const fetchImpl = jest.fn(async (_url: string, init: RequestInit) => {
    if (init.body instanceof URLSearchParams) sent.push(init.body);
    return answer(UTS_KEYS_REVOKE_KID_SCOPE);
  });
  const client = clientWith('production', fetchImpl);

  await expect(
    client.mintAccountTokenWithDeadline(HANDLE, {
      scope: UTS_KEYS_REVOKE_KID_SCOPE,
      revokeKid: kid,
    })
  ).resolves.toEqual({
    kind: 'ok',
    value: { token: 'minted-token', sessionDeadline: 2_000_000_000 },
  });
  await expect(
    client.mintAccountTokenWithDeadline(HANDLE, { scope: UTS_KEYS_REVOKE_KID_SCOPE })
  ).resolves.toEqual({
    kind: 'ok',
    value: { token: 'minted-token', sessionDeadline: 2_000_000_000 },
  });

  expect(sent[0]?.get(UTS_BROWSER_REVOKE_KID_PARAM)).toBe(kid);
  expect(sent[1]?.has(UTS_BROWSER_REVOKE_KID_PARAM)).toBe(false);
});

it('encodes recovery_clear on uts:recovery.clear mints only when provided', async () => {
  const recoveryClear = {
    subject: 'oauth/quarantined-1',
    operation_id: '6f1d3b1a-6a1f-4c54-9d5e-1f2a3b4c5d6e',
  };
  const sent: URLSearchParams[] = [];
  const fetchImpl = jest.fn(async (_url: string, init: RequestInit) => {
    if (init.body instanceof URLSearchParams) sent.push(init.body);
    return answer(UTS_RECOVERY_CLEAR_SCOPE);
  });
  const client = clientWith('production', fetchImpl);

  await expect(
    client.mintAccountTokenWithDeadline(HANDLE, {
      scope: UTS_RECOVERY_CLEAR_SCOPE,
      recoveryClear,
    })
  ).resolves.toEqual({
    kind: 'ok',
    value: { token: 'minted-token', sessionDeadline: 2_000_000_000 },
  });
  await expect(
    client.mintAccountTokenWithDeadline(HANDLE, { scope: UTS_RECOVERY_CLEAR_SCOPE })
  ).resolves.toEqual({
    kind: 'ok',
    value: { token: 'minted-token', sessionDeadline: 2_000_000_000 },
  });

  expect(sent[0]?.get(UTS_BROWSER_RECOVERY_CLEAR_PARAM)).toBe(JSON.stringify(recoveryClear));
  expect(sent[1]?.has(UTS_BROWSER_RECOVERY_CLEAR_PARAM)).toBe(false);
});

it('encodes secret_crud_write on sts:secret-crud mints only when provided', async () => {
  const secretCrudWrite = {
    request_id: '6f1d3b1a-6a1f-4c54-9d5e-1f2a3b4c5d6e',
    value_sha256: '0123456789abcdef'.repeat(4),
  };
  const sent: URLSearchParams[] = [];
  const fetchImpl = jest.fn(async (_url: string, init: RequestInit) => {
    if (init.body instanceof URLSearchParams) sent.push(init.body);
    return answer(STS_SECRET_CRUD_SCOPE);
  });
  const client = clientWith('production', fetchImpl);

  await expect(
    client.mintAccountTokenWithDeadline(HANDLE, {
      scope: STS_SECRET_CRUD_SCOPE,
      secretCrudWrite,
    })
  ).resolves.toEqual({
    kind: 'ok',
    value: { token: 'minted-token', sessionDeadline: 2_000_000_000 },
  });
  await expect(
    client.mintAccountTokenWithDeadline(HANDLE, { scope: STS_SECRET_CRUD_SCOPE })
  ).resolves.toEqual({
    kind: 'ok',
    value: { token: 'minted-token', sessionDeadline: 2_000_000_000 },
  });

  expect(sent[0]?.get(UTS_BROWSER_SECRET_CRUD_WRITE_PARAM)).toBe(JSON.stringify(secretCrudWrite));
  expect(sent[1]?.has(UTS_BROWSER_SECRET_CRUD_WRITE_PARAM)).toBe(false);
});

it('encodes read_proxy_mint on internal-read-proxy:staff.manage mints only when provided', async () => {
  const readProxyMint = {
    service: 'r2' as const,
    ttl_days: 7 as const,
    params_hash: 'a'.repeat(64),
  };
  const sent: URLSearchParams[] = [];
  const fetchImpl = jest.fn(async (_url: string, init: RequestInit) => {
    if (init.body instanceof URLSearchParams) sent.push(init.body);
    return answer(INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE);
  });
  const client = clientWith('production', fetchImpl);

  await expect(
    client.mintAccountTokenWithDeadline(HANDLE, {
      scope: INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE,
      readProxyMint,
    })
  ).resolves.toEqual({
    kind: 'ok',
    value: { token: 'minted-token', sessionDeadline: 2_000_000_000 },
  });
  await expect(
    client.mintAccountTokenWithDeadline(HANDLE, {
      scope: INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE,
    })
  ).resolves.toEqual({
    kind: 'ok',
    value: { token: 'minted-token', sessionDeadline: 2_000_000_000 },
  });

  expect(sent[0]?.get(UTS_BROWSER_READ_PROXY_MINT_PARAM)).toBe(JSON.stringify(readProxyMint));
  expect(sent[1]?.has(UTS_BROWSER_READ_PROXY_MINT_PARAM)).toBe(false);
});

function ticketAnswer(audience: string) {
  return Response.json(
    { ticket: 'ticket-value', expires_in: 60, purpose: 'stream', audience },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}

const TICKET_TARGET = {
  scope: 'cloud-agent-next:stream',
  purpose: 'stream' as const,
  resource: 'cloud-agent-stream',
  resource_id: 'stream:session-1',
};

describe('mintAccountTicket', () => {
  it('accepts an answer for the requested purpose and audience', async () => {
    const fetchImpl = jest.fn(async () => ticketAnswer('cloud-agent-stream'));
    await expect(
      clientWith('development', fetchImpl).mintAccountTicket(HANDLE, TICKET_TARGET)
    ).resolves.toMatchObject({
      kind: 'ok',
      value: { ticket: 'ticket-value', purpose: 'stream', audience: 'cloud-agent-stream' },
    });
  });

  it('refuses an answer whose audience is not the requested resource', async () => {
    const fetchImpl = jest.fn(async () => ticketAnswer('cloud-agent-terminal'));
    await expect(
      clientWith('development', fetchImpl).mintAccountTicket(HANDLE, TICKET_TARGET)
    ).resolves.toEqual({
      kind: 'failed',
      reason: 'malformed_response',
      error: null,
      httpStatus: 200,
    });
  });
});

describe('readSession refusals', () => {
  it('distinguishes a prepared authority hold from any other 503', async () => {
    const hold = jest.fn(async () =>
      Response.json(
        { error: 'account_held' },
        { status: 503, headers: { 'Cache-Control': 'no-store', 'Retry-After': '5' } }
      )
    );
    await expect(clientWith('production', hold).readSession(HANDLE)).resolves.toEqual({
      kind: 'retryable',
      reason: 'account_held',
      retryAfterSeconds: 5,
    });

    const outage = jest.fn(async () =>
      Response.json(
        { error: 'temporarily_unavailable' },
        { status: 503, headers: { 'Cache-Control': 'no-store' } }
      )
    );
    await expect(clientWith('production', outage).readSession(HANDLE)).resolves.toEqual({
      kind: 'retryable',
      reason: 'unavailable',
      retryAfterSeconds: null,
    });
  });

  function readAnswer(now: number, overrides: Record<string, number | string[]> = {}) {
    return Response.json(
      {
        status: 'active',
        session_id: '11111111-1111-4111-8111-111111111111',
        subject: 'user-1',
        auth_time: now - 60,
        amr: ['sso', 'passkey'],
        issued_at: now - 3600,
        idle_expires_at: now + 3600,
        expires_at: now + 7200,
        ...overrides,
      },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  }

  it('accepts a session whose in-place step-up moved auth_time past issued_at', async () => {
    const now = Math.floor(Date.now() / 1000);
    const fetchImpl = jest.fn(async () =>
      readAnswer(now, { auth_time: now - 60, issued_at: now - 3600 })
    );
    await expect(clientWith('production', fetchImpl).readSession(HANDLE)).resolves.toEqual({
      kind: 'ok',
      value: {
        session_id: '11111111-1111-4111-8111-111111111111',
        subject: 'user-1',
        auth_time: now - 60,
        amr: ['sso', 'passkey'],
        issued_at: now - 3600,
        idle_expires_at: now + 3600,
        expires_at: now + 7200,
      },
    });
  });

  it('rejects a session whose auth_time is past this clock beyond the skew', async () => {
    const now = Math.floor(Date.now() / 1000);
    const fetchImpl = jest.fn(async () =>
      readAnswer(now, {
        auth_time: now + 3600,
        idle_expires_at: now + 7200,
        expires_at: now + 10_800,
      })
    );
    await expect(clientWith('production', fetchImpl).readSession(HANDLE)).resolves.toEqual({
      kind: 'failed',
      reason: 'malformed_response',
      error: null,
      httpStatus: 200,
    });
  });

  it('rejects a session whose auth_time is past its idle deadline', async () => {
    const now = Math.floor(Date.now() / 1000);
    const fetchImpl = jest.fn(async () =>
      readAnswer(now, { auth_time: now + 30, idle_expires_at: now, expires_at: now + 3600 })
    );
    await expect(clientWith('production', fetchImpl).readSession(HANDLE)).resolves.toEqual({
      kind: 'failed',
      reason: 'malformed_response',
      error: null,
      httpStatus: 200,
    });
  });
});

describe('device grant endpoints', () => {
  it('lists devices with a 256 KiB cap (accepting 100 UTF-8 max-label grants and refusing >256 KiB)', async () => {
    const now = Math.floor(Date.now() / 1000);
    const makeDevice = (index: number) => ({
      sid: `11111111-1111-4111-8111-${String(index).padStart(12, '0')}`,
      client_id: 'kilo-cli',
      device_label: `端末-${'あ'.repeat(118)}-${String(index).padStart(3, '0')}`,
      platform: 'darwin',
      org: null,
      signed_in_at: now - 3600,
      last_used_at: now - 60,
      expires_at: now + 86_400,
    });
    const devices = Array.from({ length: 100 }, (_, i) => makeDevice(i));
    const okBody = JSON.stringify({ devices });
    expect(Buffer.byteLength(okBody, 'utf8')).toBeGreaterThan(50 * 1024);
    expect(Buffer.byteLength(okBody, 'utf8')).toBeLessThan(256 * 1024);

    const okResponse = new Response(okBody, {
      status: 200,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    });
    const okStream = okResponse.body!;
    const okFetch = jest.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(init?.body).toBeInstanceOf(URLSearchParams);
      const form = init?.body instanceof URLSearchParams ? init.body : new URLSearchParams();
      expect(form.get('session_handle')).toBe(HANDLE);
      expect(form.get('client_assertion')).toBeTruthy();
      return okResponse;
    });
    const ok = await clientWith('production', okFetch).listDevices(HANDLE);
    expect(ok).toEqual({ kind: 'ok', value: devices });
    expect(okStream.locked).toBe(false);

    const tooBig = `${okBody.slice(0, -1)}${' '.repeat(257 * 1024)}}`;
    expect(Buffer.byteLength(tooBig, 'utf8')).toBeGreaterThan(256 * 1024);
    const bigResponse = new Response(tooBig, {
      status: 200,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    });
    const bigStream = bigResponse.body!;
    const bigFetch = jest.fn(async () => bigResponse);
    await expect(clientWith('production', bigFetch).listDevices(HANDLE)).resolves.toEqual({
      kind: 'failed',
      reason: 'malformed_response',
      error: null,
      httpStatus: 200,
    });
    expect(bigStream.locked).toBe(false);
  });

  it('does not send a device list request once its caller signal is aborted', async () => {
    const fetchImpl = jest.fn();
    const controller = new AbortController();
    controller.abort();
    await expect(
      clientWith('production', fetchImpl).listDevices(HANDLE, controller.signal)
    ).resolves.toEqual({ kind: 'retryable', reason: 'timeout', retryAfterSeconds: null });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('revokes one device grant by sid', async () => {
    const sid = '22222222-2222-4222-8222-222222222222';
    const fetchImpl = jest.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
      expect(target).toContain('/account/devices/revoke');
      expect(init?.body).toBeInstanceOf(URLSearchParams);
      const form = init?.body instanceof URLSearchParams ? init.body : new URLSearchParams();
      expect(form.get('session_handle')).toBe(HANDLE);
      expect(form.get('sid')).toBe(sid);
      return Response.json({ status: 'ended' }, { headers: { 'Cache-Control': 'no-store' } });
    });
    await expect(clientWith('production', fetchImpl).revokeDevice(HANDLE, sid)).resolves.toEqual({
      kind: 'ok',
      value: null,
    });
  });
});
