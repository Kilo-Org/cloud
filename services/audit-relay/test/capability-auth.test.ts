import { createHmac } from 'node:crypto';
import { runInDurableObject } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  DO_CAPABILITY_BUCKET_MS,
  assertDoCapability,
  clearDoCapabilityCache,
  mintDoCapability,
  verifyDoCapability,
  type DoCapabilityEnv,
} from '../src/dos/capability-auth';
import { getRegistryDOStub, REGISTRY_DO_NAME } from '../src/dos/RegistryDO';
import { getStreamDOStub } from '../src/dos/StreamDO';
import {
  getVerifierCoordinatorStub,
  getVerifierDOStub,
  VERIFIER_COORDINATOR_NAME,
  verifierName,
} from '../src/dos/VerifierDO';
import { env, uniqueStream } from './helpers';

const CONFIGURED: DoCapabilityEnv = {
  AUDIT_ENVIRONMENT: 'production',
  AUDIT_RELAY_DO_CAPABILITY_SECRET: 'current-audit-relay-capability-secret-0123456789',
  AUDIT_RELAY_DO_CAPABILITY_SECRET_PREVIOUS: 'previous-audit-relay-capability-secret-012345678',
};

const ATTACKER_ENV: DoCapabilityEnv = {
  AUDIT_ENVIRONMENT: 'production',
  AUDIT_RELAY_DO_CAPABILITY_SECRET: 'attacker-audit-relay-capability-secret-012345678',
};

const PREVIOUS_ONLY_ENV: DoCapabilityEnv = {
  AUDIT_ENVIRONMENT: 'production',
  AUDIT_RELAY_DO_CAPABILITY_SECRET: CONFIGURED.AUDIT_RELAY_DO_CAPABILITY_SECRET_PREVIOUS,
};

function configureCapability(instance: object): void {
  Object.defineProperty(instance, 'env', { value: { ...env, ...CONFIGURED }, configurable: true });
}

async function mintValid(
  doClass: string,
  method: string,
  objectName: string,
  nowMs?: number
): Promise<string> {
  const token = await mintDoCapability(CONFIGURED, doClass, method, objectName, nowMs);
  if (token === undefined) throw new Error('expected valid capability to mint');
  return token;
}

async function mintForged(doClass: string, method: string, objectName: string): Promise<string> {
  const token = await mintDoCapability(ATTACKER_ENV, doClass, method, objectName);
  if (token === undefined) throw new Error('expected forged capability to mint');
  return token;
}

beforeEach(() => {
  clearDoCapabilityCache();
});

