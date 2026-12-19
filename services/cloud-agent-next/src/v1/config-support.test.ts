import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildAgentProfileVarAad, GcpKmsTransientError } from '@kilocode/encryption';
import { createCloudAgentKmsDecrypter, createCloudAgentKmsSealer } from '../kms-envelope.js';
import { fakeKmsBinding } from '../../test/helpers/fake-kms.js';
import { V1Failure } from './errors.js';

const readSecret = vi.fn();
vi.mock('../secrets.js', () => ({
  readCloudAgentNextSecret: (...args: unknown[]) => readSecret(...args),
}));

const { agentSecretEncryptionForWrite, mapConfigServiceFailure } =
  await import('./config-support.js');

const env = {} as never;

beforeEach(() => {
  vi.clearAllMocks();
});

describe('agentSecretEncryptionForWrite with KMS_GCP bound', () => {
  it('seals with Cloud KMS and never reads the legacy RSA key', async () => {
    const kms = fakeKmsBinding();
    const env = { KMS_GCP: kms.binding } as never;
    const aad = buildAgentProfileVarAad('11111111-1111-4111-8111-111111111111', 'TOKEN');

    const encryption = await agentSecretEncryptionForWrite(env, undefined, true);
    if (typeof encryption === 'string') throw new Error('Expected a Cloud KMS sealer');
    const envelope = await encryption.seal('token-value', aad);

    expect(readSecret).not.toHaveBeenCalled();
    await expect(
      createCloudAgentKmsDecrypter({ KMS_GCP: kms.binding }, 'cloud-agent-env')?.decrypt(
        envelope,
        aad
      )
    ).resolves.toBe('token-value');
  });

  it('seals under cloud-agent-env only', async () => {
    const kms = fakeKmsBinding();
    await createCloudAgentKmsSealer({ KMS_GCP: kms.binding })?.seal('value', 'aad');

    expect(kms.calls.map(call => call.url)).toEqual([
      'https://cloudkms.googleapis.com/v1/projects/kilocode/locations/europe-west3/keyRings/kilo-envelopes/cryptoKeys/cloud-agent-env:encrypt',
    ]);
  });

  it('answers a Cloud KMS outage with the retryable 503, never an RSA write', () => {
    const error = (() => {
      try {
        mapConfigServiceFailure(new GcpKmsTransientError('Cloud KMS unavailable'));
      } catch (caught) {
        return caught;
      }
    })();
    expect(error).toBeInstanceOf(V1Failure);
    expect((error as V1Failure).status).toBe(503);
    expect((error as V1Failure).code).toBe('encryption_unavailable');
  });
});

describe('agentSecretEncryptionForWrite without KMS_GCP', () => {
  it('derives the base64 SPKI public key from the worker private key', async () => {
    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    readSecret.mockResolvedValue(privateKey);
    const key = await agentSecretEncryptionForWrite(env, undefined, true);
    if (typeof key !== 'string') throw new Error('Expected the legacy RSA key');
    expect(() => createPublicKey(Buffer.from(key, 'base64'))).not.toThrow();
  });

  it('answers the retryable 503 when a value must be sealed and the key is unavailable', async () => {
    readSecret.mockRejectedValue(new Error('bundle unavailable'));
    const error = await agentSecretEncryptionForWrite(env, undefined, true).catch(
      (caught: unknown) => caught
    );
    expect(error).toBeInstanceOf(V1Failure);
    expect((error as V1Failure).status).toBe(503);
    expect((error as V1Failure).code).toBe('encryption_unavailable');
  });

  it('keeps a write with no secret working while the key is unavailable', async () => {
    readSecret.mockRejectedValue(new Error('bundle unavailable'));
    await expect(agentSecretEncryptionForWrite(env, undefined, false)).resolves.toBe('');
  });

  it('skips reading and deriving the key when no value needs sealing', async () => {
    readSecret.mockResolvedValue('unused');
    await expect(agentSecretEncryptionForWrite(env, undefined, false)).resolves.toBe('');
    expect(readSecret).not.toHaveBeenCalled();
  });
});
