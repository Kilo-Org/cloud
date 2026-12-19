import { describe, expect, it } from '@jest/globals';
import { classifyEnvelope, createGcpKmsDecrypter, GcpKmsError } from '@kilocode/encryption';
import {
  awsEc2ConfigurationEnvelope,
  awsEc2PutSecretAad,
  awsEc2SetupEnvelope,
} from '@kilocode/worker-utils/aws-onboarding';
import {
  createWebKmsEncrypter,
  createWebKmsEnvelopeSealer,
  WEB_KMS_KEY_NAMES,
} from '@/lib/gcp/kms-envelope';
import { fakeGcpKms } from '@/lib/gcp/kms-test-fake';
import { sealAwsByocEnvelope, sealAwsPutSecretValue } from './aws-envelopes';

const owner = { organizationId: '22222222-2222-4222-8222-222222222222' };
const binding = {
  owner,
  credentialId: '33333333-3333-4333-8333-333333333333',
  generation: '44444444-4444-4444-8444-444444444444',
};
const previous = { parameter: '/kilo/0b7d1c9e-2f4a-4c8b-9e1d-3a5f7c9b1d2e/secrets/s-1' };

function kmsFixture() {
  const kms = fakeGcpKms();
  const sealer = createWebKmsEnvelopeSealer(
    'byoc-credentials',
    createWebKmsEncrypter('byoc-credentials', kms.options)
  );
  // cloud-agent-next's decrypter, holding no RSA key.
  const decrypter = createGcpKmsDecrypter({
    keyName: WEB_KMS_KEY_NAMES['byoc-credentials'],
    federatedBinding: { fetch: kms.options.fetch },
  });
  return { kms, sealer, decrypter };
}

describe('BYOC credentials sealed with Cloud KMS', () => {
  it('seals setup and configuration envelopes under the purpose AAD the Worker opens', async () => {
    const { sealer, decrypter } = kmsFixture();
    const setup = awsEc2SetupEnvelope(binding);
    const configuration = awsEc2ConfigurationEnvelope(owner, binding.credentialId);

    const draft = await sealAwsByocEnvelope({ stackName: 'kilo-a' }, setup, sealer);
    const ready = await sealAwsByocEnvelope({ roleArn: 'arn' }, configuration, sealer);

    if (!('wrappedDek' in draft) || !('wrappedDek' in ready)) {
      throw new Error('Expected Cloud KMS envelopes');
    }
    await expect(decrypter.decrypt(draft, setup.aad)).resolves.toBe('{"stackName":"kilo-a"}');
    await expect(decrypter.decrypt(ready, configuration.aad)).resolves.toBe('{"roleArn":"arn"}');
    // A draft envelope never opens as runtime configuration.
    await expect(decrypter.decrypt(draft, configuration.aad)).rejects.toThrow(GcpKmsError);
  });

  it('seals a put_secret value under its owner and previous parameter', async () => {
    const { sealer, decrypter } = kmsFixture();

    const sealed = await sealAwsPutSecretValue('npm-token', owner, previous, sealer);

    if (!('wrappedDek' in sealed)) throw new Error('Expected a Cloud KMS envelope');
    await expect(decrypter.decrypt(sealed, awsEc2PutSecretAad(owner, previous))).resolves.toBe(
      'npm-token'
    );
    await expect(
      decrypter.decrypt(sealed, awsEc2PutSecretAad(owner, undefined))
    ).rejects.toThrow(GcpKmsError);
  });

  it('fails closed when Cloud KMS fails and never writes an RSA envelope', async () => {
    const { kms, sealer } = kmsFixture();
    kms.failWith(503);

    await expect(sealAwsPutSecretValue('npm-token', owner, undefined, sealer)).rejects.toThrow(
      GcpKmsError
    );
    await expect(
      sealAwsByocEnvelope({}, awsEc2SetupEnvelope(binding), sealer)
    ).rejects.toThrow(GcpKmsError);
  });
});

describe('BYOC credentials outside production', () => {
  it('keeps the legacy RSA writers', async () => {
    const setup = awsEc2SetupEnvelope(binding);

    const draft = await sealAwsByocEnvelope({ stackName: 'kilo-a' }, setup);
    const value = await sealAwsPutSecretValue('npm-token', owner, undefined);

    expect(draft).toMatchObject({ scheme: setup.scheme, keyId: setup.keyId });
    expect(classifyEnvelope(value)).toBe('legacy-rsa');
  });
});
