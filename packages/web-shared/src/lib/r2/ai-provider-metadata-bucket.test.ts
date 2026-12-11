import { SecretUnavailableError } from '@kilocode/secrets-client';
import {
  getAiProviderMetadataBucket,
  scheduleAiProviderMetadataArchive,
} from '@kilocode/web-shared/lib/r2/ai-provider-metadata-bucket';
import {
  installServerSecretRead,
  type ServerSecretRead,
} from '@kilocode/web-shared/lib/server-secret';
import type { FakeR2ClientModule } from '@kilocode/web-shared/tests/helpers/fake-r2.helper';
import { after } from 'next/server';

jest.mock('next/server', () => ({ after: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/r2/create-client', () =>
  jest
    .requireActual<{
      createFakeR2ClientModule: () => FakeR2ClientModule;
    }>('@kilocode/web-shared/tests/helpers/fake-r2.helper')
    .createFakeR2ClientModule()
);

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

describe('scheduleAiProviderMetadataArchive', () => {
  const { fakeR2 } = jest.requireMock<FakeR2ClientModule>(
    '@kilocode/web-shared/lib/r2/create-client'
  );
  const schedule = (body: () => string | null | Promise<string | null>) =>
    scheduleAiProviderMetadataArchive({
      bucket: 'test-bucket',
      logSource: 'test',
      logContext: { usageId: 'usage-1' },
      key: 'usage-1.json',
      body,
    });
  async function runScheduledUpload() {
    const callback = jest.mocked(after).mock.calls[0]?.[0];
    if (typeof callback !== 'function') throw new Error('Expected an after callback');
    await callback();
  }

  beforeEach(() => {
    jest.mocked(after).mockReset();
    fakeR2.objects.clear();
    jest.spyOn(fakeR2, 'send');
  });

  it('uploads the body', async () => {
    schedule(() => '{"a":1}');
    await runScheduledUpload();

    expect(fakeR2.send).toHaveBeenCalledTimes(1);
    expect(fakeR2.objects.get('test-bucket/usage-1.json')).toBe('{"a":1}');
  });

  it('skips the PutObject when the body returns null', async () => {
    const body = jest.fn(() => null);
    schedule(body);
    await runScheduledUpload();

    expect(body).toHaveBeenCalledTimes(1);
    expect(fakeR2.send).not.toHaveBeenCalled();
    expect(fakeR2.objects.size).toBe(0);
  });

  it('skips the PutObject when an async body resolves to null', async () => {
    schedule(async () => null);
    await runScheduledUpload();

    expect(fakeR2.send).not.toHaveBeenCalled();
  });
});
