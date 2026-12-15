import { mintBrokerCallerProof } from '@kilocode/sts-contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  brokerCallerConfig,
  verifyBrokerCaller,
  type BrokerCallerEnv,
} from '../../src/broker-auth';

const O11Y_KEY = 'o11y-broker-key-that-is-long-enough-0123456789';
const O11Y_PREVIOUS_KEY = 'o11y-previous-key-that-is-long-enough-0123456';
const UTS_KEY = 'uts-broker-key-that-is-long-enough-01234567890';
const NOW = 1_700_000_100_000;
const CONFIG = { environment: 'development' } as const;

function configuredEnv(overrides: BrokerCallerEnv = {}): BrokerCallerEnv {
  return {
    STS_BROKER_CALLER_HMAC_KEYS: JSON.stringify({ o11y: O11Y_KEY, uts: UTS_KEY }),
    ...overrides,
  };
}

let infoSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('brokerCallerConfig', () => {
  it('reads an untouched env as unconfigured', () => {
    expect(brokerCallerConfig({})).toEqual({ kind: 'unconfigured' });
    expect(
      brokerCallerConfig({
        STS_BROKER_CALLER_HMAC_KEYS: '',
        STS_BROKER_CALLER_AUTH_MODE: '',
        STS_BROKER_CALLER_ENFORCE_WORKLOADS: '',
      })
    ).toEqual({ kind: 'unconfigured' });
  });

  it('reads top-level breakage and an invalid mode as malformed', () => {
    expect(brokerCallerConfig({ STS_BROKER_CALLER_HMAC_KEYS: '{' })).toEqual({ kind: 'malformed' });
    expect(brokerCallerConfig({ STS_BROKER_CALLER_HMAC_KEYS: '[]' })).toEqual({
      kind: 'malformed',
    });
    expect(brokerCallerConfig({ STS_BROKER_CALLER_HMAC_KEYS: '42' })).toEqual({
      kind: 'malformed',
    });
    expect(
      brokerCallerConfig(configuredEnv({ STS_BROKER_CALLER_AUTH_MODE: 'permissive' }))
    ).toEqual({
      kind: 'malformed',
    });
  });

  it('reads an invalid workload name in the enforce list or the key map as malformed', () => {
    for (const enforce of ['O11Y', 'o11y;', 'o11y, bad name', '-o11y']) {
      expect(
        brokerCallerConfig(configuredEnv({ STS_BROKER_CALLER_ENFORCE_WORKLOADS: enforce }))
      ).toEqual({ kind: 'malformed' });
    }
    // An invalid enforce entry alone (no key map yet) is malformed too, never unconfigured.
    expect(brokerCallerConfig({ STS_BROKER_CALLER_ENFORCE_WORKLOADS: 'O11Y' })).toEqual({
      kind: 'malformed',
    });
    for (const workload of ['O11Y', 'o11y;', 'bad name', '']) {
      expect(
        brokerCallerConfig({
          STS_BROKER_CALLER_HMAC_KEYS: JSON.stringify({ [workload]: O11Y_KEY, uts: UTS_KEY }),
        })
      ).toEqual({ kind: 'malformed' });
    }
  });

  it('keeps one malformed entry per-workload and the valid siblings configured', () => {
    const parsed = brokerCallerConfig({
      STS_BROKER_CALLER_HMAC_KEYS: JSON.stringify({
        o11y: 'short',
        uts: UTS_KEY,
        'usage-ingest': 42,
        'audit-relay': [O11Y_KEY, 'short'],
      }),
    });
    if (parsed.kind !== 'configured') throw new Error(`expected configured, got ${parsed.kind}`);
    expect([...parsed.malformedWorkloads].sort()).toEqual(['audit-relay', 'o11y', 'usage-ingest']);
    expect(parsed.keys.get('uts')).toEqual([UTS_KEY]);
    expect(parsed.keys.has('o11y')).toBe(false);
    expect(parsed.mode).toBe('dual-accept');
  });
});

