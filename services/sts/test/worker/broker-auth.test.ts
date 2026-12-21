import { mintBrokerCallerProof, mintBrokerCallerProofV2 } from '@kilocode/sts-contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { verifyBrokerCaller } from '../../src/broker-auth';

const O11Y_KEY = 'o11y-broker-key-that-is-long-enough-0123456789';
const O11Y_PREVIOUS_KEY = 'o11y-previous-key-that-is-long-enough-0123456';
const UTS_KEY = 'uts-broker-key-that-is-long-enough-01234567890';
const NOW = 1_700_000_100_000;
const PROD = { environment: 'production', issuer: 'https://sts.kilo-sts.dev' } as const;
const LOCAL = { environment: 'development', issuer: 'http://localhost:8825' } as const;

function keysEnv(keys: Record<string, unknown> = { o11y: O11Y_KEY, uts: UTS_KEY }) {
  return { STS_BROKER_CALLER_HMAC_KEYS: JSON.stringify(keys) };
}

let infoSpy: ReturnType<typeof vi.spyOn>;
let warnSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('verifyBrokerCaller', () => {
  it('verifies v2 with the preimported previous key', async () => {
    const env = keysEnv({ o11y: [O11Y_KEY, O11Y_PREVIOUS_KEY] });
    const proof = await mintBrokerCallerProofV2(
      O11Y_PREVIOUS_KEY,
      'getBundle',
      'production',
      'o11y',
      NOW
    );
    await expect(verifyBrokerCaller(env, PROD, 'getBundle', 'o11y', proof, NOW)).resolves.toEqual({
      mode: 'verified',
      keySlot: 'previous',
    });
  });

  it.each([PROD, LOCAL, { ...LOCAL, issuer: 'https://sts.sts-test.invalid' }])(
    'refuses a missing key map in every environment ($environment, $issuer)',
    async config => {
      const proof = await mintBrokerCallerProof(
        O11Y_KEY,
        'getBundle',
        config.environment,
        'o11y',
        NOW
      );
      for (const presented of [undefined, proof]) {
        await expect(
          verifyBrokerCaller({}, config, 'getBundle', 'o11y', presented, NOW)
        ).resolves.toEqual({ mode: 'refused', reason: 'config_invalid' });
      }
    }
  );

  it.each([PROD, LOCAL])(
    'requires a valid proof with configured keys ($environment)',
    async config => {
      const env = keysEnv();
      const proof = await mintBrokerCallerProof(
        O11Y_KEY,
        'getBundle',
        config.environment,
        'o11y',
        NOW
      );
      await expect(
        verifyBrokerCaller(env, config, 'getBundle', 'o11y', proof, NOW)
      ).resolves.toEqual({ mode: 'verified', keySlot: 'current' });

      const wrongKey = await mintBrokerCallerProof(
        UTS_KEY,
        'getBundle',
        config.environment,
        'o11y',
        NOW
      );
      await expect(
        verifyBrokerCaller(env, config, 'getBundle', 'o11y', undefined, NOW)
      ).resolves.toEqual({ mode: 'refused', reason: 'missing_proof' });
      for (const presented of ['not-a-proof', wrongKey]) {
        await expect(
          verifyBrokerCaller(env, config, 'getBundle', 'o11y', presented, NOW)
        ).resolves.toEqual({ mode: 'refused', reason: 'invalid_proof' });
      }
    }
  );

  it('accepts both key slots during a production rotation and logs the matching slot', async () => {
    const env = keysEnv({ o11y: [O11Y_KEY, O11Y_PREVIOUS_KEY] });
    for (const [key, keySlot] of [
      [O11Y_KEY, 'current'],
      [O11Y_PREVIOUS_KEY, 'previous'],
    ] as const) {
      const proof = await mintBrokerCallerProof(key, 'mintTokens', 'production', 'o11y', NOW);
      await expect(
        verifyBrokerCaller(env, PROD, 'mintTokens', 'o11y', proof, NOW)
      ).resolves.toEqual({ mode: 'verified', keySlot });
      expect(infoSpy).toHaveBeenCalledWith('sts: broker caller proof verified', {
        event: 'sts.broker.caller_verified',
        caller: 'o11y',
        method: 'mintTokens',
        environment: 'production',
        keySlot,
      });
    }
  });

  it('refuses a proof bound to another caller even under the right key', async () => {
    const proof = await mintBrokerCallerProof(UTS_KEY, 'getBundle', 'production', 'o11y', NOW);
    await expect(
      verifyBrokerCaller(keysEnv(), PROD, 'getBundle', 'uts', proof, NOW)
    ).resolves.toEqual({
      mode: 'refused',
      reason: 'invalid_proof',
    });
  });

  it('refuses a caller missing from the key map', async () => {
    const env = keysEnv({ o11y: O11Y_KEY });
    const proof = await mintBrokerCallerProof(UTS_KEY, 'getBundle', 'production', 'uts', NOW);
    await expect(
      verifyBrokerCaller(env, PROD, 'getBundle', 'uts', undefined, NOW)
    ).resolves.toEqual({ mode: 'refused', reason: 'caller_unconfigured' });
    await expect(verifyBrokerCaller(env, PROD, 'getBundle', 'uts', proof, NOW)).resolves.toEqual({
      mode: 'refused',
      reason: 'caller_unconfigured',
    });
  });

  it('refuses a proof under a dropped previous key', async () => {
    const env = keysEnv({ o11y: [O11Y_KEY] });
    const previousProof = await mintBrokerCallerProof(
      O11Y_PREVIOUS_KEY,
      'mintTokens',
      'production',
      'o11y',
      NOW
    );
    await expect(
      verifyBrokerCaller(env, PROD, 'mintTokens', 'o11y', previousProof, NOW)
    ).resolves.toEqual({ mode: 'refused', reason: 'invalid_proof' });
    expect(warnSpy).toHaveBeenCalledWith('sts: broker caller proof refused', {
      event: 'sts.broker.caller_refused',
      caller: 'o11y',
      method: 'mintTokens',
      environment: 'production',
      reason: 'invalid_proof',
    });
  });

  it('keeps both staged keys accepted and refuses the new key after restoring the old single-key map', async () => {
    const staged = keysEnv({ o11y: [O11Y_KEY, O11Y_PREVIOUS_KEY] });
    const newProof = await mintBrokerCallerProof(O11Y_KEY, 'getBundle', 'production', 'o11y', NOW);
    const oldProof = await mintBrokerCallerProof(
      O11Y_PREVIOUS_KEY,
      'getBundle',
      'production',
      'o11y',
      NOW
    );
    await expect(
      verifyBrokerCaller(staged, PROD, 'getBundle', 'o11y', newProof, NOW)
    ).resolves.toEqual({ mode: 'verified', keySlot: 'current' });
    await expect(
      verifyBrokerCaller(staged, PROD, 'getBundle', 'o11y', oldProof, NOW)
    ).resolves.toEqual({ mode: 'verified', keySlot: 'previous' });
    const restored = keysEnv({ o11y: O11Y_PREVIOUS_KEY });
    await expect(
      verifyBrokerCaller(restored, PROD, 'getBundle', 'o11y', oldProof, NOW)
    ).resolves.toEqual({ mode: 'verified', keySlot: 'current' });
    await expect(
      verifyBrokerCaller(restored, PROD, 'getBundle', 'o11y', newProof, NOW)
    ).resolves.toEqual({ mode: 'refused', reason: 'invalid_proof' });
  });

  it('logs distinct reasons for a missing proof and an invalid proof', async () => {
    const env = keysEnv();
    await verifyBrokerCaller(env, PROD, 'getBundle', 'o11y', undefined, NOW);
    await verifyBrokerCaller(env, PROD, 'getBundle', 'o11y', 'not-a-proof', NOW);
    expect(warnSpy).toHaveBeenNthCalledWith(1, 'sts: broker caller proof refused', {
      event: 'sts.broker.caller_refused',
      caller: 'o11y',
      method: 'getBundle',
      environment: 'production',
      reason: 'missing_proof',
    });
    expect(warnSpy).toHaveBeenNthCalledWith(2, 'sts: broker caller proof refused', {
      event: 'sts.broker.caller_refused',
      caller: 'o11y',
      method: 'getBundle',
      environment: 'production',
      reason: 'invalid_proof',
    });
  });

  it.each(['', '{o11y', '[]', 'null', '42', JSON.stringify({ O11Y: O11Y_KEY, uts: UTS_KEY })])(
    'refuses a malformed map in every environment: %j',
    async rawKeys => {
      const env = { STS_BROKER_CALLER_HMAC_KEYS: rawKeys };
      for (const config of [PROD, LOCAL]) {
        const proof = await mintBrokerCallerProof(
          UTS_KEY,
          'secretCrudChallenge',
          config.environment,
          'uts',
          NOW
        );
        for (const presented of [undefined, proof]) {
          await expect(
            verifyBrokerCaller(env, config, 'secretCrudChallenge', 'uts', presented, NOW)
          ).resolves.toEqual({ mode: 'refused', reason: 'config_invalid' });
        }
      }
    }
  );

  it('refuses a malformed workload key without blocking a valid sibling', async () => {
    const env = keysEnv({ o11y: [O11Y_KEY, 'short'], uts: UTS_KEY });
    const o11yProof = await mintBrokerCallerProof(O11Y_KEY, 'getBundle', 'production', 'o11y', NOW);
    await expect(
      verifyBrokerCaller(env, PROD, 'getBundle', 'o11y', o11yProof, NOW)
    ).resolves.toEqual({ mode: 'refused', reason: 'config_invalid' });
    const utsProof = await mintBrokerCallerProof(
      UTS_KEY,
      'secretCrudChallenge',
      'production',
      'uts',
      NOW
    );
    await expect(
      verifyBrokerCaller(env, PROD, 'secretCrudChallenge', 'uts', utsProof, NOW)
    ).resolves.toEqual({ mode: 'verified', keySlot: 'current' });
  });

  it('caches the parsed caller key map per raw secret value and invalidates on rotation', async () => {
    const initialKey = 'rotation-initial-key-that-is-long-enough-0123456';
    const rotatedKey = 'rotation-next-key-that-is-long-enough-9876543210';
    const initialEnv = keysEnv({ o11y: initialKey, uts: UTS_KEY });
    const rotatedEnv = keysEnv({ o11y: rotatedKey, uts: UTS_KEY });
    const initialProof = await mintBrokerCallerProof(
      initialKey,
      'getBundle',
      'production',
      'o11y',
      NOW
    );
    const rotatedProof = await mintBrokerCallerProof(
      rotatedKey,
      'getBundle',
      'production',
      'o11y',
      NOW
    );

    const parseSpy = vi.spyOn(JSON, 'parse');
    await expect(
      verifyBrokerCaller(initialEnv, PROD, 'getBundle', 'o11y', initialProof, NOW)
    ).resolves.toEqual({ mode: 'verified', keySlot: 'current' });
    await expect(
      verifyBrokerCaller(initialEnv, PROD, 'getBundle', 'o11y', initialProof, NOW)
    ).resolves.toEqual({ mode: 'verified', keySlot: 'current' });
    expect(parseSpy).toHaveBeenCalledTimes(1);

    await expect(
      verifyBrokerCaller(rotatedEnv, PROD, 'getBundle', 'o11y', initialProof, NOW)
    ).resolves.toEqual({ mode: 'refused', reason: 'invalid_proof' });
    await expect(
      verifyBrokerCaller(rotatedEnv, PROD, 'getBundle', 'o11y', rotatedProof, NOW)
    ).resolves.toEqual({ mode: 'verified', keySlot: 'current' });
    expect(parseSpy).toHaveBeenCalledTimes(2);

    await expect(
      verifyBrokerCaller({}, PROD, 'getBundle', 'o11y', rotatedProof, NOW)
    ).resolves.toEqual({ mode: 'refused', reason: 'config_invalid' });
    await expect(
      verifyBrokerCaller(rotatedEnv, PROD, 'getBundle', 'o11y', rotatedProof, NOW)
    ).resolves.toEqual({ mode: 'verified', keySlot: 'current' });
    expect(parseSpy).toHaveBeenCalledTimes(3);
  });

  it('serves warm raw-key lookups without hashing or reparsing and invalidates on rotation', async () => {
    const keyA = 'warm-cache-key-a-that-is-long-enough-0123456789';
    const keyB = 'warm-cache-key-b-that-is-long-enough-9876543210';
    const envA = keysEnv({ o11y: keyA });
    const envB = keysEnv({ o11y: keyB });
    const proofA = await mintBrokerCallerProof(keyA, 'getBundle', 'production', 'o11y', NOW);
    const proofB = await mintBrokerCallerProof(keyB, 'getBundle', 'production', 'o11y', NOW);

    await expect(verifyBrokerCaller(envA, PROD, 'getBundle', 'o11y', proofA, NOW)).resolves.toEqual(
      { mode: 'verified', keySlot: 'current' }
    );

    const digestSpy = vi.spyOn(crypto.subtle, 'digest');
    const parseSpy = vi.spyOn(JSON, 'parse');

    for (let index = 0; index < 2; index += 1) {
      await expect(
        verifyBrokerCaller(envA, PROD, 'getBundle', 'o11y', proofA, NOW)
      ).resolves.toEqual({ mode: 'verified', keySlot: 'current' });
    }
    expect(digestSpy).not.toHaveBeenCalled();
    expect(parseSpy).not.toHaveBeenCalled();

    await expect(verifyBrokerCaller(envB, PROD, 'getBundle', 'o11y', proofB, NOW)).resolves.toEqual(
      { mode: 'verified', keySlot: 'current' }
    );
    expect(parseSpy).toHaveBeenCalledTimes(1);

    digestSpy.mockClear();
    parseSpy.mockClear();
    await expect(verifyBrokerCaller(envB, PROD, 'getBundle', 'o11y', proofB, NOW)).resolves.toEqual(
      { mode: 'verified', keySlot: 'current' }
    );
    expect(digestSpy).not.toHaveBeenCalled();
    expect(parseSpy).not.toHaveBeenCalled();
  });
  it('clears the cached config on an undefined raw key string and repopulates after recovery', async () => {
    const key = 'undefined-recovery-key-that-is-long-enough-0123456789';
    const env = keysEnv({ o11y: key });
    const proof = await mintBrokerCallerProof(key, 'getBundle', 'production', 'o11y', NOW);

    await expect(verifyBrokerCaller(env, PROD, 'getBundle', 'o11y', proof, NOW)).resolves.toEqual({
      mode: 'verified',
      keySlot: 'current',
    });
    await expect(verifyBrokerCaller({}, PROD, 'getBundle', 'o11y', proof, NOW)).resolves.toEqual({
      mode: 'refused',
      reason: 'config_invalid',
    });

    const parseSpy = vi.spyOn(JSON, 'parse');
    await expect(verifyBrokerCaller(env, PROD, 'getBundle', 'o11y', proof, NOW)).resolves.toEqual({
      mode: 'verified',
      keySlot: 'current',
    });
    expect(parseSpy).toHaveBeenCalledTimes(1);
  });

  it('shares a single cold-start parse between concurrent verifications', async () => {
    const coldKey = 'concurrent-cold-key-that-is-long-enough-0123456789';
    const env = keysEnv({ o11y: coldKey, uts: UTS_KEY });
    const proof = await mintBrokerCallerProof(coldKey, 'getBundle', 'production', 'o11y', NOW);
    const parseSpy = vi.spyOn(JSON, 'parse');
    const digestSpy = vi.spyOn(crypto.subtle, 'digest');

    const results = await Promise.all([
      verifyBrokerCaller(env, PROD, 'getBundle', 'o11y', proof, NOW),
      verifyBrokerCaller(env, PROD, 'getBundle', 'o11y', proof, NOW),
    ]);

    expect(results).toEqual([
      { mode: 'verified', keySlot: 'current' },
      { mode: 'verified', keySlot: 'current' },
    ]);
    expect(parseSpy).toHaveBeenCalledTimes(1);
    expect(digestSpy).not.toHaveBeenCalled();
  });

  it('retries parsing after a transient key import failure', async () => {
    const retryKey = 'retry-after-failure-key-that-is-long-enough-0123456789';
    const env = keysEnv({ o11y: retryKey });
    const proof = await mintBrokerCallerProof(retryKey, 'getBundle', 'production', 'o11y', NOW);
    const importKeySpy = vi.spyOn(crypto.subtle, 'importKey');
    importKeySpy.mockRejectedValueOnce(new Error('transient key import failure'));

    await expect(verifyBrokerCaller(env, PROD, 'getBundle', 'o11y', proof, NOW)).rejects.toThrow(
      'transient key import failure'
    );
    await expect(verifyBrokerCaller(env, PROD, 'getBundle', 'o11y', proof, NOW)).resolves.toEqual({
      mode: 'verified',
      keySlot: 'current',
    });
  });

  it('logs distinct refusal reasons for unconfigured callers, missing proofs, and invalid proofs', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const env = keysEnv({ o11y: O11Y_KEY });

    await verifyBrokerCaller(env, PROD, 'getBundle', 'uts', undefined, NOW);
    expect(warnSpy).toHaveBeenLastCalledWith(
      'sts: broker caller proof refused',
      expect.objectContaining({
        event: 'sts.broker.caller_refused',
        caller: 'uts',
        reason: 'caller_unconfigured',
      })
    );

    await verifyBrokerCaller(env, PROD, 'getBundle', 'o11y', undefined, NOW);
    expect(warnSpy).toHaveBeenLastCalledWith(
      'sts: broker caller proof refused',
      expect.objectContaining({
        event: 'sts.broker.caller_refused',
        caller: 'o11y',
        reason: 'missing_proof',
      })
    );

    const wrongProof = await mintBrokerCallerProof(UTS_KEY, 'getBundle', 'production', 'o11y', NOW);
    await verifyBrokerCaller(env, PROD, 'getBundle', 'o11y', wrongProof, NOW);
    expect(warnSpy).toHaveBeenLastCalledWith(
      'sts: broker caller proof refused',
      expect.objectContaining({
        event: 'sts.broker.caller_refused',
        caller: 'o11y',
        reason: 'invalid_proof',
      })
    );
  });
});