describe('audit-relay DO capability auth', () => {
  it('binds v1 HMAC-SHA256 capabilities to class, method, objectName, and 30s bucket', async () => {
    const now = 42 * DO_CAPABILITY_BUCKET_MS;
    const token = await mintValid('RegistryDO', 'listCustodyStreams', REGISTRY_DO_NAME, now);
    const expected = createHmac('sha256', CONFIGURED.AUDIT_RELAY_DO_CAPABILITY_SECRET!)
      .update(`audit-relay-do-v1\nRegistryDO\nlistCustodyStreams\n${REGISTRY_DO_NAME}\n42`)
      .digest('base64url');
    expect(token).toBe(`v1.${expected}`);

    expect(
      (
        await verifyDoCapability(
          CONFIGURED,
          'RegistryDO',
          'listCustodyStreams',
          REGISTRY_DO_NAME,
          token,
          now
        )
      ).mode
    ).toBe('verified');
    // Adjacent buckets (+/- 1) are accepted; +/- 2 buckets are expired/rejected.
    expect(
      (
        await verifyDoCapability(
          CONFIGURED,
          'RegistryDO',
          'listCustodyStreams',
          REGISTRY_DO_NAME,
          token,
          now + DO_CAPABILITY_BUCKET_MS
        )
      ).mode
    ).toBe('verified');
    expect(
      (
        await verifyDoCapability(
          CONFIGURED,
          'RegistryDO',
          'listCustodyStreams',
          REGISTRY_DO_NAME,
          token,
          now - DO_CAPABILITY_BUCKET_MS
        )
      ).mode
    ).toBe('verified');
    expect(
      (
        await verifyDoCapability(
          CONFIGURED,
          'RegistryDO',
          'listCustodyStreams',
          REGISTRY_DO_NAME,
          token,
          now + 2 * DO_CAPABILITY_BUCKET_MS
        )
      ).mode
    ).toBe('refused');
    expect(
      (
        await verifyDoCapability(
          CONFIGURED,
          'RegistryDO',
          'listCustodyStreams',
          REGISTRY_DO_NAME,
          token,
          now - 2 * DO_CAPABILITY_BUCKET_MS
        )
      ).mode
    ).toBe('refused');

    // Wrong class, wrong method, wrong objectName, forged secret, and missing token are refused.
    expect(
      (
        await verifyDoCapability(
          CONFIGURED,
          'StreamDO',
          'listCustodyStreams',
          REGISTRY_DO_NAME,
          token,
          now
        )
      ).mode
    ).toBe('refused');
    expect(
      (
        await verifyDoCapability(
          CONFIGURED,
          'RegistryDO',
          'noteCustodyStream',
          REGISTRY_DO_NAME,
          token,
          now
        )
      ).mode
    ).toBe('refused');
    expect(
      (
        await verifyDoCapability(
          CONFIGURED,
          'RegistryDO',
          'listCustodyStreams',
          'other-object',
          token,
          now
        )
      ).mode
    ).toBe('refused');
    expect(
      (
        await verifyDoCapability(
          ATTACKER_ENV,
          'RegistryDO',
          'listCustodyStreams',
          REGISTRY_DO_NAME,
          token,
          now
        )
      ).mode
    ).toBe('refused');
    expect(
      (
        await verifyDoCapability(
          CONFIGURED,
          'RegistryDO',
          'listCustodyStreams',
          REGISTRY_DO_NAME,
          undefined,
          now
        )
      ).mode
    ).toBe('refused');
  });

  it('supports verify-only rotation via AUDIT_RELAY_DO_CAPABILITY_SECRET_PREVIOUS', async () => {
    const now = 100 * DO_CAPABILITY_BUCKET_MS;
    const prevToken = await mintDoCapability(
      PREVIOUS_ONLY_ENV,
      'RegistryDO',
      'listCustodyStreams',
      REGISTRY_DO_NAME,
      now
    );
    expect(prevToken).toBeDefined();
    expect(
      (
        await verifyDoCapability(
          CONFIGURED,
          'RegistryDO',
          'listCustodyStreams',
          REGISTRY_DO_NAME,
          prevToken,
          now
        )
      ).mode
    ).toBe('verified');
  });

  it('stays zero-downtime when secret is unset and fails closed when malformed in any environment', async () => {
    const prodUnset: DoCapabilityEnv = { AUDIT_ENVIRONMENT: 'production' };
    expect(
      await mintDoCapability(prodUnset, 'RegistryDO', 'listCustodyStreams', REGISTRY_DO_NAME)
    ).toBeUndefined();
    expect(
      await verifyDoCapability(
        prodUnset,
        'RegistryDO',
        'listCustodyStreams',
        REGISTRY_DO_NAME,
        undefined
      )
    ).toEqual({ mode: 'legacy', reason: 'unconfigured' });

    const devMalformed: DoCapabilityEnv = {
      AUDIT_ENVIRONMENT: 'development',
      AUDIT_RELAY_DO_CAPABILITY_SECRET: 'too-short',
    };
    await expect(
      mintDoCapability(devMalformed, 'RegistryDO', 'listCustodyStreams', REGISTRY_DO_NAME)
    ).rejects.toThrow(/missing or malformed/);
    await expect(
      assertDoCapability(
        devMalformed,
        'RegistryDO',
        'listCustodyStreams',
        REGISTRY_DO_NAME,
        undefined
      )
    ).rejects.toThrow(/capability refused/);

    const devUnset: DoCapabilityEnv = { AUDIT_ENVIRONMENT: 'development' };
    expect(
      await mintDoCapability(devUnset, 'RegistryDO', 'listCustodyStreams', REGISTRY_DO_NAME)
    ).toBeUndefined();
    expect(
      (
        await verifyDoCapability(
          devUnset,
          'RegistryDO',
          'listCustodyStreams',
          REGISTRY_DO_NAME,
          undefined
        )
      ).mode
    ).toBe('legacy');
  });

  it('enforces capabilities on RegistryDO RPCs when AUDIT_RELAY_DO_CAPABILITY_SECRET is set', async () => {
    const stream = uniqueStream('cap-registry');
    await runInDurableObject(getRegistryDOStub(env), async instance => {
      configureCapability(instance);

      const noteCap = await mintValid('RegistryDO', 'noteCustodyStream', REGISTRY_DO_NAME);
      await instance.noteCustodyStream(stream, noteCap);

      const listCap = await mintValid('RegistryDO', 'listCustodyStreams', REGISTRY_DO_NAME);
      expect(await instance.listCustodyStreams(listCap)).toContain(stream);

      const readCursorCap = await mintValid(
        'RegistryDO',
        'readInfisicalAuditCursor',
        REGISTRY_DO_NAME
      );
      const cursor = await instance.readInfisicalAuditCursor(readCursorCap);
      const writeCursorCap = await mintValid(
        'RegistryDO',
        'writeInfisicalAuditCursor',
        REGISTRY_DO_NAME
      );
      await instance.writeInfisicalAuditCursor(cursor, writeCursorCap);

      // Missing, forged, wrong-method, wrong-object-name, and expired tokens are rejected.
      await expect(instance.listCustodyStreams()).rejects.toThrow(/capability refused/);
      await expect(
        instance.listCustodyStreams(
          await mintForged('RegistryDO', 'listCustodyStreams', REGISTRY_DO_NAME)
        )
      ).rejects.toThrow(/capability refused/);
      await expect(instance.listCustodyStreams(noteCap)).rejects.toThrow(/capability refused/);
      await expect(
        instance.listCustodyStreams(
          await mintValid('RegistryDO', 'listCustodyStreams', 'wrong-registry')
        )
      ).rejects.toThrow(/capability refused/);
      await expect(
        instance.listCustodyStreams(
          await mintValid(
            'RegistryDO',
            'listCustodyStreams',
            REGISTRY_DO_NAME,
            Date.now() - 3 * DO_CAPABILITY_BUCKET_MS
          )
        )
      ).rejects.toThrow(/capability refused/);
    });
  });

  it('enforces capabilities on StreamDO RPCs when AUDIT_RELAY_DO_CAPABILITY_SECRET is set', async () => {
    const stream = uniqueStream('cap-stream');
    await runInDurableObject(getStreamDOStub(env, stream), async instance => {
      configureCapability(instance);

      const countsCap = await mintValid('StreamDO', 'custodyCounts', stream);
      expect(await instance.custodyCounts(stream, countsCap)).toEqual({
        hotCopyParked: 0,
        axiomOwed: 0,
      });

      const resumeCap = await mintValid('StreamDO', 'resumeLegacyDrain', stream);
      await instance.resumeLegacyDrain(stream, resumeCap);

      // Missing, forged, wrong-method, wrong-object-name, and expired tokens are rejected.
      await expect(instance.custodyCounts(stream)).rejects.toThrow(/capability refused/);
      await expect(
        instance.custodyCounts(stream, await mintForged('StreamDO', 'custodyCounts', stream))
      ).rejects.toThrow(/capability refused/);
      await expect(instance.custodyCounts(stream, resumeCap)).rejects.toThrow(/capability refused/);
      await expect(
        instance.custodyCounts(
          stream,
          await mintValid('StreamDO', 'custodyCounts', `${stream}-other`)
        )
      ).rejects.toThrow(/capability refused/);
      await expect(
        instance.custodyCounts(
          stream,
          await mintValid(
            'StreamDO',
            'custodyCounts',
            stream,
            Date.now() - 3 * DO_CAPABILITY_BUCKET_MS
          )
        )
      ).rejects.toThrow(/capability refused/);
    });
  });

  it('enforces capabilities on VerifierDO coordinator and per-stream RPCs when secret is set', async () => {
    await runInDurableObject(getVerifierCoordinatorStub(env), async instance => {
      configureCapability(instance);

      const writeCap = await mintValid('VerifierDO', 'writeSweepCursor', VERIFIER_COORDINATOR_NAME);
      await instance.writeSweepCursor('cursor-1', writeCap);

      const readCap = await mintValid('VerifierDO', 'readSweepCursor', VERIFIER_COORDINATOR_NAME);
      expect(await instance.readSweepCursor(readCap)).toBe('cursor-1');

      // Missing, forged, wrong-method, wrong-object-name, and expired tokens are rejected.
      await expect(instance.readSweepCursor()).rejects.toThrow(/capability refused/);
      await expect(
        instance.readSweepCursor(
          await mintForged('VerifierDO', 'readSweepCursor', VERIFIER_COORDINATOR_NAME)
        )
      ).rejects.toThrow(/capability refused/);
      await expect(instance.readSweepCursor(writeCap)).rejects.toThrow(/capability refused/);
      await expect(
        instance.readSweepCursor(
          await mintValid('VerifierDO', 'readSweepCursor', 'wrong-coordinator')
        )
      ).rejects.toThrow(/capability refused/);
      await expect(
        instance.readSweepCursor(
          await mintValid(
            'VerifierDO',
            'readSweepCursor',
            VERIFIER_COORDINATOR_NAME,
            Date.now() - 3 * DO_CAPABILITY_BUCKET_MS
          )
        )
      ).rejects.toThrow(/capability refused/);

      await instance.writeSweepCursor(undefined, writeCap);
    });

    const stream = uniqueStream('cap-verifier');
    const objName = verifierName(stream);
    await runInDurableObject(getVerifierDOStub(env, stream), async instance => {
      configureCapability(instance);

      const floorCap = await mintValid('VerifierDO', 'legacyFloor', objName);
      expect(await instance.legacyFloor(stream, floorCap)).toBe(0);

      const custodyCap = await mintValid('VerifierDO', 'holeCustody', objName);
      expect((await instance.holeCustody(stream, custodyCap)).complete).toBe(false);

      await expect(instance.legacyFloor(stream)).rejects.toThrow(/capability refused/);
      await expect(
        instance.legacyFloor(stream, await mintForged('VerifierDO', 'legacyFloor', objName))
      ).rejects.toThrow(/capability refused/);
      await expect(instance.legacyFloor(stream, custodyCap)).rejects.toThrow(/capability refused/);
      await expect(
        instance.legacyFloor(stream, await mintValid('VerifierDO', 'legacyFloor', 'holes:other'))
      ).rejects.toThrow(/capability refused/);
      await expect(
        instance.legacyFloor(
          stream,
          await mintValid(
            'VerifierDO',
            'legacyFloor',
            objName,
            Date.now() - 3 * DO_CAPABILITY_BUCKET_MS
          )
        )
      ).rejects.toThrow(/capability refused/);
    });
  });
});
