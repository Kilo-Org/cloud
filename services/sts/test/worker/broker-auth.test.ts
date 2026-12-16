import { mintBrokerCallerProof } from '@kilocode/sts-contracts';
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

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('verifyBrokerCaller', () => {
  it.each(['http://localhost:8827/', 'http://127.0.0.1:8825', 'https://sts.sts-test.invalid'])(
    'allows unsigned development calls without a key map at %s',
    async issuer => {
      const config = { ...LOCAL, issuer };
      await expect(
        verifyBrokerCaller({}, config, 'getBundle', 'o11y', undefined, NOW)
      ).resolves.toEqual({ mode: 'local' });
    }
  );

  it.each([
    PROD,
    { ...PROD, issuer: LOCAL.issuer },
    { ...LOCAL, issuer: PROD.issuer },
    { ...LOCAL, issuer: 'http://localhost.example.com:8825' },
  ])(
    'refuses a missing key map outside local development ($environment, $issuer)',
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
        ).resolves.toEqual({ mode: 'refused' });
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
      ).resolves.toEqual({ mode: 'verified' });

      const wrongKey = await mintBrokerCallerProof(
        UTS_KEY,
        'getBundle',
        config.environment,
        'o11y',
        NOW
      );
      for (const presented of [undefined, 'not-a-proof', wrongKey]) {
        await expect(
          verifyBrokerCaller(env, config, 'getBundle', 'o11y', presented, NOW)
        ).resolves.toEqual({ mode: 'refused' });
      }
    }
  );

  it('accepts both key slots during a production rotation', async () => {
    const env = keysEnv({ o11y: [O11Y_KEY, O11Y_PREVIOUS_KEY] });
    for (const key of [O11Y_KEY, O11Y_PREVIOUS_KEY]) {
      const proof = await mintBrokerCallerProof(key, 'mintTokens', 'production', 'o11y', NOW);
      await expect(
        verifyBrokerCaller(env, PROD, 'mintTokens', 'o11y', proof, NOW)
      ).resolves.toEqual({ mode: 'verified' });
    }
  });

  it('refuses a proof bound to another caller even under the right key', async () => {
    const proof = await mintBrokerCallerProof(UTS_KEY, 'getBundle', 'production', 'o11y', NOW);
    await expect(
      verifyBrokerCaller(keysEnv(), PROD, 'getBundle', 'uts', proof, NOW)
    ).resolves.toEqual({
      mode: 'refused',
    });
  });

  it('refuses a caller missing from the key map', async () => {
    const env = keysEnv({ o11y: O11Y_KEY });
    const proof = await mintBrokerCallerProof(UTS_KEY, 'getBundle', 'production', 'uts', NOW);
    for (const presented of [undefined, proof]) {
      await expect(
        verifyBrokerCaller(env, PROD, 'getBundle', 'uts', presented, NOW)
      ).resolves.toEqual({ mode: 'refused' });
    }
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
          ).resolves.toEqual({ mode: 'refused' });
        }
      }
    }
  );

  it('refuses a malformed workload key without blocking a valid sibling', async () => {
    const env = keysEnv({ o11y: [O11Y_KEY, 'short'], uts: UTS_KEY });
    const o11yProof = await mintBrokerCallerProof(O11Y_KEY, 'getBundle', 'production', 'o11y', NOW);
    await expect(
      verifyBrokerCaller(env, PROD, 'getBundle', 'o11y', o11yProof, NOW)
    ).resolves.toEqual({ mode: 'refused' });
    const utsProof = await mintBrokerCallerProof(
      UTS_KEY,
      'secretCrudChallenge',
      'production',
      'uts',
      NOW
    );
    await expect(
      verifyBrokerCaller(env, PROD, 'secretCrudChallenge', 'uts', utsProof, NOW)
    ).resolves.toEqual({ mode: 'verified' });
  });
});
