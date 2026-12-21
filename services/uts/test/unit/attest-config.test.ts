import type { UtsEnvironment } from '@kilocode/uts-contracts';
import { Buffer } from 'node:buffer';
import { exportPKCS8, generateKeyPair } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import { APPLE_APP_ATTEST_ROOT } from '../../src/attest/app-attest';
import { type AttestEnv, attestationPolicy, readAttestationConfig } from '../../src/attest/config';
import type { UtsSecrets } from '../../src/secrets';
import { secretsOf } from '../secrets-support';
import { GOOGLE_PLAY_INTEGRITY_ENDPOINTS } from '../../src/attest/play-integrity';

/**
 * Refuse by default: `kilo-mobile` is served only where every attestation value is set and valid,
 * and development without any var set is the one place it is served without attestation.
 */

/** The attestation vars, the binding and the key, in one record. */
type Settings = AttestEnv & { ATTEST_PLAY_INTEGRITY_SERVICE_ACCOUNT_KEY?: string };

/** The development settings: the vars and the local stand-in key. */
let complete: Settings;
/** The production settings: the vars and the `PLAY_INTEGRITY_GCP` binding, no key. */
let federated: Settings;
const binding = { fetch: async () => new Response('{}') };
const completeIn = (environment: UtsEnvironment) =>
  environment === 'production' ? federated : complete;
/** The service account key file, as the bundle delivers it. */
let serviceAccountKey: string;

beforeAll(async () => {
  const { privateKey } = await generateKeyPair('RS256', { extractable: true });
  serviceAccountKey = JSON.stringify({
    type: 'service_account',
    project_id: 'example-project',
    private_key_id: 'b'.repeat(40),
    private_key: await exportPKCS8(privateKey),
    client_email: 'uts-play-integrity@example-project.iam.gserviceaccount.com',
    token_uri: 'https://oauth2.googleapis.com/token',
  });
  complete = {
    ATTEST_APPLE_TEAM_ID: 'ABCDE12345',
    ATTEST_APPLE_BUNDLE_ID: 'com.example.kilo',
    ATTEST_PLAY_INTEGRITY_PACKAGE_NAME: 'com.example.kilo',
    ATTEST_PLAY_INTEGRITY_CERT_DIGESTS: `${'AB:'.repeat(31)}AB,${Buffer.alloc(32, 1).toString('base64url')}`,
    ATTEST_PLAY_INTEGRITY_SERVICE_ACCOUNT_KEY: serviceAccountKey,
  };
  const { ATTEST_PLAY_INTEGRITY_SERVICE_ACCOUNT_KEY: _key, ...vars } = complete;
  federated = { ...vars, PLAY_INTEGRITY_GCP: binding };
});

const ENVIRONMENTS: UtsEnvironment[] = ['production', 'development'];
const policy = (
  { ATTEST_PLAY_INTEGRITY_SERVICE_ACCOUNT_KEY: key, ...vars }: Settings,
  environment: UtsEnvironment,
  secrets: UtsSecrets = secretsOf(
    key === undefined ? {} : { ATTEST_PLAY_INTEGRITY_SERVICE_ACCOUNT_KEY: key }
  )
) => attestationPolicy(readAttestationConfig(vars, secrets, environment), environment);

