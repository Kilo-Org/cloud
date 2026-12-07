import { SecretUnavailableError } from '@kilocode/secrets-client';
import { getAiProviderMetadataBucket } from '@kilocode/web-shared/lib/r2/ai-provider-metadata-bucket';
import {
  installServerSecretRead,
  type ServerSecretRead,
} from '@kilocode/web-shared/lib/server-secret';

const ACCESS_KEY_ID = 'R2_AI_PROVIDER_METADATA_ACCESS_KEY_ID';
const SECRET_ACCESS_KEY = 'R2_AI_PROVIDER_METADATA_SECRET_ACCESS_KEY';

/** An STS reader whose snapshot read answers for every name the deployment enrolls. */
function snapshotRead(many: NonNullable<ServerSecretRead['many']>): ServerSecretRead {
  const serverRead: ServerSecretRead = async () => '';
  serverRead.fromSts = () => true;
  serverRead.many = many;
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

it('serves both halves from one snapshot read', async () => {
  const many = jest.fn(async () => ['sts-access-key-id', 'sts-secret']);
  installServerSecretRead(snapshotRead(many));

  await expect(getAiProviderMetadataBucket('test')).resolves.toEqual({
    bucket: 'test-bucket',
    accessKeyId: 'sts-access-key-id',
    secretAccessKey: 'sts-secret',
  });
  expect(many).toHaveBeenCalledTimes(1);
  expect(many).toHaveBeenCalledWith(
    [ACCESS_KEY_ID, SECRET_ACCESS_KEY],
    ['environment-access-key-id', 'environment-secret']
  );
});

it('keeps a bundle outage fatal instead of serving a mixed environment pair', async () => {
  installServerSecretRead(
    snapshotRead(async () => {
      throw new SecretUnavailableError('unavailable');
    })
  );

  await expect(getAiProviderMetadataBucket('test')).rejects.toThrow(SecretUnavailableError);
});

it('reads the environment pair when the deployment does not enroll the keys', async () => {
  await expect(getAiProviderMetadataBucket('test')).resolves.toEqual({
    bucket: 'test-bucket',
    accessKeyId: 'environment-access-key-id',
    secretAccessKey: 'environment-secret',
  });
});
