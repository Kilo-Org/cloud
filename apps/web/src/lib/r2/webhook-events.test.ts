import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { getSecretUnavailableReason as GetSecretUnavailableReason } from '@kilocode/web-shared/lib/server-secret';
import type {
  putWebhookEventObject as PutWebhookEventObject,
  webhookEventObjectKey as WebhookEventObjectKey,
  webhookEventsBucketName as WebhookEventsBucketName,
  WebhookEventsCredentialsNotConfiguredError,
} from './webhook-events';

type Credentials = { accessKeyId: string; secretAccessKey: string };
type CommandInput = {
  Bucket?: string;
  Key?: string;
  Body?: string;
  ContentType?: string;
};
type Command = { input: CommandInput; name: string };

const mockSend = jest.fn<(command: Command) => Promise<object>>();
const mockCreateR2ClientReader = jest.fn((_readCredentials: () => Promise<Credentials>) => {
  return async () => ({ send: mockSend });
});

jest.mock('@kilocode/web-shared/lib/r2/create-client-reader', () => ({
  createR2ClientReader: (readCredentials: () => Promise<Credentials>) =>
    mockCreateR2ClientReader(readCredentials),
}));

const mockReadServerSecrets = jest.fn(async (names: readonly string[]) =>
  names.map(name => process.env[name] ?? '')
);
jest.mock('@kilocode/web-shared/lib/server-secret', () => {
  const actual = jest.requireActual<{
    getSecretUnavailableReason: typeof GetSecretUnavailableReason;
  }>('@kilocode/web-shared/lib/server-secret');
  return {
    getSecretUnavailableReason: actual.getSecretUnavailableReason,
    readServerSecrets: (names: readonly string[]) => mockReadServerSecrets(names),
  };
});

/** Shaped like the secrets client's error, which this module reads structurally. */
function secretUnavailable(reason: string) {
  return Object.assign(new Error(`secret ${reason}`), { name: 'SecretUnavailableError', reason });
}

jest.mock('@aws-sdk/client-s3', () => ({
  PutObjectCommand: jest
    .fn()
    .mockImplementation((input: unknown) => ({ input, name: 'PutObjectCommand' })),
}));

let putWebhookEventObject: typeof PutWebhookEventObject;
let webhookEventObjectKey: typeof WebhookEventObjectKey;
let webhookEventsBucketName: typeof WebhookEventsBucketName;
let readCredentials: () => Promise<Credentials>;
let NotConfiguredError: typeof WebhookEventsCredentialsNotConfiguredError;

const ENV_NAMES = [
  'R2_WEBHOOK_EVENTS_BUCKET_NAME',
  'R2_WEBHOOK_EVENTS_ACCESS_KEY_ID',
  'R2_WEBHOOK_EVENTS_SECRET_ACCESS_KEY',
] as const;
const originalEnv = Object.fromEntries(ENV_NAMES.map(name => [name, process.env[name]]));

function sentCommands(): Command[] {
  return mockSend.mock.calls.map(([command]) => command);
}

