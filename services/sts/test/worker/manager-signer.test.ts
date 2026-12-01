import { importJWK, jwtVerify } from 'jose';
import { expect, it } from 'vitest';
import { getSignerStub } from '../../src/dos/stubs';
import { config, env } from './test-env';

it('signs the same versioned assertion claims across repeated requests', async () => {
  const stub = getSignerStub(env, config);
  const { keys } = await stub.getJwks();
  const key = await importJWK(keys[0]);
  const identity = { jti: crypto.randomUUID(), issuedAt: Math.floor(Date.now() / 1000) };
  const claims = { ...config.manager.login, algorithms: ['ES256'] };
  const { payload: first } = await jwtVerify(
    await stub.signManagerAssertion(identity),
    key,
    claims
  );
  const { payload: next } = await jwtVerify(await stub.signManagerAssertion(identity), key, claims);
  expect(next).toEqual(first);
  expect(first).toMatchObject({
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
