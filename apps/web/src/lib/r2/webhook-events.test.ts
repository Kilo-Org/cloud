import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type {
  deleteWebhookEventObjects as DeleteWebhookEventObjects,
  putWebhookEventObject as PutWebhookEventObject,
  webhookEventObjectKey as WebhookEventObjectKey,
  webhookEventsBucketName as WebhookEventsBucketName,
  WebhookEventObjectsDeleteError,
} from './webhook-events';

type Credentials = { accessKeyId: string; secretAccessKey: string };
type CommandInput = {
  Bucket?: string;
  Key?: string;
  Body?: string;
  ContentType?: string;
  Delete?: { Objects: { Key: string }[]; Quiet: boolean };
};
type Command = { input: CommandInput; name: string };

const mockSend = jest.fn<(command: Command) => Promise<{ Errors?: { Code?: string }[] }>>();
const mockCreateR2ClientReader = jest.fn((_readCredentials: () => Promise<Credentials>) => {
  return async () => ({ send: mockSend });
});

jest.mock('@kilocode/web-shared/lib/r2/create-client-reader', () => ({
  createR2ClientReader: (readCredentials: () => Promise<Credentials>) =>
    mockCreateR2ClientReader(readCredentials),
}));

jest.mock('@aws-sdk/client-s3', () => ({
  PutObjectCommand: jest
    .fn()
    .mockImplementation((input: unknown) => ({ input, name: 'PutObjectCommand' })),
  DeleteObjectsCommand: jest
    .fn()
    .mockImplementation((input: unknown) => ({ input, name: 'DeleteObjectsCommand' })),
}));

let deleteWebhookEventObjects: typeof DeleteWebhookEventObjects;
let putWebhookEventObject: typeof PutWebhookEventObject;
let webhookEventObjectKey: typeof WebhookEventObjectKey;
let webhookEventsBucketName: typeof WebhookEventsBucketName;
let readCredentials: () => Promise<Credentials>;
let DeleteError: typeof WebhookEventObjectsDeleteError;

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
    deleteWebhookEventObjects = webhookEvents.deleteWebhookEventObjects;
    putWebhookEventObject = webhookEvents.putWebhookEventObject;
    webhookEventObjectKey = webhookEvents.webhookEventObjectKey;
    webhookEventsBucketName = webhookEvents.webhookEventsBucketName;
    DeleteError = webhookEvents.WebhookEventObjectsDeleteError;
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

    it('throws when the access key id is missing', async () => {
      delete process.env.R2_WEBHOOK_EVENTS_ACCESS_KEY_ID;
      await expect(readCredentials()).rejects.toThrow('R2_WEBHOOK_EVENTS_ACCESS_KEY_ID');
    });

    it('throws when the secret access key is missing', async () => {
      delete process.env.R2_WEBHOOK_EVENTS_SECRET_ACCESS_KEY;
      await expect(readCredentials()).rejects.toThrow('R2_WEBHOOK_EVENTS_SECRET_ACCESS_KEY');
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

  describe('deleteWebhookEventObjects', () => {
    it('does nothing when the bucket is not configured', async () => {
      delete process.env.R2_WEBHOOK_EVENTS_BUCKET_NAME;

      await expect(deleteWebhookEventObjects(['2026/12/07/a.json'])).resolves.toBeUndefined();
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('does nothing for an empty key list', async () => {
      await expect(deleteWebhookEventObjects([])).resolves.toBeUndefined();
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('sends a quiet DeleteObjectsCommand for the keys', async () => {
      await deleteWebhookEventObjects(['2026/12/07/a.json', '2026/12/06/b.json']);

      expect(sentCommands()).toEqual([
        {
          name: 'DeleteObjectsCommand',
          input: {
            Bucket: 'webhook-events-bucket',
            Delete: {
              Objects: [{ Key: '2026/12/07/a.json' }, { Key: '2026/12/06/b.json' }],
              Quiet: true,
            },
          },
        },
      ]);
    });

    it('splits 2500 keys into requests of 1000, 1000 and 500', async () => {
      const keys = Array.from({ length: 2500 }, (_, index) => `2026/12/07/${index}.json`);

      await deleteWebhookEventObjects(keys);

      const batches = sentCommands().map(command => command.input.Delete?.Objects ?? []);
      expect(batches.map(batch => batch.length)).toEqual([1000, 1000, 500]);
      expect(batches.flat().map(object => object.Key)).toEqual(keys);
    });

    it('rejects when the response lists failed keys', async () => {
      mockSend.mockResolvedValue({ Errors: [{ Code: 'InternalError' }] });

      const result = deleteWebhookEventObjects(['2026/12/07/a.json']);
      await expect(result).rejects.toThrow(
        'Failed to delete 1 webhook event object(s): InternalError'
      );
      await expect(result).rejects.toBeInstanceOf(DeleteError);
    });

    it('wraps a failed request so callers can tell an R2 failure apart', async () => {
      const cause = new Error('socket hang up');
      mockSend.mockRejectedValue(cause);

      const result = deleteWebhookEventObjects(['2026/12/07/a.json']);
      await expect(result).rejects.toBeInstanceOf(DeleteError);
      await expect(result).rejects.toMatchObject({ cause });
    });

    it('stops after the first request that reports failures', async () => {
      const keys = Array.from({ length: 1500 }, (_, index) => `2026/12/07/${index}.json`);
      mockSend.mockResolvedValue({ Errors: [{}] });

      await expect(deleteWebhookEventObjects(keys)).rejects.toThrow('unknown');
      expect(mockSend).toHaveBeenCalledTimes(1);
    });
  });
});
