import { calculateJwkThumbprint, exportJWK, generateKeyPair, importJWK, jwtVerify } from 'jose';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import {
  MANAGER_KEY_CURRENT_MS,
  MANAGER_KEY_PUBLISH_AHEAD_MS,
  MANAGER_KEY_RETIRED_GRACE_MS,
} from '../../src/constants';
import { getSignerStub } from '../../src/dos/stubs';
import {
  adoptLegacyManagerKey,
  advanceManagerKeyRing,
  currentManagerKey,
  publishedManagerJwks,
  type GeneratedManagerKey,
} from '../../src/tokens/manager-key-ring';
import { config, env } from './test-env';

it('adopts a legacy manager-signing-key entry for rollback safety and wipes it on rotation', async () => {
  const pair = await generateKeyPair('ES256', { extractable: true });
  const publicJwk = await exportJWK(pair.publicKey);
  const legacyKid = await calculateJwkThumbprint(publicJwk);
  const legacyRecord = {
    kid: legacyKid,
    privateJwk: JSON.stringify(await exportJWK(pair.privateKey)),
    publicJwk: JSON.stringify(publicJwk),
  };
  const stub = getSignerStub(env, config);
  await runInDurableObject(stub, (_instance, state) => {
    state.storage.kv.delete('manager-key-ring');
    state.storage.kv.put('manager-signing-key', legacyRecord);
  });
  await runInDurableObject(stub, (_instance, state) => {
    state.abort('restart-for-adoption');
  }).catch(() => {});
  const migrated = getSignerStub(env, config);
  const { keys } = await migrated.getJwks();
  expect(keys.map(k => k.kid)).toEqual([legacyKid]);
  // Legacy key stays during expand while still `current` so rollbacks do not flip the JWKS kid.
  const legacyWhileCurrent = await runInDurableObject(migrated, (_instance, state) =>
    state.storage.kv.get<{ kid: string }>('manager-signing-key')
  );
  expect(legacyWhileCurrent?.kid).toBe(legacyKid);

  // Once a newer ring key replaces it (simulated by seeding a different current ring key),
  // SignerDO wipes the retired legacy KV entry immediately on load.
  await runInDurableObject(migrated, (_instance, state) => {
    state.storage.kv.put('manager-signing-key', { ...legacyRecord, kid: 'retired-legacy-kid' });
  });
  await runInDurableObject(migrated, (_instance, state) => {
    state.abort('restart-for-wipe');
  }).catch(() => {});
  await getSignerStub(env, config).getJwks();
  const legacyAfterRetire = await runInDurableObject(
    getSignerStub(env, config),
    (_instance, state) => state.storage.kv.get('manager-signing-key')
  );
  expect(legacyAfterRetire).toBeUndefined();
});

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

describe('manager key-ring rotation', () => {
  async function gen(): Promise<GeneratedManagerKey> {
    const pair = await generateKeyPair('ES256', { extractable: true });
    const publicJwk = await exportJWK(pair.publicKey);
    return {
      kid: await calculateJwkThumbprint(publicJwk),
      privateJwk: JSON.stringify(await exportJWK(pair.privateKey)),
      publicJwk: JSON.stringify(publicJwk),
    };
  }

  it('adopts a legacy key, publishes next ahead, wipes retired private material, and prunes after grace', async () => {
    const t0 = 1_750_000_000_000;
    const legacy = await gen();
    let ring = adoptLegacyManagerKey(legacy, t0);
    expect(publishedManagerJwks(ring).keys.map(k => k.kid)).toEqual([legacy.kid]);

    // Inside 7-day publish-ahead window: generates and publishes `next`.
    const publishAt = t0 + MANAGER_KEY_CURRENT_MS - MANAGER_KEY_PUBLISH_AHEAD_MS;
    const afterPublish = await advanceManagerKeyRing(ring, publishAt, gen);
    expect(afterPublish.changed).toBe(true);
    ring = afterPublish.ring;
    expect(ring.keys).toHaveLength(2);
    expect(currentManagerKey(ring).kid).toBe(legacy.kid);
    const nextKid = ring.keys.find(k => k.state === 'next')?.kid;
    expect(nextKid).toBeDefined();
    expect(publishedManagerJwks(ring).keys.map(k => k.kid)).toEqual([legacy.kid, nextKid]);

    // At 30 days: promotes `next` to `current` and wipes the retired key's private JWK immediately.
    const rotateAt = t0 + MANAGER_KEY_CURRENT_MS;
    const afterRotate = await advanceManagerKeyRing(ring, rotateAt, gen);
    expect(afterRotate.changed).toBe(true);
    ring = afterRotate.ring;
    expect(currentManagerKey(ring).kid).toBe(nextKid);
    const retired = ring.keys.find(k => k.kid === legacy.kid);
    expect(retired?.state).toBe('retired');
    expect(retired?.privateJwk).toBeNull();
    // Still published during retired grace.
    expect(publishedManagerJwks(ring).keys.map(k => k.kid)).toContain(legacy.kid);

    // After retired grace: retired key leaves JWKS.
    const afterGrace = await advanceManagerKeyRing(
      ring,
      rotateAt + MANAGER_KEY_RETIRED_GRACE_MS,
      gen
    );
    expect(afterGrace.changed).toBe(true);
    expect(publishedManagerJwks(afterGrace.ring).keys.map(k => k.kid)).toEqual([nextKid]);
  });
});