describe('attestation policy', () => {
  it('refuses the client in production without any value', () => {
    expect(policy({}, 'production')).toEqual({ kind: 'refused', problems: [] });
  });

  it('serves the client without attestation in development without any value', () => {
    expect(policy({}, 'development')).toEqual({ kind: 'unattested_development' });
  });

  it.each(ENVIRONMENTS)('verifies every exchange in %s once every value is valid', environment => {
    const result = policy(completeIn(environment), environment);
    expect(result.kind).toBe('verified');
    if (result.kind !== 'verified') return;
    expect(result.settings.appAttest.appId).toBe('ABCDE12345.com.example.kilo');
    expect(result.settings.appAttest.rootCertificate).toBe(APPLE_APP_ATTEST_ROOT);
    expect(result.settings.play.endpoints).toBe(GOOGLE_PLAY_INTEGRITY_ENDPOINTS);
    expect(result.settings.play.expectation.certificateDigests).toHaveLength(2);
    expect(result.settings.appAttest.environments).toEqual(
      environment === 'development' ? ['production', 'development'] : ['production']
    );
  });

  it.each(ENVIRONMENTS)('refuses the client in %s when one value is missing', environment => {
    const names = [
      'ATTEST_APPLE_TEAM_ID',
      'ATTEST_APPLE_BUNDLE_ID',
      'ATTEST_PLAY_INTEGRITY_PACKAGE_NAME',
      'ATTEST_PLAY_INTEGRITY_CERT_DIGESTS',
      environment === 'production'
        ? 'PLAY_INTEGRITY_GCP'
        : 'ATTEST_PLAY_INTEGRITY_SERVICE_ACCOUNT_KEY',
    ] as const;
    for (const name of names) {
      const partial: Settings = { ...completeIn(environment), [name]: undefined };
      expect(policy(partial, environment)).toEqual({ kind: 'refused', problems: [name] });
    }
  });

  it('refuses a static service account key in production and requires PLAY_INTEGRITY_GCP', () => {
    expect(policy(complete, 'production')).toEqual({
      kind: 'refused',
      problems: ['PLAY_INTEGRITY_GCP'],
    });
    expect(policy(complete, 'production', { status: 'unavailable' })).toEqual({
      kind: 'refused',
      problems: ['PLAY_INTEGRITY_GCP'],
    });
  });

  it.each([
    ['a team id that is not 10 characters', 'production', 'ATTEST_APPLE_TEAM_ID', 'ABC'],
    ['a bundle id that is no reverse domain', 'production', 'ATTEST_APPLE_BUNDLE_ID', 'kilo app'],
    [
      'a key that is not JSON',
      'development',
      'ATTEST_PLAY_INTEGRITY_SERVICE_ACCOUNT_KEY',
      '{not json',
    ],
    [
      'a key of another type',
      'development',
      'ATTEST_PLAY_INTEGRITY_SERVICE_ACCOUNT_KEY',
      JSON.stringify({ type: 'authorized_user', client_email: 'a@example.com' }),
    ],
    ['a digest that is not SHA-256', 'production', 'ATTEST_PLAY_INTEGRITY_CERT_DIGESTS', 'abcd'],
    [
      'an empty digest in the list',
      'production',
      'ATTEST_PLAY_INTEGRITY_CERT_DIGESTS',
      `${'ab'.repeat(32)},`,
    ],
  ] as const)(
    'refuses the client with %s in %s, naming the var and no value',
    (_name, environment, name, value) => {
      const result = policy({ ...completeIn(environment), [name]: value }, environment);
      expect(result).toEqual({ kind: 'refused', problems: [name] });
      expect(JSON.stringify(result)).not.toContain(value);
    }
  );

  it('accepts development stand-ins only in development', () => {
    const dev = {
      ...complete,
      ATTEST_DEV_ENDPOINTS: JSON.stringify({
        appleRootCertificate: Buffer.from([0x30, 0x00]).toString('base64'),
        playIntegrityOrigin: 'http://127.0.0.1:9491',
      }),
    };
    const development = policy(dev, 'development');
    expect(development.kind).toBe('verified');
    if (development.kind === 'verified') {
      expect(development.settings.play.endpoints).toEqual({
        tokenUri: 'http://127.0.0.1:9491/token',
        apiBase: 'http://127.0.0.1:9491/v1',
      });
      expect(development.settings.appAttest.rootCertificate).toEqual(new Uint8Array([0x30, 0x00]));
    }
    expect(
      policy({ ...federated, ATTEST_DEV_ENDPOINTS: dev.ATTEST_DEV_ENDPOINTS }, 'production')
    ).toEqual({
      kind: 'refused',
      problems: ['ATTEST_DEV_ENDPOINTS'],
    });
  });

  it('refuses a development stand-in that is not on a loopback origin', () => {
    const dev = {
      ...complete,
      ATTEST_DEV_ENDPOINTS: JSON.stringify({
        appleRootCertificate: 'MAA=',
        playIntegrityOrigin: 'https://playintegrity.example.com',
      }),
    };
    expect(policy(dev, 'development')).toEqual({
      kind: 'refused',
      problems: ['ATTEST_DEV_ENDPOINTS'],
    });
  });

  it('refuses the client in development as soon as any var is set', () => {
    expect(policy({ ATTEST_APPLE_TEAM_ID: 'ABCDE12345' }, 'development')).toMatchObject({
      kind: 'refused',
    });
  });

  it('serves the client in development with a retryable answer while the bundle is unavailable', () => {
    expect(policy(complete, 'development', { status: 'unavailable' })).toEqual({
      kind: 'unavailable',
    });
  });

  it('keeps the off answer of each environment while STS gives no bundle and no var is set', () => {
    const unavailable: UtsSecrets = { status: 'unavailable' };
    expect(policy({}, 'production', unavailable)).toEqual({ kind: 'refused', problems: [] });
    expect(policy({}, 'development', unavailable)).toEqual({ kind: 'unattested_development' });
  });

  it('keeps attestation off while none of its vars is set, whatever the bundle holds', () => {
    // The bundle delivers the key while no var is set: the vars are the switch, so attestation
    // stays off. Development then serves the client without attestation; production refuses it
    // there, because the environment has not turned the method on.
    const delivered = { ATTEST_PLAY_INTEGRITY_SERVICE_ACCOUNT_KEY: serviceAccountKey };
    expect(policy(delivered, 'production')).toEqual({ kind: 'refused', problems: [] });
    expect(policy(delivered, 'development')).toEqual({ kind: 'unattested_development' });
  });

  it('reads the development key from the secrets, never from the vars', () => {
    const { ATTEST_PLAY_INTEGRITY_SERVICE_ACCOUNT_KEY: key, ...vars } = complete;
    const onlyInVars = { ...vars, ATTEST_PLAY_INTEGRITY_SERVICE_ACCOUNT_KEY: key };
    expect(
      attestationPolicy(
        readAttestationConfig(onlyInVars, secretsOf(), 'development'),
        'development'
      )
    ).toEqual({ kind: 'refused', problems: ['ATTEST_PLAY_INTEGRITY_SERVICE_ACCOUNT_KEY'] });
  });

  it('accepts optional e2e_ed25519 config only when both SPKI public key and UUID allowlist are valid', () => {
    const validPubKey = 'MCowBQYDK2VwAyEA52AasUNaEATOTjhgHRBMZzdbxT5D4LgnNskNky0NtHY=';
    const accountId = '11111111-2222-4333-8444-555555abcdef';
    const enabled = policy(
      {
        ...federated,
        ATTEST_E2E_ED25519_PUBLIC_KEY: validPubKey,
        ATTEST_E2E_ALLOWED_ACCOUNT_IDS: accountId.toUpperCase(),
      },
      'production'
    );
    expect(enabled.kind).toBe('verified');
    if (enabled.kind === 'verified') {
      expect(enabled.settings.e2e).not.toBeNull();
      expect(enabled.settings.e2e?.publicKeySpki).toHaveLength(44);
      expect(enabled.settings.e2e?.allowedAccountIds.has(accountId)).toBe(true);
    }
    expect(
      policy({ ...federated, ATTEST_E2E_ED25519_PUBLIC_KEY: validPubKey }, 'production')
    ).toEqual({ kind: 'refused', problems: ['ATTEST_E2E_ALLOWED_ACCOUNT_IDS'] });
    expect(
      policy({ ...federated, ATTEST_E2E_ALLOWED_ACCOUNT_IDS: accountId }, 'production')
    ).toEqual({ kind: 'refused', problems: ['ATTEST_E2E_ED25519_PUBLIC_KEY'] });
    expect(
      policy(
        {
          ...federated,
          ATTEST_E2E_ED25519_PUBLIC_KEY: Buffer.alloc(44, 1).toString('base64'),
          ATTEST_E2E_ALLOWED_ACCOUNT_IDS: 'not-a-uuid',
        },
        'production'
      )
    ).toEqual({
      kind: 'refused',
      problems: ['ATTEST_E2E_ED25519_PUBLIC_KEY', 'ATTEST_E2E_ALLOWED_ACCOUNT_IDS'],
    });
  });

  it('uses PLAY_INTEGRITY_GCP federated binding without needing an STS bundle', () => {
    const result = attestationPolicy(
      readAttestationConfig(federated, { status: 'unavailable' }, 'production'),
      'production'
    );
    expect(result.kind).toBe('verified');
    if (result.kind === 'verified') {
      expect(result.settings.play.auth).toEqual({ kind: 'federated', binding });
    }
  });

  it('refuses ATTEST_DEV_ENDPOINTS when PLAY_INTEGRITY_GCP federated binding is present', () => {
    const result = attestationPolicy(
      readAttestationConfig(
        {
          ...federated,
          ATTEST_DEV_ENDPOINTS: JSON.stringify({
            appleRootCertificate: Buffer.from('root').toString('base64'),
            playIntegrityOrigin: 'http://127.0.0.1:9999',
          }),
        },
        secretsOf(),
        'development'
      ),
      'development'
    );
    expect(result).toEqual({ kind: 'refused', problems: ['ATTEST_DEV_ENDPOINTS'] });
  });
});
