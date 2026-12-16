import {
  createExecutionContext,
  createScheduledController,
  runInDurableObject,
} from 'cloudflare:test';
import { afterEach, expect, it, vi } from 'vitest';
import worker from '../src';
import { getRegistryDOStub } from '../src/dos/RegistryDO';
import { getSignerDOStub, SignerDO } from '../src/dos/SignerDO';
import { getStreamDOStub } from '../src/dos/StreamDO';
import { getVerifierCoordinatorStub, getVerifierDOStub, VerifierDO } from '../src/dos/VerifierDO';
import {
  auditDoJurisdiction,
  auditRegistryNs,
  auditSignerNs,
  auditStreamNs,
  auditVerifierNs,
  type Env,
} from '../src/env';
import { env, uniqueStream } from './helpers';

const PUBLIC_KEY = {
  kty: 'OKP' as const,
  crv: 'Ed25519' as const,
  x: 'test-public',
  kid: 'test-kid',
  use: 'sig' as const,
  alg: 'EdDSA' as const,
};

afterEach(() => {
  vi.restoreAllMocks();
});

it('stub helpers name the same objects as the idFromName routing they replaced', () => {
  const stream = uniqueStream('stub-identity');
  expect(getRegistryDOStub(env).id.equals(env.AUDIT_REGISTRY.idFromName('registry'))).toBe(true);
  expect(getSignerDOStub(env).id.equals(env.AUDIT_SIGNER.idFromName('checkpoint-signer'))).toBe(
    true
  );
  expect(getStreamDOStub(env, stream).id.equals(env.AUDIT_STREAM.idFromName(stream))).toBe(true);
  expect(
    getVerifierDOStub(env, stream).id.equals(env.AUDIT_VERIFIER.idFromName(`holes:${stream}`))
  ).toBe(true);
  expect(getVerifierCoordinatorStub(env).id.equals(env.AUDIT_VERIFIER.idFromName('verifier'))).toBe(
    true
  );
});

/** A namespace that records how it was opened; its `'eu'` view returns real matching ids when backed by `realNs`. */
function recordingNamespace(realNs?: { idFromName(name: string): DurableObjectId }) {
  const calls = {
    jurisdiction: [] as string[],
    getByName: [] as string[],
    idFromName: [] as string[],
  };
  const eu = {
    idFromName(name: string) {
      calls.idFromName.push(name);
      return realNs ? realNs.idFromName(name) : { equals: () => true };
    },
    getByName(name: string) {
      calls.getByName.push(name);
      return {
        jurisdiction: 'eu',
        name,
        resumeLegacyDrain: async () => undefined,
        legacyFloor: async () => 0,
        legacyHead: async () => undefined,
        noteCustodyStream: async () => undefined,
        custodyCounts: async () => ({ hotCopyParked: 0, axiomOwed: 0 }),
        publicKeys: async () => [],
        holeCustody: async () => ({ unresolvedHoles: 0, complete: false }),
      };
    },
  };
  const base = {
    idFromName(name: string) {
      calls.idFromName.push(name);
      return realNs ? realNs.idFromName(`base-mismatch:${name}`) : { equals: () => false };
    },
    getByName(name: string) {
      calls.getByName.push(name);
      return { jurisdiction: 'base', name };
    },
    jurisdiction(next: string) {
      calls.jurisdiction.push(next);
      return eu;
    },
  };
  return { base, eu, calls };
}

function euEnv(overrides: Record<string, unknown>): Env {
  return { ...env, AUDIT_DO_JURISDICTION: 'eu', ...overrides } as unknown as Env;
}

it('unset, empty, and none jurisdictions return the exact base namespaces with identical ids', () => {
  const stream = uniqueStream('jurisdiction-none');
  for (const value of [undefined, '', 'none'] as const) {
    const candidate = { ...env, AUDIT_DO_JURISDICTION: value };
    expect(auditDoJurisdiction(candidate)).toBe('none');
    expect(auditStreamNs(candidate)).toBe(env.AUDIT_STREAM);
    expect(auditRegistryNs(candidate)).toBe(env.AUDIT_REGISTRY);
    expect(auditSignerNs(candidate)).toBe(env.AUDIT_SIGNER);
    expect(auditVerifierNs(candidate)).toBe(env.AUDIT_VERIFIER);
    expect(getStreamDOStub(candidate, stream).id.equals(env.AUDIT_STREAM.idFromName(stream))).toBe(
      true
    );
    expect(getRegistryDOStub(candidate).id.equals(env.AUDIT_REGISTRY.idFromName('registry'))).toBe(
      true
    );
    expect(
      getSignerDOStub(candidate).id.equals(env.AUDIT_SIGNER.idFromName('checkpoint-signer'))
    ).toBe(true);
    expect(
      getVerifierDOStub(candidate, stream).id.equals(
        env.AUDIT_VERIFIER.idFromName(`holes:${stream}`)
      )
    ).toBe(true);
    expect(
      getVerifierCoordinatorStub(candidate).id.equals(env.AUDIT_VERIFIER.idFromName('verifier'))
    ).toBe(true);
  }
});