describe('webhook events R2 storage', () => {
  beforeAll(async () => {
    const webhookEvents = await import('./webhook-events');
    putWebhookEventObject = webhookEvents.putWebhookEventObject;
    webhookEventObjectKey = webhookEvents.webhookEventObjectKey;
    webhookEventsBucketName = webhookEvents.webhookEventsBucketName;
    NotConfiguredError = webhookEvents.WebhookEventsCredentialsNotConfiguredError;
    const captured = mockCreateR2ClientReader.mock.calls[0]?.[0];
    if (!captured) throw new Error('createR2ClientReader was not called at module load');
    readCredentials = captured;
  });

  beforeEach(() => {
    mockSend.mockResolvedValue({});
    process.env.R2_WEBHOOK_EVENTS_BUCKET_NAME = 'webhook-events-bucket';
    process.env.R2_WEBHOOK_EVENTS_ACCESS_KEY_ID = 'test-access-key-id';
    process.env.R2_WEBHOOK_EVENTS_SECRET_ACCESS_KEY = 'test-secret-access-key';
  });

  afterEach(() => {
    jest.clearAllMocks();
    for (const name of ENV_NAMES) {
      const value = originalEnv[name];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  describe('webhookEventObjectKey', () => {
    const id = '0f8fad5b-d9cb-469f-a165-70867728950e';

    it('uses the UTC date of an ISO timestamp', () => {
      expect(webhookEventObjectKey({ id, createdAt: '2026-12-07T23:59:59.999Z' })).toBe(
        `2026/12/07/${id}.json`
      );
    });

    it('maps a timestamp with a non-UTC offset to its UTC date', () => {
      expect(webhookEventObjectKey({ id, createdAt: '2026-12-08 00:30:00+02' })).toBe(
        `2026/12/07/${id}.json`
      );
    });

    it('accepts the PostgreSQL timestamp shape', () => {
      expect(webhookEventObjectKey({ id, createdAt: '2026-12-07 10:00:00.123456+00' })).toBe(
        `2026/12/07/${id}.json`
      );
    });
  });

  describe('webhookEventsBucketName', () => {
    it('returns the configured bucket', () => {
      expect(webhookEventsBucketName()).toBe('webhook-events-bucket');
    });

    it('is undefined when the variable is unset', () => {
      delete process.env.R2_WEBHOOK_EVENTS_BUCKET_NAME;
      expect(webhookEventsBucketName()).toBeUndefined();
    });

    it('is undefined when the variable is empty', () => {
      process.env.R2_WEBHOOK_EVENTS_BUCKET_NAME = '';
      expect(webhookEventsBucketName()).toBeUndefined();
    });
  });

  describe('credentials', () => {
    it('reads the access key pair from the environment', async () => {
      await expect(readCredentials()).resolves.toEqual({
        accessKeyId: 'test-access-key-id',
        secretAccessKey: 'test-secret-access-key',
      });
    });

    it('reports a missing access key id as not configured', async () => {
      delete process.env.R2_WEBHOOK_EVENTS_ACCESS_KEY_ID;
      const result = readCredentials();
      await expect(result).rejects.toThrow('R2_WEBHOOK_EVENTS_ACCESS_KEY_ID');
      await expect(result).rejects.toBeInstanceOf(NotConfiguredError);
    });

    it('reports a missing secret access key as not configured', async () => {
      delete process.env.R2_WEBHOOK_EVENTS_SECRET_ACCESS_KEY;
      const result = readCredentials();
      await expect(result).rejects.toThrow('R2_WEBHOOK_EVENTS_SECRET_ACCESS_KEY');
      await expect(result).rejects.toBeInstanceOf(NotConfiguredError);
    });

    it.each(['missing', 'not_granted'])(
      'reports a key STS answers %s for as not configured',
      async reason => {
        const cause = secretUnavailable(reason);
        mockReadServerSecrets.mockRejectedValueOnce(cause);

        const result = readCredentials();
        await expect(result).rejects.toBeInstanceOf(NotConfiguredError);
        await expect(result).rejects.toMatchObject({ cause });
      }
    );

    it('rethrows an STS outage unchanged', async () => {
      const outage = secretUnavailable('unavailable');
      mockReadServerSecrets.mockRejectedValueOnce(outage);

      await expect(readCredentials()).rejects.toBe(outage);
    });

    it.each(['missing', 'not_granted'])(
      'reports a cause-wrapped key STS answers %s for as not configured',
      async reason => {
        const wrapped = new Error('wrapped secret read failure', {
          cause: secretUnavailable(reason),
        });
        mockReadServerSecrets.mockRejectedValueOnce(wrapped);

        const result = readCredentials();
        await expect(result).rejects.toBeInstanceOf(NotConfiguredError);
        await expect(result).rejects.toMatchObject({ cause: wrapped });
      }
    );

    it('rethrows a cause-wrapped STS outage unchanged', async () => {
      const wrapped = new Error('wrapped secret read failure', {
        cause: secretUnavailable('unavailable'),
      });
      mockReadServerSecrets.mockRejectedValueOnce(wrapped);

      await expect(readCredentials()).rejects.toBe(wrapped);
    });
  });

  describe('putWebhookEventObject', () => {
    it('sends a PutObjectCommand with the JSON body', async () => {
      const body = JSON.stringify({ payload: { a: 1 }, headers: { b: '2' } });

      await putWebhookEventObject('2026/12/07/event.json', body);

      expect(sentCommands()).toEqual([
        {
          name: 'PutObjectCommand',
          input: {
            Bucket: 'webhook-events-bucket',
            Key: '2026/12/07/event.json',
            Body: body,
            ContentType: 'application/json; charset=utf-8',
          },
        },
      ]);
    });

    it('throws without sending when the bucket is not configured', async () => {
      delete process.env.R2_WEBHOOK_EVENTS_BUCKET_NAME;

      await expect(putWebhookEventObject('2026/12/07/event.json', '{}')).rejects.toThrow(
        'R2_WEBHOOK_EVENTS_BUCKET_NAME'
      );
      expect(mockSend).not.toHaveBeenCalled();
    });
  });
});
