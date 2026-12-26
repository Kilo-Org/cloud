import { afterEach, describe, expect, it, vi } from 'vitest';
import { assertDoCapability, doCapability } from './do-capability';

const SECRET_A = 'synthetic-do-capability-key-a-000000000001';
const SECRET_B = 'synthetic-do-capability-key-b-000000000002';
const SECRET_C = 'synthetic-do-capability-key-c-000000000003';
const PROOF_PATTERN = /^[A-Za-z0-9_-]{43}$/;

function objectId(name = 'object-1'): DurableObjectId {
  return { toString: () => name } as unknown as DurableObjectId;
}

function objectCtx(name = 'object-1'): Pick<DurableObjectState, 'id'> {
  return { id: objectId(name) } as unknown as Pick<DurableObjectState, 'id'>;
}

describe('do capability key cache', () => {
  afterEach(() => vi.restoreAllMocks());

  it('reuses the imported CryptoKey across repeated sign and verify calls for one secret', async () => {
    const importSpy = vi.spyOn(crypto.subtle, 'importKey');
    const env = { AUTO_ROUTING_DO_CAPABILITY_SECRET: SECRET_A };
    const id = objectId();
    const ctx = objectCtx();

    const [first] = await doCapability(env, 'AutoRoutingModeConfigDO', 'getMode', id);
    const [second] = await doCapability(env, 'AutoRoutingModeConfigDO', 'getMode', id);
    expect(first).toMatch(PROOF_PATTERN);
    expect(second).toMatch(PROOF_PATTERN);
    expect(importSpy).toHaveBeenCalledTimes(1);

    await expect(
      assertDoCapability(env, 'AutoRoutingModeConfigDO', 'getMode', ctx, first)
    ).resolves.toBeUndefined();
    await expect(
      assertDoCapability(env, 'AutoRoutingModeConfigDO', 'getMode', ctx, second)
    ).resolves.toBeUndefined();
    expect(importSpy).toHaveBeenCalledTimes(2);
  });

  it('verifies proofs from the previous secret after rotation and uses the new key for new proofs', async () => {
    const id = objectId();
    const ctx = objectCtx();
    const oldEnv = { AUTO_ROUTING_DO_CAPABILITY_SECRET: SECRET_A };
    const rotatedEnv = {
      AUTO_ROUTING_DO_CAPABILITY_SECRET: SECRET_B,
      AUTO_ROUTING_DO_CAPABILITY_SECRET_PREVIOUS: SECRET_A,
    };
    const newOnlyEnv = { AUTO_ROUTING_DO_CAPABILITY_SECRET: SECRET_B };

    const [oldProof] = await doCapability(oldEnv, 'AutoRoutingModeConfigDO', 'getMode', id);
    await expect(
      assertDoCapability(rotatedEnv, 'AutoRoutingModeConfigDO', 'getMode', ctx, oldProof)
    ).resolves.toBeUndefined();

    const [newProof] = await doCapability(rotatedEnv, 'AutoRoutingModeConfigDO', 'getMode', id);
    await expect(
      assertDoCapability(newOnlyEnv, 'AutoRoutingModeConfigDO', 'getMode', ctx, newProof)
    ).resolves.toBeUndefined();

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(
      assertDoCapability(newOnlyEnv, 'AutoRoutingModeConfigDO', 'getMode', ctx, oldProof)
    ).rejects.toThrow('capability refused');
    warn.mockRestore();
  });

  it('does not cache a rejected key import and retries on the next call', async () => {
    const importSpy = vi.spyOn(crypto.subtle, 'importKey');
    importSpy.mockRejectedValueOnce(new Error('transient import failure'));
    const env = { AUTO_ROUTING_DO_CAPABILITY_SECRET: SECRET_C };
    const id = objectId();

    await expect(doCapability(env, 'AutoRoutingModeConfigDO', 'getMode', id)).rejects.toThrow(
      'transient import failure'
    );
    const [proof] = await doCapability(env, 'AutoRoutingModeConfigDO', 'getMode', id);
    expect(proof).toMatch(PROOF_PATTERN);
    expect(importSpy).toHaveBeenCalledTimes(2);
  });
});
