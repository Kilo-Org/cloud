import {
  calculateJwkThumbprint,
  decodeProtectedHeader,
  exportJWK,
  generateKeyPair,
  importJWK,
  jwtVerify,
} from 'jose';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
  type ManagerKeyRing,
} from '../../src/tokens/manager-key-ring';
import { config, env } from './test-env';

type SignerStub = ReturnType<typeof getSignerStub>;

async function resetSigner(): Promise<void> {
  const stub = getSignerStub(env, config);
  await runInDurableObject(stub, async (_instance, state) => {
    state.storage.kv.delete('manager-key-ring');
    state.storage.kv.delete('manager-signing-key');
    await state.storage.deleteAlarm();
  }).catch(() => undefined);
  await runInDurableObject(getSignerStub(env, config), (_instance, state) =>
    state.abort('test reset')
  ).catch(() => undefined);
}

async function seedLegacyKey(legacy: GeneratedManagerKey): Promise<void> {
  const stub = getSignerStub(env, config);
  await runInDurableObject(stub, async (_instance, state) => {
    state.storage.kv.delete('manager-key-ring');
    state.storage.kv.put('manager-signing-key', legacy);
    await state.storage.deleteAlarm();
  });
  await runInDurableObject(getSignerStub(env, config), (_instance, state) =>
    state.abort('seed legacy key')
  ).catch(() => undefined);
}

function storedRing(stub: SignerStub): Promise<ManagerKeyRing | undefined> {
  return runInDurableObject(stub, (_instance, state) =>
    state.storage.kv.get<ManagerKeyRing>('manager-key-ring')
  );
}

function storedLegacy(stub: SignerStub): Promise<{ kid: string } | undefined> {
  return runInDurableObject(stub, (_instance, state) =>
    state.storage.kv.get<{ kid: string }>('manager-signing-key')
  );
}

function storedAlarm(stub: SignerStub): Promise<number | null> {
  return runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
}

