import { MANAGER_LOGIN_PATH, ManagerJwksSchema } from '@kilocode/sts-contracts';
import { createExecutionContext, runInDurableObject } from 'cloudflare:test';
import {
  createLocalJWKSet,
  decodeProtectedHeader,
  exportJWK,
  generateKeyPair,
  jwtVerify,
  SignJWT,
} from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { getManagerAuthStub } from '../../src/dos/stubs';
import type { Env } from '../../src/env';
import { handleRequest } from '../../src/http';
import {
  IDENTITY_STORE_FOLDER,
  MANAGER_IDENTITIES,
  MANAGER_JWKS_PATH,
  managerConfig,
  managerLoginClaims,
} from '../../src/manager/config';
import { resetManagerKeySet, signManagerLoginJwt } from '../../src/manager/key-set';
import { fixtureRpcAuth } from './support';
import { config, env } from './test-env';

const fetchKeySet = (target: Env = env, init?: RequestInit) =>
  handleRequest(
    new Request(`${config.endpoints.issuer}${MANAGER_JWKS_PATH}`, init),
    target,
    createExecutionContext()
  );

/**
 * A namespace whose objects all open under another environment's name, as a binding that points at
 * the wrong objects would. Only the members the stub helpers call are present, so the type is
 * asserted.
 */
const misnamedEnv: Env = {
  ...env,
  UTS_MANAGER_AUTH_DO: {
    jurisdiction: () => misnamedEnv.UTS_MANAGER_AUTH_DO,
    getByName: (_name: string, options?: DurableObjectNamespaceGetDurableObjectOptions) =>
      env.UTS_MANAGER_AUTH_DO.getByName('production:manager-auth', options),
  } as unknown as Env['UTS_MANAGER_AUTH_DO'],
};

/**
 * `target` with a manager namespace that counts the stubs it hands out, so a test sees how often a
 * key-set read reaches the key object. Only the members the stub helpers call are present, so the
 * type is asserted.
 */
function counted(target: Env): { env: Env; stubs: () => number } {
  const namespace = target.UTS_MANAGER_AUTH_DO;
  let stubs = 0;
  const wrapped = {
    jurisdiction: () => wrapped,
    getByName: (name: string, options?: DurableObjectNamespaceGetDurableObjectOptions) => {
      stubs += 1;
      return namespace.getByName(name, options);
    },
  } as unknown as Env['UTS_MANAGER_AUTH_DO'];
  return { env: { ...target, UTS_MANAGER_AUTH_DO: wrapped }, stubs: () => stubs };
}

afterEach(() => {
  resetManagerKeySet();
});

