import { GetObjectCommand, NoSuchKey, PutObjectCommand } from '@aws-sdk/client-s3';

type R2Credentials = { accessKeyId: string; secretAccessKey: string };

/** What `createR2Client` accepts: the keys, or a provider the SDK calls when it signs a request. */
type R2CredentialSource = R2Credentials | (() => Promise<R2Credentials>);

/** In-memory stand-in for an R2 client that supports string-bodied puts and gets. */
export function createFakeR2Client() {
  const objects = new Map<string, string>();
  const fake = {
    objects,
    credentialSource: null as R2CredentialSource | null,
    /** The credentials of the last request, resolved from a provider as the SDK does. */
    credentials: null as R2Credentials | null,
    async send(command: unknown) {
      const source = fake.credentialSource;
      fake.credentials = typeof source === 'function' ? await source() : source;
      if (command instanceof PutObjectCommand) {
        const { Bucket, Key, Body } = command.input;
        if (typeof Body !== 'string') {
          throw new Error('Fake R2 client only supports string bodies');
        }
        objects.set(`${Bucket}/${Key}`, Body);
        return {};
      }
      if (command instanceof GetObjectCommand) {
        const body = objects.get(`${command.input.Bucket}/${command.input.Key}`);
        if (body === undefined) {
          throw new NoSuchKey({ message: 'The specified key does not exist.', $metadata: {} });
        }
        return { Body: { transformToString: async () => body } };
      }
      throw new Error('Unsupported fake R2 command');
    },
  };
  return fake;
}

export type FakeR2Client = ReturnType<typeof createFakeR2Client>;

/**
 * Replacement for `@kilocode/web-shared/lib/r2/create-client` whose `createR2Client` always returns the
 * same fake and records the credentials it was created with. Retrieve the fake
 * with `jest.requireMock<FakeR2ClientModule>('@kilocode/web-shared/lib/r2/create-client').fakeR2`.
 */
export function createFakeR2ClientModule() {
  const fakeR2 = createFakeR2Client();
  return {
    fakeR2,
    createR2Client(credentials: R2CredentialSource) {
      fakeR2.credentialSource = credentials;
      return fakeR2;
    },
  };
}

export type FakeR2ClientModule = ReturnType<typeof createFakeR2ClientModule>;