afterEach(async () => {
  vi.restoreAllMocks();
  await resetSigner();
});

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

  it('advances a warm signer through publish-ahead, activation, grace pruning, and next publication', async () => {
    const legacy = await gen();
    await seedLegacyKey(legacy);
    const t0 = Date.now() + 365 * 24 * 60 * 60 * 1000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(t0);
    const claims = { ...config.manager.login, algorithms: ['ES256'] };
    const warm = getSignerStub(env, config);

    const initial = await warm.getJwks();
    expect(initial.keys.map(k => k.kid)).toEqual([legacy.kid]);
    expect((await storedLegacy(warm))?.kid).toBe(legacy.kid);
    const publishAt = t0 + MANAGER_KEY_CURRENT_MS - MANAGER_KEY_PUBLISH_AHEAD_MS;
    expect(await storedAlarm(warm)).toBe(publishAt);

    // Publish-ahead: the warm instance's cached JWKS picks up `next`, keeps signing with
    // `current`, and retains the adopted legacy key so a rollback still finds it.
    clock.mockReturnValue(publishAt);
    await runInDurableObject(warm, instance => instance.alarm());
    const afterPublish = await warm.getJwks();
    const ringAfterPublish = await storedRing(warm);
    const next = ringAfterPublish?.keys.find(k => k.state === 'next');
    expect(next).toBeDefined();
    if (next === undefined) throw new Error('expected a publish-ahead key');
    expect(afterPublish.keys.map(k => k.kid)).toEqual([legacy.kid, next.kid]);
    expect(ringAfterPublish?.keys.find(k => k.state === 'current')?.kid).toBe(legacy.kid);
    expect((await storedLegacy(warm))?.kid).toBe(legacy.kid);
    const activationAt = t0 + MANAGER_KEY_CURRENT_MS;
    expect(await storedAlarm(warm)).toBe(activationAt);
    // Sign shortly before activation so the assertion is still in flight when verification runs
    // during retired grace; jose checks exp against the real clock unless given currentDate.
    const signedAt = activationAt - 60_000;
    clock.mockReturnValue(signedAt);
    const beforeRotation = await warm.signManagerAssertion({
      jti: crypto.randomUUID(),
      issuedAt: Math.floor(signedAt / 1000),
    });
    expect(decodeProtectedHeader(beforeRotation).kid).toBe(legacy.kid);
    await expect(
      jwtVerify(beforeRotation, await importJWK(initial.keys[0]), {
        ...claims,
        currentDate: new Date(signedAt),
      })
    ).resolves.toBeDefined();

    // Activation swaps the live signing key, wipes the retired private key, and deletes the
    // adopted legacy KV entry immediately while keeping the retired public key published.
    clock.mockReturnValue(activationAt);
    await runInDurableObject(warm, instance => instance.alarm());
    const ringAfterActivation = await storedRing(warm);
    expect(ringAfterActivation?.keys.find(k => k.state === 'current')?.kid).toBe(next.kid);
    expect(ringAfterActivation?.keys.find(k => k.kid === legacy.kid)).toMatchObject({
      state: 'retired',
      privateJwk: null,
    });
    expect(await storedLegacy(warm)).toBeUndefined();
    const duringGrace = await warm.getJwks();
    expect(duringGrace.keys.map(k => k.kid)).toEqual([legacy.kid, next.kid]);
    const retiredJwk = duringGrace.keys.find(k => k.kid === legacy.kid);
    const nextJwk = duringGrace.keys.find(k => k.kid === next.kid);
    expect(retiredJwk).toBeDefined();
    expect(nextJwk).toBeDefined();
    if (retiredJwk === undefined || nextJwk === undefined) {
      throw new Error('expected both ring keys during retired grace');
    }
    await expect(
      jwtVerify(beforeRotation, await importJWK(retiredJwk), {
        ...claims,
        currentDate: new Date(activationAt),
      })
    ).resolves.toBeDefined();
    const afterActivation = await warm.signManagerAssertion({
      jti: crypto.randomUUID(),
      issuedAt: Math.floor(activationAt / 1000),
    });
    expect(decodeProtectedHeader(afterActivation).kid).toBe(next.kid);
    await expect(
      jwtVerify(afterActivation, await importJWK(nextJwk), {
        ...claims,
        currentDate: new Date(activationAt),
      })
    ).resolves.toBeDefined();
    const graceEndsAt = activationAt + MANAGER_KEY_RETIRED_GRACE_MS;
    expect(await storedAlarm(warm)).toBe(graceEndsAt);

    // Grace expiry prunes the retired key from storage and invalidates the cached JWKS while
    // signing continues under the active key.
    clock.mockReturnValue(graceEndsAt);
    await runInDurableObject(warm, instance => instance.alarm());
    const afterGrace = await warm.getJwks();
    expect(afterGrace.keys.map(k => k.kid)).toEqual([next.kid]);
    const ringAfterGrace = await storedRing(warm);
    expect(ringAfterGrace?.keys).toHaveLength(1);
    expect(ringAfterGrace?.keys[0]).toMatchObject({ kid: next.kid, state: 'current' });
    const afterGraceToken = await warm.signManagerAssertion({
      jti: crypto.randomUUID(),
      issuedAt: Math.floor(graceEndsAt / 1000),
    });
    expect(decodeProtectedHeader(afterGraceToken).kid).toBe(next.kid);
    await expect(
      jwtVerify(afterGraceToken, await importJWK(nextJwk), {
        ...claims,
        currentDate: new Date(graceEndsAt),
      })
    ).resolves.toBeDefined();
    const nextPublishAt = t0 + 2 * MANAGER_KEY_CURRENT_MS - MANAGER_KEY_PUBLISH_AHEAD_MS;
    expect(await storedAlarm(warm)).toBe(nextPublishAt);

    // The next publish-ahead phase advances the alarm to that next key's activation.
    clock.mockReturnValue(nextPublishAt);
    await runInDurableObject(warm, instance => instance.alarm());
    const ringAfterNextPublish = await storedRing(warm);
    const secondNext = ringAfterNextPublish?.keys.find(k => k.state === 'next');
    expect(secondNext).toBeDefined();
    if (secondNext === undefined) throw new Error('expected the next publish-ahead key');
    expect(ringAfterNextPublish?.keys.find(k => k.state === 'current')?.kid).toBe(next.kid);
    const jwksAfterNextPublish = await warm.getJwks();
    expect(jwksAfterNextPublish.keys.map(k => k.kid)).toEqual([next.kid, secondNext.kid]);
    expect(await storedAlarm(warm)).toBe(secondNext.activatesAt);
  });

  it('advances due rotation transitions on direct RPC calls without waiting for the alarm', async () => {
    const t0 = Date.now() + 365 * 24 * 60 * 60 * 1000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(t0);
    const claims = { ...config.manager.login, algorithms: ['ES256'] };
    const warm = getSignerStub(env, config);

    const initial = await warm.getJwks();
    expect(initial.keys).toHaveLength(1);
    const initialKid = initial.keys[0].kid;

    // getJwks advances publish-ahead and refreshes the cached JWKS even before the alarm runs.
    const publishAt = t0 + MANAGER_KEY_CURRENT_MS - MANAGER_KEY_PUBLISH_AHEAD_MS;
    clock.mockReturnValue(publishAt);
    const published = await warm.getJwks();
    expect(published.keys).toHaveLength(2);
    const nextJwk = published.keys.find(k => k.kid !== initialKid);
    expect(nextJwk).toBeDefined();
    if (nextJwk === undefined) throw new Error('expected a published next key');
    expect((await storedRing(warm))?.keys.map(k => ({ kid: k.kid, state: k.state }))).toEqual([
      { kid: initialKid, state: 'current' },
      { kid: nextJwk.kid, state: 'next' },
    ]);

    // signManagerAssertion advances activation and immediately signs under the promoted kid.
    const activationAt = t0 + MANAGER_KEY_CURRENT_MS;
    clock.mockReturnValue(activationAt);
    const rotated = await warm.signManagerAssertion({
      jti: crypto.randomUUID(),
      issuedAt: Math.floor(activationAt / 1000),
    });
    expect(decodeProtectedHeader(rotated).kid).toBe(nextJwk.kid);
    await expect(jwtVerify(rotated, await importJWK(nextJwk), claims)).resolves.toBeDefined();
    const ringAfterActivation = await storedRing(warm);
    expect(ringAfterActivation?.keys.find(k => k.state === 'current')?.kid).toBe(nextJwk.kid);
    expect(ringAfterActivation?.keys.find(k => k.kid === initialKid)?.state).toBe('retired');
    expect((await warm.getJwks()).keys.map(k => k.kid)).toEqual([initialKid, nextJwk.kid]);

    // getJwks advances grace expiry and drops the retired key from the cached JWKS. The now-due
    // alarm stays armed until it runs, then advances scheduling to the next publish-ahead phase.
    const graceEndsAt = activationAt + MANAGER_KEY_RETIRED_GRACE_MS;
    clock.mockReturnValue(graceEndsAt);
    expect((await warm.getJwks()).keys.map(k => k.kid)).toEqual([nextJwk.kid]);
    expect((await storedRing(warm))?.keys.map(k => k.kid)).toEqual([nextJwk.kid]);
    expect(await storedAlarm(warm)).toBe(graceEndsAt);
    await runInDurableObject(warm, instance => instance.alarm());
    expect(await storedAlarm(warm)).toBe(
      t0 + 2 * MANAGER_KEY_CURRENT_MS - MANAGER_KEY_PUBLISH_AHEAD_MS
    );
  });
});
