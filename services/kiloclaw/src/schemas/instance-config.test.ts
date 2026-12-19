import { describe, expect, it } from 'vitest';
import { EncryptedEnvelopeSchema, GoogleCredentialsSchema } from './instance-config';

const byteLengthOfCliTarball = 1024 * 1024;
const base64Length = (bytes: number) => 4 * Math.ceil(bytes / 3);

const envelopeBuilders = [
  {
    scheme: 'legacy RSA',
    envelope: (plaintextBytes: number) => ({
      algorithm: 'rsa-aes-256-gcm',
      version: 1,
      encryptedData: 'A'.repeat(base64Length(plaintextBytes + 32)),
      encryptedDEK: 'AAAA',
    }),
  },
  {
    scheme: 'Cloud KMS',
    envelope: (plaintextBytes: number) => ({
      scheme: 'gcp-kms-aes-256-gcm',
      version: 1,
      kmsKeyVersionName:
        'projects/test/locations/test/keyRings/test/cryptoKeys/kiloclaw-env/cryptoKeyVersions/1',
      wrappedDek: 'AAAA',
      iv: 'AAAAAAAAAAAAAAAA',
      tag: 'AAAAAAAAAAAAAAAAAAAAAA==',
      ciphertext: 'A'.repeat(base64Length(plaintextBytes)),
    }),
  },
];

describe.each(envelopeBuilders)('$scheme gog config envelope', ({ envelope }) => {
  it('accepts a CLI-sized tarball only in the Google credentials slot', () => {
    const gogConfigTarball = envelope(base64Length(byteLengthOfCliTarball));
    expect(GoogleCredentialsSchema.safeParse({ gogConfigTarball }).success).toBe(true);
    expect(EncryptedEnvelopeSchema.safeParse(gogConfigTarball).success).toBe(false);
  });

  it('rejects ciphertext larger than the maximum supported Google upload', () => {
    const gogConfigTarball = envelope(1_500_004);
    expect(GoogleCredentialsSchema.safeParse({ gogConfigTarball }).success).toBe(false);
  });
});
