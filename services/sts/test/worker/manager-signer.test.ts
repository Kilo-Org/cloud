import { importJWK, jwtVerify } from 'jose';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ManagerJwks, SignerDO } from '../../src/dos/SignerDO';
import { getSignerStub } from '../../src/dos/stubs';
import { signManagerAssertionForFill } from '../../src/infisical/sign-manager-assertion';
import { config, env } from './test-env';

type SignerCalls = Pick<SignerDO, 'getJwks' | 'signManagerAssertion' | 'signManagerToken'>;

const stableProtocol: ManagerJwks & { managerAssertionVersion: 1 } = {
  keys: [],
  managerAssertionVersion: 1,
};

function bindSigner(createStub: () => Partial<SignerCalls>) {
  const getByName = vi.fn(createStub);
  const namespace = new Proxy(env.STS_SIGNER_DO, {
    get: (target, property, receiver) =>
      property === 'getByName' ? getByName : Reflect.get(target, property, receiver),
  });
  return { signerEnv: { ...env, STS_SIGNER_DO: namespace }, getByName };
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

it('recovers a lost signing reply on a fresh stub without changing the assertion claims', async () => {
  const signed: string[] = [];
  const signCalls = vi.fn<(identity: Parameters<SignerDO['signManagerAssertion']>[0]) => void>();
  const { signerEnv, getByName } = bindSigner(() => {
    const stub = getSignerStub(env, config);
    return {
      getJwks: probe => stub.getJwks(probe),
      signManagerAssertion: async identity => {
        signCalls(identity);
        const jwt = await stub.signManagerAssertion(identity);
        signed.push(jwt);
        if (signed.length === 1) {
          throw Object.assign(new Error('signing reply lost'), { retryable: true });
        }
        return jwt;
      },
    };
  });

  const jwt = await signManagerAssertionForFill(signerEnv, config);
  expect(getByName).toHaveBeenCalledTimes(3); // one probe, two signing stubs
  expect(getByName.mock.results[1].value).not.toBe(getByName.mock.results[2].value);
  expect(signCalls).toHaveBeenCalledTimes(2);
  const [identity] = signCalls.mock.calls[0];
  expect(signCalls.mock.calls[1]).toEqual([identity]);
  expect(signed).toHaveLength(2);
  expect(jwt).toBe(signed[1]);

  const jwks = await getSignerStub(env, config).getJwks();
  expect(jwks.managerAssertionVersion).toBeUndefined();
  const { keys } = jwks;
  const key = await importJWK(keys[0]);
  const claims = { ...config.manager.login, algorithms: ['ES256'] };
  const first = await jwtVerify(signed[0], key, claims);
  const recovered = await jwtVerify(jwt, key, claims);
  expect(recovered.payload).toEqual(first.payload);
  expect(recovered.payload).toMatchObject({
    jti: identity.jti,
    iat: identity.issuedAt,
    exp: identity.issuedAt + 120,
  });
});

it('still issues a fresh login JWT on every legacy no-argument signing call', async () => {
  const stub = getSignerStub(env, config);
  const { keys } = await stub.getJwks();
  const key = await importJWK(keys[0]);
  const claims = { ...config.manager.login, algorithms: ['ES256'] };
  const { payload: first } = await jwtVerify(await stub.signManagerToken(), key, claims);
  const { payload: second } = await jwtVerify(await stub.signManagerToken(), key, claims);
  expect(first.jti).toEqual(expect.any(String));
  expect(second.jti).toEqual(expect.any(String));
  expect(second.jti).not.toBe(first.jti);
  expect(first.exp).toBe((first.iat ?? 0) + 120);
  expect(second.exp).toBe((second.iat ?? 0) + 120);
});

it('uses one legacy signing call when the capability is absent and never replays it', async () => {
  const transient = Object.assign(new Error('legacy signing reply lost'), { retryable: true });
  const getJwks = vi.fn(async () => ({ keys: [] }));
  const signManagerToken = vi.fn().mockResolvedValueOnce('legacy').mockRejectedValueOnce(transient);
  const signManagerAssertion = vi.fn();
  const { signerEnv, getByName } = bindSigner(() => ({
    getJwks,
    signManagerToken,
    signManagerAssertion,
  }));

  expect(await signManagerAssertionForFill(signerEnv, config)).toBe('legacy');
  await expect(signManagerAssertionForFill(signerEnv, config)).rejects.toBe(transient);
  expect(getJwks.mock.calls).toEqual([['manager-assertion-v1'], ['manager-assertion-v1']]);
  expect(getByName).toHaveBeenCalledTimes(4);
  expect(signManagerToken).toHaveBeenCalledTimes(2);
  expect(signManagerToken).toHaveBeenCalledWith();
  expect(signManagerAssertion).not.toHaveBeenCalled();
});

it('never falls back to legacy signing if a retry reaches a downgraded signer', async () => {
  const unavailable = new TypeError('The RPC receiver does not implement "signManagerAssertion".');
  const signManagerAssertion = vi
    .fn()
    .mockRejectedValueOnce(Object.assign(new Error('signing reply lost'), { retryable: true }))
    .mockRejectedValueOnce(unavailable);
  const getJwks = vi.fn(async () => stableProtocol);
  const signManagerToken = vi.fn();
  const { signerEnv, getByName } = bindSigner(() => ({
    getJwks,
    signManagerAssertion,
    signManagerToken,
  }));

  await expect(signManagerAssertionForFill(signerEnv, config)).rejects.toBe(unavailable);
  expect(getByName).toHaveBeenCalledTimes(3);
  expect(getJwks).toHaveBeenCalledTimes(1);
  expect(signManagerAssertion).toHaveBeenCalledTimes(2);
  expect(signManagerToken).not.toHaveBeenCalled();
});

it.each([
  { flags: { retryable: true }, attempts: 3 },
  { flags: { retryable: true, overloaded: true }, attempts: 1 },
  { flags: { retryable: 'true' }, attempts: 1 },
  { flags: {}, attempts: 1 },
])(
  'limits signer failures with flags $flags to $attempts attempts',
  async ({ flags, attempts }) => {
    const error = Object.assign(new Error('signing failed'), flags);
    const signManagerAssertion = vi.fn().mockRejectedValue(error);
    const { signerEnv, getByName } = bindSigner(() => ({
      getJwks: async () => stableProtocol,
      signManagerAssertion,
    }));

    await expect(signManagerAssertionForFill(signerEnv, config)).rejects.toBe(error);
    expect(signManagerAssertion).toHaveBeenCalledTimes(attempts);
    expect(getByName).toHaveBeenCalledTimes(attempts + 1);
  }
);

it('shares a deadline between capability negotiation and signing', async () => {
  const capability = Promise.withResolvers<typeof stableProtocol>();
  const signing = Promise.withResolvers<string>();
  const signManagerAssertion = vi.fn(() => signing.promise);
  const { signerEnv } = bindSigner(() => ({
    getJwks: () => capability.promise,
    signManagerAssertion,
  }));

  vi.useFakeTimers();
  try {
    const settled = vi.fn<(result: unknown) => void>();
    void signManagerAssertionForFill(signerEnv, config).then(settled, settled);
    await vi.advanceTimersByTimeAsync(1_400);
    capability.resolve(stableProtocol);
    await vi.advanceTimersByTimeAsync(100);
    expect(settled).toHaveBeenCalledWith(expect.objectContaining({ name: 'TimeoutError' }));
    expect(signManagerAssertion).toHaveBeenCalledTimes(1);
    signing.resolve('late');
  } finally {
    vi.useRealTimers();
  }
});
