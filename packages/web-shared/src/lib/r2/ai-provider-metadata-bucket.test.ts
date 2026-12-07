import { SecretUnavailableError } from '@kilocode/secrets-client';
import { getAiProviderMetadataBucket } from '@kilocode/web-shared/lib/r2/ai-provider-metadata-bucket';
import {
  installServerSecretRead,
  type ServerSecretRead,
} from '@kilocode/web-shared/lib/server-secret';

const ACCESS_KEY_ID = 'R2_AI_PROVIDER_METADATA_ACCESS_KEY_ID';

/** An STS reader that answers from `read` for every name the deployment enrolls. */
function enrolledRead(read: (name: string) => string): ServerSecretRead {
  const serverRead: ServerSecretRead = async name => read(name);
  serverRead.fromSts = () => true;
  return serverRead;
}

beforeEach(() => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    R2_ACCOUNT_ID: 'test-account',
    R2_AI_PROVIDER_METADATA_BUCKET_NAME: 'test-bucket',
    R2_AI_PROVIDER_METADATA_ACCESS_KEY_ID: 'environment-access-key-id',
    R2_AI_PROVIDER_METADATA_SECRET_ACCESS_KEY: 'environment-secret',
  });
  jest.spyOn(console, 'debug').mockImplementation(() => {});
});

afterEach(() => {
  globalThis.__kilocodeServerSecretRead = undefined;
  jest.restoreAllMocks();
});

it('serves both halves from STS once the bundle holds them', async () => {
  installServerSecretRead(
    enrolledRead(name => (name === ACCESS_KEY_ID ? 'sts-access-key-id' : 'sts-secret'))
  );

  await expect(getAiProviderMetadataBucket('test')).resolves.toEqual({
    bucket: 'test-bucket',
    accessKeyId: 'sts-access-key-id',
    secretAccessKey: 'sts-secret',
  });
});

it('serves the environment access key id while the bundle reports it missing', async () => {
  installServerSecretRead(
    enrolledRead(name => {
      if (name === ACCESS_KEY_ID) {
        throw new SecretUnavailableError('missing', { secretName: name });
      }
      return 'sts-secret';
    })
  );

  await expect(getAiProviderMetadataBucket('test')).resolves.toEqual({
    bucket: 'test-bucket',
    accessKeyId: 'environment-access-key-id',
    secretAccessKey: 'sts-secret',
  });
});

it('keeps a bundle outage fatal instead of serving a mixed environment pair', async () => {
  installServerSecretRead(
    enrolledRead(name => {
      if (name === ACCESS_KEY_ID) throw new SecretUnavailableError('unavailable');
      return 'sts-secret';
    })
  );

  await expect(getAiProviderMetadataBucket('test')).rejects.toThrow(SecretUnavailableError);
});

it('reads the environment pair when the deployment does not enroll the key', async () => {
  await expect(getAiProviderMetadataBucket('test')).resolves.toEqual({
    bucket: 'test-bucket',
    accessKeyId: 'environment-access-key-id',
    secretAccessKey: 'environment-secret',
  });
});
