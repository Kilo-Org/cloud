import { runInDurableObject } from 'cloudflare:test';
import { decodeJwt } from 'jose';
import { afterEach, expect, it } from 'vitest';
import { BundleDO, RefresherDO } from '../fixtures/worker';
import type { SignerDO } from '../../src/dos/SignerDO';
import { getBundleStub, getRefresherStub } from '../../src/dos/stubs';
import { installManager, secret, stubOfflineNetwork } from './manager';
import { resetBundleObject, resetRefresherObject } from './reset';
import { config, env, workerBindingDigest } from './test-env';

afterEach(stubOfflineNetwork);

it('does not replay a manager assertion whose reply was lost', async () => {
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

  // One application attempt: a retryable transport failure is not replayed. The refresher records
  // the manager failure and reports unavailable, so the empty object waits the manager interval.
  expect(
    await runInDurableObject(bundle, (_instance, state) =>
      new BundleDO(state, { ...env, STS_REFRESHER_DO: refreshers }).getBundle(
        'o11y',
        'development',
        {},
        null,
        workerBindingDigest
      )
    )
  ).toEqual({
    status: 'unavailable',
    reason: 'manager_unreachable_no_copy',
    retryAfterSeconds: 60,
  });
  expect(attempts).toHaveLength(1);
  expect(manager.loginBodies).toHaveLength(0);
  expect(manager.reads).toHaveLength(0);

  // The failed read recorded the refresher's backoff; the next read after it is a new fill, and
  // its assertion is a fresh identity rather than a replay of the lost one.
  await runInDurableObject(getRefresherStub(env, config), (_instance, state) => {
    state.storage.sql.exec(
      'UPDATE refresher_state SET failures = 0, next_refresh_at = 0 WHERE id = 1'
    );
  });
  expect(
    await runInDurableObject(bundle, (_instance, state) =>
      new BundleDO(state, { ...env, STS_REFRESHER_DO: refreshers }).getBundle(
        'o11y',
        'development',
        {},
        null,
        workerBindingDigest
      )
    )
  ).toMatchObject({
    status: 'ok',
    secrets: { O11Y_CF_AE_API_TOKEN: { value: 'test-value', version: 1 } },
  });
  expect(attempts).toHaveLength(2);
  expect(attempts[1]?.assertion.jti).not.toBe(attempts[0]?.assertion.jti);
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
    jti: attempts[1]?.assertion.jti,
    iat: attempts[1]?.assertion.issuedAt,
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
