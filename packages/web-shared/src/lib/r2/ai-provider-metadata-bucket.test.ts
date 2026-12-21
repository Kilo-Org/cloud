import { SecretUnavailableError } from '@kilocode/secrets-client';
import {
  aiProviderMetadataBucketName,
  getAiProviderMetadataBucket,
  invalidateAiProviderMetadataBucketCache,
  readAiProviderMetadata,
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
  invalidateAiProviderMetadataBucketCache();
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

describe('debug logging and caching', () => {
  const { fakeR2 } = jest.requireMock<FakeR2ClientModule>(
    '@kilocode/web-shared/lib/r2/create-client'
  );
  let now = 1_000_000;
  const authError = Object.assign(new Error('denied'), {
    name: 'AccessDenied',
    $metadata: { httpStatusCode: 403 },
  });
  const schedule = (body: () => string | null | Promise<string | null>) =>
    scheduleAiProviderMetadataArchive({
      bucket: 'test-bucket',
      logSource: 'test',
      logContext: { usageId: 'usage-1' },
      key: 'usage-1.json',
      body,
    });
  async function runScheduledUpload(index = 0) {
    const callback = jest.mocked(after).mock.calls[index]?.[0];
    if (typeof callback !== 'function') throw new Error('Expected an after callback');
    await callback();
  }

  beforeEach(() => {
    invalidateAiProviderMetadataBucketCache();
    jest.mocked(after).mockReset();
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    fakeR2.objects.clear();
    fakeR2.credentials = null;
    jest.spyOn(fakeR2, 'send');
  });

  afterEach(() => {
    invalidateAiProviderMetadataBucketCache();
  });

  it('emits no debug logs on the default path', async () => {
    expect(aiProviderMetadataBucketName('test')).toBe('test-bucket');
    await getAiProviderMetadataBucket('test');
    schedule(() => '{"a":1}');
    await runScheduledUpload();

    delete process.env.R2_AI_PROVIDER_METADATA_BUCKET_NAME;
    invalidateAiProviderMetadataBucketCache();
    expect(aiProviderMetadataBucketName('test')).toBeUndefined();
    expect(console.debug).not.toHaveBeenCalled();
  });

  it('keeps the four debug log messages when explicitly enabled', async () => {
    process.env.DEBUG_AI_PROVIDER_METADATA_ARCHIVE = 'true';
    invalidateAiProviderMetadataBucketCache();

    delete process.env.R2_AI_PROVIDER_METADATA_SECRET_ACCESS_KEY;
    expect(aiProviderMetadataBucketName('test')).toBeUndefined();
    expect(console.debug).toHaveBeenCalledWith('[test] capture disabled: missing configuration', {
      accountConfigured: true,
      bucketConfigured: true,
      accessKeyIdConfigured: true,
      secretAccessKeyConfigured: false,
    });

    process.env.R2_AI_PROVIDER_METADATA_SECRET_ACCESS_KEY = 'environment-secret';
    installServerSecretRead(async () => '');
    invalidateAiProviderMetadataBucketCache();
    await expect(getAiProviderMetadataBucket('test')).resolves.toBeUndefined();
    expect(console.debug).toHaveBeenCalledWith('[test] capture disabled: missing configuration', {
      accessKeyIdConfigured: false,
      secretAccessKeyConfigured: false,
    });

    globalThis.__kilocodeServerSecretRead = undefined;
    invalidateAiProviderMetadataBucketCache();
    schedule(() => '{"a":1}');
    await runScheduledUpload();
    expect(console.debug).toHaveBeenCalledWith('[test] scheduling archive', {
      usageId: 'usage-1',
      bucket: 'test-bucket',
    });
    expect(console.debug).toHaveBeenCalledWith('[test] archived metadata', {
      usageId: 'usage-1',
      bucket: 'test-bucket',
    });
  });

  it('caches bucket configuration until the TTL expires', () => {
    expect(aiProviderMetadataBucketName('test')).toBe('test-bucket');
    process.env.R2_AI_PROVIDER_METADATA_BUCKET_NAME = 'changed-within-ttl';
    expect(aiProviderMetadataBucketName('test')).toBe('test-bucket');

    now += 60_000;
    expect(aiProviderMetadataBucketName('test')).toBe('changed-within-ttl');

    process.env = {
      ...process.env,
      R2_AI_PROVIDER_METADATA_BUCKET_NAME: 'replaced-env',
    };
    expect(aiProviderMetadataBucketName('test')).toBe('replaced-env');
  });

  it('caches credentials until the TTL expires', async () => {
    const many = jest.fn(async () => ['sts-access-key-id', 'sts-secret']);
    installServerSecretRead(snapshotRead(many));

    await expect(getAiProviderMetadataBucket('test')).resolves.toEqual({
      bucket: 'test-bucket',
      accessKeyId: 'sts-access-key-id',
      secretAccessKey: 'sts-secret',
    });
    await expect(getAiProviderMetadataBucket('test')).resolves.toEqual({
      bucket: 'test-bucket',
      accessKeyId: 'sts-access-key-id',
      secretAccessKey: 'sts-secret',
    });
    expect(many).toHaveBeenCalledTimes(1);

    now += 60_000;
    await getAiProviderMetadataBucket('test');
    expect(many).toHaveBeenCalledTimes(2);
  });

  it('coalesces concurrent credential reads', async () => {
    let release!: (values: string[]) => void;
    const many = jest.fn(
      () =>
        new Promise<string[]>(resolve => {
          release = resolve;
        })
    );
    installServerSecretRead(snapshotRead(many));

    const first = getAiProviderMetadataBucket('test');
    const second = getAiProviderMetadataBucket('test');
    await Promise.resolve();
    expect(many).toHaveBeenCalledTimes(1);

    release(['sts-access-key-id', 'sts-secret']);
    await expect(Promise.all([first, second])).resolves.toEqual([
      { bucket: 'test-bucket', accessKeyId: 'sts-access-key-id', secretAccessKey: 'sts-secret' },
      { bucket: 'test-bucket', accessKeyId: 'sts-access-key-id', secretAccessKey: 'sts-secret' },
    ]);
  });

  it('does not cache failed credential reads', async () => {
    const many = jest
      .fn()
      .mockRejectedValueOnce(new SecretUnavailableError('unavailable'))
      .mockResolvedValueOnce(['sts-access-key-id', 'sts-secret']);
    installServerSecretRead(snapshotRead(many));

    await expect(getAiProviderMetadataBucket('test')).rejects.toThrow(SecretUnavailableError);
    await expect(getAiProviderMetadataBucket('test')).resolves.toEqual({
      bucket: 'test-bucket',
      accessKeyId: 'sts-access-key-id',
      secretAccessKey: 'sts-secret',
    });
    expect(many).toHaveBeenCalledTimes(2);
  });

  it('clears configuration, credentials, and the client on explicit invalidation', async () => {
    let accessKeyId = 'first-sts-key-id';
    const read: ServerSecretRead = async name =>
      name === ACCESS_KEY_ID ? accessKeyId : 'sts-secret';
    read.fromSts = () => true;
    installServerSecretRead(read);

    expect(aiProviderMetadataBucketName('test')).toBe('test-bucket');
    schedule(() => '{"a":1}');
    await runScheduledUpload(0);
    expect(fakeR2.credentials).toEqual({
      accessKeyId: 'first-sts-key-id',
      secretAccessKey: 'sts-secret',
    });

    process.env.R2_AI_PROVIDER_METADATA_BUCKET_NAME = 'rotated-bucket';
    accessKeyId = 'rotated-sts-key-id';
    invalidateAiProviderMetadataBucketCache();
    expect(aiProviderMetadataBucketName('test')).toBe('rotated-bucket');

    jest.mocked(after).mockClear();
    scheduleAiProviderMetadataArchive({
      bucket: 'rotated-bucket',
      logSource: 'test',
      logContext: { usageId: 'usage-2' },
      key: 'usage-2.json',
      body: () => '{"b":2}',
    });
    await runScheduledUpload(0);
    expect(fakeR2.credentials).toEqual({
      accessKeyId: 'rotated-sts-key-id',
      secretAccessKey: 'sts-secret',
    });
  });

  it('prevents a stale in-flight read from repopulating the cache after invalidation', async () => {
    let release!: (values: string[]) => void;
    const staleMany = jest.fn(
      () =>
        new Promise<string[]>(resolve => {
          release = resolve;
        })
    );
    installServerSecretRead(snapshotRead(staleMany));

    const stale = getAiProviderMetadataBucket('test');
    await Promise.resolve();
    invalidateAiProviderMetadataBucketCache();

    const freshMany = jest.fn(async () => ['fresh-id', 'fresh-secret']);
    installServerSecretRead(snapshotRead(freshMany));
    await expect(getAiProviderMetadataBucket('test')).resolves.toEqual({
      bucket: 'test-bucket',
      accessKeyId: 'fresh-id',
      secretAccessKey: 'fresh-secret',
    });

    release(['stale-id', 'stale-secret']);
    await expect(stale).resolves.toEqual({
      bucket: 'test-bucket',
      accessKeyId: 'stale-id',
      secretAccessKey: 'stale-secret',
    });
    await expect(getAiProviderMetadataBucket('test')).resolves.toEqual({
      bucket: 'test-bucket',
      accessKeyId: 'fresh-id',
      secretAccessKey: 'fresh-secret',
    });
    expect(freshMany).toHaveBeenCalledTimes(1);
  });

  it('invalidates cached credentials after an S3 auth failure on upload', async () => {
    let accessKeyId = 'first-sts-key-id';
    const read: ServerSecretRead = async name =>
      name === ACCESS_KEY_ID ? accessKeyId : 'sts-secret';
    read.fromSts = () => true;
    installServerSecretRead(read);
    jest.mocked(fakeR2.send).mockRejectedValueOnce(authError);

    schedule(() => '{"a":1}');
    await runScheduledUpload(0);

    accessKeyId = 'rotated-sts-key-id';
    schedule(() => '{"b":2}');
    await runScheduledUpload(1);
    expect(fakeR2.credentials).toEqual({
      accessKeyId: 'rotated-sts-key-id',
      secretAccessKey: 'sts-secret',
    });
  });

  it('invalidates cached credentials after an S3 auth failure on read', async () => {
    let accessKeyId = 'first-sts-key-id';
    const read: ServerSecretRead = async name =>
      name === ACCESS_KEY_ID ? accessKeyId : 'sts-secret';
    read.fromSts = () => true;
    installServerSecretRead(read);
    jest.mocked(fakeR2.send).mockRejectedValueOnce(authError);

    await expect(readAiProviderMetadata('usage-1', 'test')).rejects.toThrow('denied');

    accessKeyId = 'rotated-sts-key-id';
    await expect(readAiProviderMetadata('usage-1', 'test')).resolves.toEqual({
      status: 'not-found',
    });
    expect(fakeR2.credentials).toEqual({
      accessKeyId: 'rotated-sts-key-id',
      secretAccessKey: 'sts-secret',
    });
  });
});