// The cases share one object and run in order: the empty set before the first login creates the
// key, then the key the login created.
describe('manager login key', () => {
  it('serves an empty key set with no-store before the first login, and keeps it a few seconds', async () => {
    const counting = counted(env);
    for (let read = 0; read < 3; read++) {
      const response = await fetchKeySet(counting.env);
      expect(response.status).toBe(200);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(ManagerJwksSchema.parse(await response.json())).toEqual({ keys: [] });
    }
    expect(counting.stubs()).toBe(1);
  });

  it('answers 503, never 500, when the key object refuses its name, and keeps the failure briefly', async () => {
    const counting = counted(misnamedEnv);
    for (let read = 0; read < 2; read++) {
      const response = await fetchKeySet(counting.env);
      expect(response.status).toBe(503);
      expect(response.headers.get('Retry-After')).toBe('30');
      expect(await response.json()).toEqual({ error: 'temporarily_unavailable' });
    }
    expect(counting.stubs()).toBe(1);
    expect(await signManagerLoginJwt(misnamedEnv, config)).toEqual({
      status: 'misconfigured',
      reason: 'manager auth object was not created by its name in this environment',
    });
  });

  it('logs only the error name and a fixed message when the key object throws', async () => {
    const throwing: Env = {
      ...env,
      UTS_MANAGER_AUTH_DO: {
        jurisdiction: () => throwing.UTS_MANAGER_AUTH_DO,
        getByName: () => ({
          jwks: async () => {
            throw new TypeError('transport detail');
          },
        }),
      } as unknown as Env['UTS_MANAGER_AUTH_DO'],
    };
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const response = await fetchKeySet(throwing);
      expect(response.status).toBe(503);
      expect(response.headers.get('Retry-After')).toBe('30');
      const lines = error.mock.calls
        .map(([line]) => line)
        .filter(line => typeof line === 'string' && line.includes('uts.manager_auth.jwks_failed'));
      expect(lines.map(line => JSON.parse(String(line)))).toEqual([
        {
          event: 'uts.manager_auth.jwks_failed',
          error: 'TypeError',
          message: 'manager key object did not answer',
        },
      ]);
    } finally {
      error.mockRestore();
    }
  });

  it('lets concurrent misses poll the one key-set read in flight instead of reading again (B3-24)', async () => {
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    const jwks = vi.fn(async () => {
      await gate;
      return { status: 'ok' as const, jwks: { keys: [] } };
    });
    const target: Env = {
      ...env,
      UTS_MANAGER_AUTH_DO: {
        jurisdiction: () => target.UTS_MANAGER_AUTH_DO,
        getByName: () => ({ jwks }),
      } as unknown as Env['UTS_MANAGER_AUTH_DO'],
    };
    const reads = Array.from({ length: 50 }, () => fetchKeySet(target));
    await vi.waitFor(() => expect(jwks).toHaveBeenCalledTimes(1));
    release();
    const responses = await Promise.all(reads);
    expect(responses.every(response => response.status === 200)).toBe(true);
    expect(jwks).toHaveBeenCalledTimes(1);
  });

  it('reads the key object once per JWKS read and never replays login signing', async () => {
    const transient = Object.assign(new Error('lost response'), { retryable: true });
    const jwks = vi.fn(async () => {
      throw transient;
    });
    const signLoginJwt = vi.fn(async () => {
      throw transient;
    });
    const getByName = vi.fn(() => ({ jwks, signLoginJwt }));
    const target = {
      ...env,
      UTS_MANAGER_AUTH_DO: { getByName } as unknown as Env['UTS_MANAGER_AUTH_DO'],
    };
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect((await fetchKeySet(target)).status).toBe(503);
    } finally {
      error.mockRestore();
    }
    expect(jwks).toHaveBeenCalledTimes(1);
    expect(getByName).toHaveBeenNthCalledWith(1, 'development:manager-auth', {
      locationHint: 'weur',
    });
    await expect(signManagerLoginJwt(target, config)).rejects.toBe(transient);
    expect(getByName).toHaveBeenCalledTimes(2);
    expect(signLoginJwt).toHaveBeenCalledTimes(1);
  });

  it('answers HEAD with the GET status and headers and no body, and refuses other methods', async () => {
    const head = await fetchKeySet(env, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(head.headers.get('Content-Type')).toContain('application/json');
    expect(head.headers.get('Cache-Control')).toBe('no-store');
    expect(await head.text()).toBe('');

    const response = await fetchKeySet(env, { method: 'POST' });
    expect(response.status).toBe(405);
    expect(response.headers.get('Allow')).toBe('GET, HEAD');
  });

  it('signs a login JWT that verifies against the published set with the exact claims', async () => {
    // The isolate holds the empty set; the signed login drops it, so the next read has the key.
    expect(ManagerJwksSchema.parse(await (await fetchKeySet()).json())).toEqual({ keys: [] });
    await runInDurableObject(getManagerAuthStub(env, config), async instance => {
      const [first, keys, second] = await Promise.all([
        instance.signLoginJwt(fixtureRpcAuth('manager', 'signLoginJwt')),
        instance.jwks(fixtureRpcAuth('manager', 'jwks')),
        instance.signLoginJwt(fixtureRpcAuth('manager', 'signLoginJwt')),
      ]);
      if (first.status !== 'signed' || second.status !== 'signed' || keys.status !== 'ok') {
        throw new Error('concurrent manager login did not publish its key');
      }
      expect(first.jwt).not.toBe(second.jwt);
      const kid = decodeProtectedHeader(first.jwt).kid;
      expect(decodeProtectedHeader(second.jwt).kid).toBe(kid);
      expect(keys.jwks.keys.map(key => key.kid)).toEqual([kid]);
    });
    const signed = await signManagerLoginJwt(env, config);
    if (signed.status !== 'signed') throw new Error(`login JWT not signed: ${signed.status}`);
    const response = await fetchKeySet();
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('public, max-age=60');
    const jwks = ManagerJwksSchema.parse(await response.json());
    expect(jwks.keys).toHaveLength(1);
    expect(jwks.keys[0]).not.toHaveProperty('d');

    const identityId = MANAGER_IDENTITIES.development.identityId;
    const { payload, protectedHeader } = await jwtVerify(signed.jwt, createLocalJWKSet(jwks), {
      algorithms: ['ES256'],
      issuer: `${config.endpoints.issuer}/manager-auth`,
      subject: 'uts:development:rotation',
      audience: `https://eu.infisical.com/identities/${identityId}`,
    });
    expect(protectedHeader).toEqual({ alg: 'ES256', kid: jwks.keys[0]?.kid, typ: 'JWT' });
    expect(payload.aud).toBe(`https://eu.infisical.com/identities/${identityId}`);
    expect((payload.exp ?? 0) - (payload.iat ?? 0)).toBe(120);
    expect(z.uuid().safeParse(payload.jti).success).toBe(true);
  });

  it('reads a mixed manager JWKS without changing the Infisical signing key', async () => {
    const login = await signManagerLoginJwt(env, config);
    if (login.status !== 'signed') throw new Error('not signed');
    const current = ManagerJwksSchema.parse(await (await fetchKeySet()).json());
    expect(current.keys.map(key => key.alg)).toEqual(['ES256']);
    const pair = await generateKeyPair('ES384', { extractable: true });
    const next = { ...(await exportJWK(pair.publicKey)), alg: 'ES384', kid: 'next', use: 'sig' };
    const mixed = ManagerJwksSchema.parse({ keys: [...current.keys, next] });
    const keys = createLocalJWKSet(mixed);
    const token = await new SignJWT({})
      .setProtectedHeader({ alg: next.alg, kid: next.kid })
      .sign(pair.privateKey);
    expect((await jwtVerify(login.jwt, keys)).protectedHeader.alg).toBe('ES256');
    expect((await jwtVerify(token, keys)).protectedHeader.kid).toBe(next.kid);
    for (const jwk of [
      { ...next, alg: 'ES256' },
      { ...next, crv: 'P-256' },
      { ...next, d: (await exportJWK(pair.privateKey)).d },
      { ...next, x: 'A'.repeat(63) },
      { ...next, y: 'A'.repeat(65) },
    ]) {
      expect(ManagerJwksSchema.safeParse({ keys: [jwk] }).success).toBe(false);
    }
  });

  it('keeps the same key across logins and serves it from the isolate copy', async () => {
    const first = await signManagerLoginJwt(env, config);
    const second = await signManagerLoginJwt(env, config);
    if (first.status !== 'signed' || second.status !== 'signed') throw new Error('not signed');
    expect(first.jwt).not.toBe(second.jwt);
    expect(decodeProtectedHeader(first.jwt).kid).toBe(decodeProtectedHeader(second.jwt).kid);
    const jwks = ManagerJwksSchema.parse(await (await fetchKeySet()).json());
    expect(jwks.keys.map(key => key.kid)).toEqual([decodeProtectedHeader(first.jwt).kid]);
  });
});

