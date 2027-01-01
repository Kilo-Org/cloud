import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { buildAgentProfileVarAad, GcpKmsTransientError } from '@kilocode/encryption';
import { createCloudAgentKmsDecrypter, createCloudAgentKmsSealer } from '../kms-envelope.js';
import { fakeKmsBinding } from '../../test/helpers/fake-kms.js';
import { V1Failure } from './errors.js';
import { agentSecretEncryptionForWrite, mapConfigServiceFailure } from './config-support.js';

describe('agentSecretEncryptionForWrite with KMS_GCP bound', () => {
  it('seals with Cloud KMS and never reads the legacy RSA key', async () => {
    const kms = fakeKmsBinding();
    const readSecret = vi.fn(() => 'unused');
    const env = {
      KMS_GCP: kms.binding,
      get AGENT_ENV_VARS_PRIVATE_KEY() {
        return readSecret();
      },
    };
    const aad = buildAgentProfileVarAad('11111111-1111-4111-8111-111111111111', 'TOKEN');

    const encryption = await agentSecretEncryptionForWrite(env, true);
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
  it('refuses to seal with a leftover production RSA key', async () => {
    const readKey = vi.fn(() => 'unused');
    const env = {
      ENVIRONMENT: 'production',
      get AGENT_ENV_VARS_PRIVATE_KEY() {
        return readKey();
      },
    };
    await expect(agentSecretEncryptionForWrite(env, true)).rejects.toMatchObject({
      status: 503,
      code: 'encryption_unavailable',
    });
    expect(readKey).not.toHaveBeenCalled();
  });
  it('derives the base64 SPKI public key from the worker private key', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    await expect(
      agentSecretEncryptionForWrite({ AGENT_ENV_VARS_PRIVATE_KEY: privateKey }, true)
    ).resolves.toBe(Buffer.from(publicKey).toString('base64'));
  });

  it('answers the retryable 503 when a value must be sealed and the key is unavailable', async () => {
    const error = await agentSecretEncryptionForWrite({}, true).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(V1Failure);
    expect((error as V1Failure).status).toBe(503);
    expect((error as V1Failure).code).toBe('encryption_unavailable');
  });

  it('keeps a write with no secret working while the key is unavailable', async () => {
    await expect(agentSecretEncryptionForWrite({}, false)).resolves.toBe('');
  });

  it('skips reading and deriving the key when no value needs sealing', async () => {
    const readSecret = vi.fn(() => 'unused');
    const env = {
      get AGENT_ENV_VARS_PRIVATE_KEY() {
        return readSecret();
      },
    };
    await expect(agentSecretEncryptionForWrite(env, false)).resolves.toBe('');
    expect(readSecret).not.toHaveBeenCalled();
  });
});
