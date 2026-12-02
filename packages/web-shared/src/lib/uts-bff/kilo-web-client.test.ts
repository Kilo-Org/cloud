import { KILO_CHAT_USE_SCOPE, UTS_PATS_MANAGE_SCOPE } from '@kilocode/uts-contracts';
import {
  createKiloWebClient,
  USER_DATA_EXPORT_DISPATCH_SCOPE,
  USER_DATA_EXPORT_DOWNLOAD_SCOPE,
} from './kilo-web-client';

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
    { access_token: 'minted-token', token_type: 'Bearer', expires_in: 600, scope },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}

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
  expect(sent?.get('resource')).toBe('https://chat.kiloapps.io');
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

it.each([USER_DATA_EXPORT_DOWNLOAD_SCOPE, USER_DATA_EXPORT_DISPATCH_SCOPE])(
  'refuses %s where the origin is not registered',
  async scope => {
    const fetchImpl = jest.fn();
    await expect(
      clientWith('staging', fetchImpl).mintAccountToken(HANDLE, { scope })
    ).resolves.toMatchObject({
      kind: 'failed',
      reason: 'refused',
      error: 'invalid_target',
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  }
);

it.each([
  ['production', 'https://cloud-agent-next.kilosessions.ai'],
  ['development', 'http://localhost:8794'],
] as const)(
  'names only the personal Cloud Agent read scope and canonical %s resource',
  async (environment, resource) => {
    const scope = 'cloud-agent-next:sessions.read';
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

it('does not mint a Cloud Agent read token without a canonical resource', async () => {
  const fetchImpl = jest.fn();
  await expect(
    clientWith('staging', fetchImpl).mintAccountToken(HANDLE, {
      scope: 'cloud-agent-next:sessions.read',
    })
  ).resolves.toMatchObject({ kind: 'failed', reason: 'refused', error: 'invalid_target' });
  expect(fetchImpl).not.toHaveBeenCalled();
});