it('eu jurisdiction opens every namespace through jurisdiction(eu) for stub routing', () => {
  const streamNs = recordingNamespace();
  const registryNs = recordingNamespace();
  const signerNs = recordingNamespace();
  const verifierNs = recordingNamespace();
  const candidate = euEnv({
    AUDIT_STREAM: streamNs.base,
    AUDIT_REGISTRY: registryNs.base,
    AUDIT_SIGNER: signerNs.base,
    AUDIT_VERIFIER: verifierNs.base,
  });
  expect(auditDoJurisdiction(candidate)).toBe('eu');
  expect(auditStreamNs(candidate)).toBe(streamNs.eu);
  expect(auditRegistryNs(candidate)).toBe(registryNs.eu);
  expect(auditSignerNs(candidate)).toBe(signerNs.eu);
  expect(auditVerifierNs(candidate)).toBe(verifierNs.eu);

  const stream = uniqueStream('jurisdiction-eu');
  expect(getStreamDOStub(candidate, stream)).toMatchObject({ jurisdiction: 'eu', name: stream });
  expect(getRegistryDOStub(candidate)).toMatchObject({ jurisdiction: 'eu', name: 'registry' });
  expect(getSignerDOStub(candidate)).toMatchObject({
    jurisdiction: 'eu',
    name: 'checkpoint-signer',
  });
  expect(getVerifierDOStub(candidate, stream)).toMatchObject({
    jurisdiction: 'eu',
    name: `holes:${stream}`,
  });
  expect(getVerifierCoordinatorStub(candidate)).toMatchObject({
    jurisdiction: 'eu',
    name: 'verifier',
  });
  for (const ns of [streamNs, registryNs, signerNs, verifierNs]) {
    expect(ns.calls.jurisdiction).toContain('eu');
  }
});

it('eu jurisdiction routes the VerifierDO identity guard through the eu sub-namespace', async () => {
  const stream = uniqueStream('jurisdiction-eu-verifier');
  const verifierNs = recordingNamespace(env.AUDIT_VERIFIER);
  const stub = getVerifierDOStub(env, stream);
  await runInDurableObject(stub, async instance => {
    Object.defineProperty(instance, 'env', {
      configurable: true,
      value: euEnv({
        AUDIT_VERIFIER: verifierNs.base,
        AUDIT_STREAM: recordingNamespace().base,
        AUDIT_REGISTRY: recordingNamespace().base,
      }),
    });
    try {
      await instance.check(stream);
    } finally {
      Object.defineProperty(instance, 'env', { value: env });
    }
  });
  expect(verifierNs.calls.jurisdiction).toEqual(['eu']);
  expect(verifierNs.calls.idFromName).toEqual([`holes:${stream}`]);
});

it('eu jurisdiction routes the StreamDO ownsStream guard through the eu sub-namespace', async () => {
  const stream = uniqueStream('jurisdiction-eu-stream');
  const streamNs = recordingNamespace(env.AUDIT_STREAM);
  const stub = getStreamDOStub(env, stream);
  await runInDurableObject(stub, async (instance, state) => {
    Object.defineProperty(instance, 'env', {
      configurable: true,
      value: euEnv({
        AUDIT_STREAM: streamNs.base,
        AUDIT_REGISTRY: recordingNamespace().base,
      }),
    });
    try {
      await instance.resumeLegacyDrain(stream);
    } finally {
      Object.defineProperty(instance, 'env', { value: env });
    }
    expect(await state.storage.get('legacy_stream')).toBe(stream);
  });
  expect(streamNs.calls.jurisdiction.length).toBeGreaterThan(0);
  expect(streamNs.calls.jurisdiction.every(next => next === 'eu')).toBe(true);
  expect(streamNs.calls.idFromName).toContain(stream);
});

it('invalid AUDIT_DO_JURISDICTION values fail closed', () => {
  for (const value of ['us', 'EU', 'europe', ' none']) {
    const candidate = { ...env, AUDIT_DO_JURISDICTION: value };
    expect(() => auditDoJurisdiction(candidate)).toThrow('invalid AUDIT_DO_JURISDICTION');
    expect(() => auditStreamNs(candidate)).toThrow('invalid AUDIT_DO_JURISDICTION');
    expect(() => auditRegistryNs(candidate)).toThrow('invalid AUDIT_DO_JURISDICTION');
    expect(() => auditSignerNs(candidate)).toThrow('invalid AUDIT_DO_JURISDICTION');
    expect(() => auditVerifierNs(candidate)).toThrow('invalid AUDIT_DO_JURISDICTION');
    expect(() => getRegistryDOStub(candidate)).toThrow('invalid AUDIT_DO_JURISDICTION');
  }
});

it('coordinator helper reaches the stored sweep cursor of the existing coordinator object', async () => {
  const legacy = env.AUDIT_VERIFIER.get(env.AUDIT_VERIFIER.idFromName('verifier'));
  try {
    await getVerifierCoordinatorStub(env).writeSweepCursor('cursor-1');
    expect(await legacy.readSweepCursor()).toBe('cursor-1');
  } finally {
    await getVerifierCoordinatorStub(env).writeSweepCursor(undefined);
  }
});