describe('manager config', () => {
  it('names each environment identity, its audience and its issuer', () => {
    const production = { ...config, environment: 'production' as const, managerBaseUrl: null };
    expect(
      managerConfig({
        ...production,
        endpoints: { ...config.endpoints, issuer: 'https://uts.kiloapps.io' },
      })
    ).toEqual({
      baseUrl: 'https://eu.infisical.com',
      projectId: '8cf601df-1c5a-4c8f-9e21-7e9af6728b06',
      environmentSlug: 'production',
      identityId: '35559137-4dbb-466e-9673-1d9ecd3d3ec5',
      login: {
        issuer: 'https://uts.kiloapps.io/manager-auth',
        subject: 'uts:production:rotation',
        audience: 'https://eu.infisical.com/identities/35559137-4dbb-466e-9673-1d9ecd3d3ec5',
      },
    });
    expect(managerConfig({ ...config, managerBaseUrl: null })).toBeNull();
  });

  it('derives the development stand-in login claims from the shared manager contract', () => {
    expect(
      managerLoginClaims({ environment: 'development', endpoints: { issuer: 'https://uts.test' } })
    ).toEqual({
      issuer: 'https://uts.test/manager-auth',
      subject: 'uts:development:rotation',
      audience: 'https://eu.infisical.com/identities/00000000-0000-4000-8000-000000000000',
    });
    expect(IDENTITY_STORE_FOLDER).toBe('/admin/identity-store');
    expect(MANAGER_LOGIN_PATH).toBe('/api/v1/auth/jwt-auth/login');
  });
});