describe('verifyBrokerCaller rollout matrix', () => {
  it('allows every call while unconfigured, with or without a proof', async () => {
    await expect(
      verifyBrokerCaller({}, CONFIG, 'getBundle', 'o11y', undefined, NOW)
    ).resolves.toEqual({
      mode: 'legacy',
      reason: 'unconfigured',
    });
    // Caller-first rollout: a proof arriving before the STS key map must not break the call.
    const proof = await mintBrokerCallerProof(O11Y_KEY, 'getBundle', 'development', 'o11y', NOW);
    await expect(verifyBrokerCaller({}, CONFIG, 'getBundle', 'o11y', proof, NOW)).resolves.toEqual({
      mode: 'legacy',
      reason: 'unconfigured_with_token',
    });
  });

  it('dual-accepts an absent proof, verifies a valid one, and always refuses an invalid one', async () => {
    const env = configuredEnv();
    await expect(
      verifyBrokerCaller(env, CONFIG, 'getBundle', 'o11y', undefined, NOW)
    ).resolves.toEqual({
      mode: 'legacy',
      reason: 'absent',
    });
    const proof = await mintBrokerCallerProof(O11Y_KEY, 'getBundle', 'development', 'o11y', NOW);
    await expect(verifyBrokerCaller(env, CONFIG, 'getBundle', 'o11y', proof, NOW)).resolves.toEqual(
      {
        mode: 'verified',
      }
    );
    expect(infoSpy).toHaveBeenCalledWith('sts: broker caller proof verified', {
      event: 'sts.broker.caller_verified',
      caller: 'o11y',
      method: 'getBundle',
      environment: 'development',
    });
    const forged = await mintBrokerCallerProof(
      'attacker-held-key-that-is-long-enough-0123456',
      'getBundle',
      'development',
      'o11y',
      NOW
    );
    await expect(
      verifyBrokerCaller(env, CONFIG, 'getBundle', 'o11y', forged, NOW)
    ).resolves.toEqual({
      mode: 'refused',
    });
    await expect(
      verifyBrokerCaller(env, CONFIG, 'getBundle', 'o11y', 'not-a-proof', NOW)
    ).resolves.toEqual({ mode: 'refused' });
  });

  it('verifies a proof minted under the previous key during a rotation', async () => {
    const env = configuredEnv({
      STS_BROKER_CALLER_HMAC_KEYS: JSON.stringify({ o11y: [O11Y_KEY, O11Y_PREVIOUS_KEY] }),
    });
    const proof = await mintBrokerCallerProof(
      O11Y_PREVIOUS_KEY,
      'mintTokens',
      'development',
      'o11y',
      NOW
    );
    await expect(
      verifyBrokerCaller(env, CONFIG, 'mintTokens', 'o11y', proof, NOW)
    ).resolves.toEqual({
      mode: 'verified',
    });
  });

  it('enforces only the workloads named for the soak', async () => {
    const env = configuredEnv({ STS_BROKER_CALLER_ENFORCE_WORKLOADS: 'o11y, usage-ingest' });
    await expect(
      verifyBrokerCaller(env, CONFIG, 'getBundle', 'o11y', undefined, NOW)
    ).resolves.toEqual({
      mode: 'refused',
    });
    await expect(
      verifyBrokerCaller(env, CONFIG, 'secretCrudChallenge', 'uts', undefined, NOW)
    ).resolves.toEqual({ mode: 'legacy', reason: 'absent' });
    // Enforced but holding no valid key in the map: refused fail-closed.
    await expect(
      verifyBrokerCaller(env, CONFIG, 'getBundle', 'usage-ingest', undefined, NOW)
    ).resolves.toEqual({ mode: 'refused' });
  });

  it('refuses an absent proof for every workload under global enforce', async () => {
    const env = configuredEnv({ STS_BROKER_CALLER_AUTH_MODE: 'enforce' });
    await expect(
      verifyBrokerCaller(env, CONFIG, 'getBundle', 'o11y', undefined, NOW)
    ).resolves.toEqual({
      mode: 'refused',
    });
    await expect(
      verifyBrokerCaller(env, CONFIG, 'secretCrudChallenge', 'uts', undefined, NOW)
    ).resolves.toEqual({ mode: 'refused' });
    const proof = await mintBrokerCallerProof(
      UTS_KEY,
      'secretCrudChallenge',
      'development',
      'uts',
      NOW
    );
    await expect(
      verifyBrokerCaller(env, CONFIG, 'secretCrudChallenge', 'uts', proof, NOW)
    ).resolves.toEqual({ mode: 'verified' });
  });

  it('dual-accepts a presented proof from a workload the configured map holds no key for yet', async () => {
    // Caller-first rollout after the first canary: the map covers o11y only, uts already
    // holds its key and presents proofs STS cannot check yet.
    const env = configuredEnv({
      STS_BROKER_CALLER_HMAC_KEYS: JSON.stringify({ o11y: O11Y_KEY }),
    });
    const proof = await mintBrokerCallerProof(UTS_KEY, 'getBundle', 'development', 'uts', NOW);
    await expect(verifyBrokerCaller(env, CONFIG, 'getBundle', 'uts', proof, NOW)).resolves.toEqual({
      mode: 'legacy',
      reason: 'unconfigured_with_token',
    });
    await expect(
      verifyBrokerCaller(env, CONFIG, 'getBundle', 'uts', undefined, NOW)
    ).resolves.toEqual({ mode: 'legacy', reason: 'absent' });
    // Enforced (named for the soak or globally) without a key: still refused fail-closed.
    const soak = { ...env, STS_BROKER_CALLER_ENFORCE_WORKLOADS: 'uts' };
    await expect(verifyBrokerCaller(soak, CONFIG, 'getBundle', 'uts', proof, NOW)).resolves.toEqual(
      {
        mode: 'refused',
      }
    );
    const global = { ...env, STS_BROKER_CALLER_AUTH_MODE: 'enforce' };
    await expect(
      verifyBrokerCaller(global, CONFIG, 'getBundle', 'uts', proof, NOW)
    ).resolves.toEqual({ mode: 'refused' });
  });

  it('refuses instead of dual-accepting when a workload name in the config is invalid', async () => {
    for (const env of [
      configuredEnv({ STS_BROKER_CALLER_ENFORCE_WORKLOADS: 'O11Y' }),
      configuredEnv({ STS_BROKER_CALLER_ENFORCE_WORKLOADS: 'o11y;' }),
      configuredEnv({
        STS_BROKER_CALLER_HMAC_KEYS: JSON.stringify({ O11Y: O11Y_KEY, uts: UTS_KEY }),
      }),
    ]) {
      await expect(
        verifyBrokerCaller(env, CONFIG, 'getBundle', 'o11y', undefined, NOW)
      ).resolves.toEqual({ mode: 'refused' });
      const proof = await mintBrokerCallerProof(O11Y_KEY, 'getBundle', 'development', 'o11y', NOW);
      await expect(
        verifyBrokerCaller(env, CONFIG, 'getBundle', 'o11y', proof, NOW)
      ).resolves.toEqual({ mode: 'refused' });
    }
  });

  it('refuses every call while enforcing with no key map at all', async () => {
    await expect(
      verifyBrokerCaller(
        { STS_BROKER_CALLER_AUTH_MODE: 'enforce' },
        CONFIG,
        'getBundle',
        'o11y',
        undefined,
        NOW
      )
    ).resolves.toEqual({ mode: 'refused' });
  });

  it('refuses a proof minted for another caller presented under this caller', async () => {
    const env = configuredEnv();
    // The o11y proof, replayed by a binding that declares props.caller 'uts'.
    const o11yProof = await mintBrokerCallerProof(
      O11Y_KEY,
      'getBundle',
      'development',
      'o11y',
      NOW
    );
    await expect(
      verifyBrokerCaller(env, CONFIG, 'getBundle', 'uts', o11yProof, NOW)
    ).resolves.toEqual({
      mode: 'refused',
    });
    // Even under the uts key, the canonical caller inside the proof must match props.caller.
    const misbound = await mintBrokerCallerProof(UTS_KEY, 'getBundle', 'development', 'o11y', NOW);
    await expect(
      verifyBrokerCaller(env, CONFIG, 'getBundle', 'uts', misbound, NOW)
    ).resolves.toEqual({
      mode: 'refused',
    });
  });

  it('refuses every workload on malformed top-level JSON, even with a valid proof', async () => {
    const env = configuredEnv({ STS_BROKER_CALLER_HMAC_KEYS: '{o11y' });
    const proof = await mintBrokerCallerProof(O11Y_KEY, 'getBundle', 'development', 'o11y', NOW);
    await expect(verifyBrokerCaller(env, CONFIG, 'getBundle', 'o11y', proof, NOW)).resolves.toEqual(
      {
        mode: 'refused',
      }
    );
    await expect(
      verifyBrokerCaller(env, CONFIG, 'getBundle', 'uts', undefined, NOW)
    ).resolves.toEqual({
      mode: 'refused',
    });
  });

  it('refuses only the workload whose entry is malformed while a valid sibling passes', async () => {
    const env = configuredEnv({
      STS_BROKER_CALLER_HMAC_KEYS: JSON.stringify({ o11y: 'short', uts: UTS_KEY }),
    });
    await expect(
      verifyBrokerCaller(env, CONFIG, 'getBundle', 'o11y', undefined, NOW)
    ).resolves.toEqual({
      mode: 'refused',
    });
    const proof = await mintBrokerCallerProof(
      UTS_KEY,
      'secretCrudChallenge',
      'development',
      'uts',
      NOW
    );
    await expect(
      verifyBrokerCaller(env, CONFIG, 'secretCrudChallenge', 'uts', proof, NOW)
    ).resolves.toEqual({ mode: 'verified' });
    await expect(
      verifyBrokerCaller(env, CONFIG, 'secretCrudChallenge', 'uts', undefined, NOW)
    ).resolves.toEqual({ mode: 'legacy', reason: 'absent' });
  });
});