it('repeats the marked registry floor read for an absent and a stored floor, writing nothing', async () => {
  const stub = getRegistryDOStub(env);
  const stream = uniqueStream('floor');
  expect(await stub.legacyFloor(stream)).toBe(0);
  expect(await stub.legacyFloor(stream)).toBe(0);

  await runInDurableObject(stub, (_instance, state) =>
    state.storage.put(`head:${stream}`, { seq: 42 })
  );
  try {
    expect(await stub.legacyFloor(stream)).toBe(42);
    expect(await stub.legacyFloor(stream)).toBe(42);
    const keys = await runInDurableObject(stub, async (_instance, state) => [
      ...(await state.storage.list()).keys(),
    ]);
    expect(keys).toEqual([`head:${stream}`]);
  } finally {
    await runInDurableObject(stub, (_instance, state) => state.storage.delete(`head:${stream}`));
  }
});

it('repeats the marked signer read with no key and with one key, leaving the stored bytes alone', async () => {
  const stub = getSignerDOStub(env);
  expect(await stub.publicKeys()).toEqual([]);
  expect(await stub.publicKeys()).toEqual([]);

  const stored = { publicKey: PUBLIC_KEY, pkcs8: 'test-private-placeholder' };
  await runInDurableObject(stub, (_instance, state) =>
    state.storage.put('checkpoint_signing_key', stored)
  );
  try {
    expect(await stub.publicKeys()).toEqual([PUBLIC_KEY]);
    expect(await stub.publicKeys()).toEqual([PUBLIC_KEY]);
    expect(
      await runInDurableObject(stub, (_instance, state) =>
        state.storage.get('checkpoint_signing_key')
      )
    ).toEqual(stored);
  } finally {
    await runInDurableObject(stub, (_instance, state) =>
      state.storage.delete('checkpoint_signing_key')
    );
  }
  expect(await stub.publicKeys()).toEqual([]);
});

it('repeats the marked sweep cursor read with no cursor and with one cursor', async () => {
  const stub = getVerifierCoordinatorStub(env);
  await stub.writeSweepCursor(undefined);
  expect(await stub.readSweepCursor()).toBeUndefined();
  expect(await stub.readSweepCursor()).toBeUndefined();

  try {
    await stub.writeSweepCursor('cursor-2');
    expect(await stub.readSweepCursor()).toBe('cursor-2');
    expect(await stub.readSweepCursor()).toBe('cursor-2');
  } finally {
    await stub.writeSweepCursor(undefined);
  }
});

it('the keys route makes one signer attempt when the object reports a retryable failure', async () => {
  const calls = vi
    .spyOn(SignerDO.prototype, 'publicKeys')
    .mockRejectedValue(Object.assign(new Error('object reset'), { retryable: true }));

  await expect(
    worker.fetch(
      new Request('https://relay.test/.well-known/audit-checkpoint-keys.json'),
      env,
      createExecutionContext()
    )
  ).rejects.toThrow('object reset');
  expect(calls).toHaveBeenCalledTimes(1);
});

it('the keys route makes one signer attempt when the object reports an overload', async () => {
  const calls = vi
    .spyOn(SignerDO.prototype, 'publicKeys')
    .mockRejectedValue(
      Object.assign(new Error('overloaded'), { retryable: true, overloaded: true })
    );

  await expect(
    worker.fetch(
      new Request('https://relay.test/.well-known/audit-checkpoint-keys.json'),
      env,
      createExecutionContext()
    )
  ).rejects.toThrow('overloaded');
  expect(calls).toHaveBeenCalledTimes(1);
});

it('the hourly sweep makes one cursor read attempt when the object reports a retryable failure', async () => {
  const calls = vi
    .spyOn(VerifierDO.prototype, 'readSweepCursor')
    .mockRejectedValue(Object.assign(new Error('object moved'), { retryable: true }));

  await expect(
    worker.scheduled(createScheduledController({ cron: '0 * * * *' }), env)
  ).rejects.toThrow('object moved');
  expect(calls).toHaveBeenCalledTimes(1);
});

it('the hourly sweep makes one cursor read attempt when the object reports an overload', async () => {
  const calls = vi
    .spyOn(VerifierDO.prototype, 'readSweepCursor')
    .mockRejectedValue(
      Object.assign(new Error('overloaded'), { retryable: true, overloaded: true })
    );

  await expect(
    worker.scheduled(createScheduledController({ cron: '0 * * * *' }), env)
  ).rejects.toThrow('overloaded');
  expect(calls).toHaveBeenCalledTimes(1);
});

it('the sweep writes the cursor once when the object reports a retryable failure', async () => {
  const writes = vi
    .spyOn(VerifierDO.prototype, 'writeSweepCursor')
    .mockRejectedValue(Object.assign(new Error('object reset'), { retryable: true }));

  await expect(
    worker.scheduled(createScheduledController({ cron: '0 * * * *' }), env)
  ).rejects.toThrow('object reset');
  expect(writes).toHaveBeenCalledTimes(1);
});
