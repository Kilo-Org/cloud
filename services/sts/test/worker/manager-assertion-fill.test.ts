import { runInDurableObject } from 'cloudflare:test';
import { decodeJwt } from 'jose';
import { afterEach, expect, it } from 'vitest';
import { BundleDO } from '../../src/dos/BundleDO';
import { RefresherDO } from '../../src/dos/RefresherDO';
import type { SignerDO } from '../../src/dos/SignerDO';
import { getBundleStub, getRefresherStub } from '../../src/dos/stubs';
import { installManager, secret, stubOfflineNetwork } from './manager';
import { resetBundleObject, resetRefresherObject } from './reset';
import { config, env } from './test-env';

afterEach(stubOfflineNetwork);

it('recovers the manager assertion during a cold fill without repeating login or delivery', async () => {
  stubOfflineNetwork();
  await resetRefresherObject(getRefresherStub(env, config));
  await resetBundleObject(getBundleStub(env, config, 'o11y'));
  const bundle = getBundleStub(env, config, 'o11y');
  const manager = installManager({
    secrets: [secret('/workloads/o11y', 'O11Y_CF_AE_API_TOKEN', 'test-value')],
  });
  const attempts: Array<{
    stub: DurableObjectStub<SignerDO>;
    assertion: Parameters<SignerDO['signManagerAssertion']>[0];
  }> = [];
  const signers = new Proxy(env.STS_SIGNER_DO, {
    get(namespace, key, receiver) {
      if (key !== 'getByName') return Reflect.get(namespace, key, receiver);
      return (name: string) => {
        const stub = namespace.getByName(name);
        return new Proxy(stub, {
          get(target, method, receiver) {
            if (method !== 'signManagerAssertion') return Reflect.get(target, method, receiver);
            return async (assertion: Parameters<SignerDO['signManagerAssertion']>[0]) => {
              attempts.push({ stub, assertion });
              const signed = await target.signManagerAssertion(assertion);
              if (attempts.length === 1) {
                throw Object.assign(new Error('assertion reply lost'), { retryable: true });
              }
              return signed;
            };
          },
        });
      };
    },
  });
  const refreshers = new Proxy(env.STS_REFRESHER_DO, {
    get(namespace, key, receiver) {
      if (key !== 'getByName') return Reflect.get(namespace, key, receiver);
      return (name: string) => {
        const stub = namespace.getByName(name);
        return new Proxy(stub, {
          get(target, method, receiver) {
            // Do not let a background start race the deliberately cold fill.
            if (method === 'ensureStarted') return async () => {};
            if (method !== 'buildBundleV2') return Reflect.get(target, method, receiver);
            return (request: Parameters<RefresherDO['buildBundleV2']>[0]) =>
              runInDurableObject(stub, (_instance, state) =>
                new RefresherDO(state, { ...env, STS_SIGNER_DO: signers }).buildBundleV2(request)
              );
          },
        });
      };
    },
  });

  const result = await runInDurableObject(bundle, (_instance, state) =>
    new BundleDO(state, { ...env, STS_REFRESHER_DO: refreshers }).getBundle('o11y', 'staging', {})
  );
  expect(result).toMatchObject({
    status: 'ok',
    secrets: { O11Y_CF_AE_API_TOKEN: { value: 'test-value', version: 1 } },
  });
  expect(attempts).toHaveLength(2);
  expect(attempts[1]?.stub).not.toBe(attempts[0]?.stub);
  expect(attempts[1]?.assertion).toEqual(attempts[0]?.assertion);
  expect(manager.loginBodies).toHaveLength(1);
  const login = manager.loginBodies[0];
  if (
    typeof login !== 'object' ||
    login === null ||
    !('jwt' in login) ||
    typeof login.jwt !== 'string'
  ) {
    throw new Error('expected the manager login to carry an assertion');
  }
  expect(decodeJwt(login.jwt)).toMatchObject({
    jti: attempts[0]?.assertion.jti,
    iat: attempts[0]?.assertion.issuedAt,
  });
  expect(manager.reads).toHaveLength(2);
  expect(
    await runInDurableObject(
      bundle,
      (_instance, state) =>
        state.storage.sql.exec<{ count: number }>('SELECT COUNT(*) AS count FROM audit_event').one()
          .count
    )
  ).toBe(1);
});
