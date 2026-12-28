import { afterEach, describe, expect, it, jest } from '@jest/globals';
import {
  installServerSecretRead,
  type ServerSecretRead,
} from '@kilocode/web-shared/lib/server-secret';
import {
  readAnthropicUserProfileHashKey,
  readConfiguredAnthropicUserProfileHashKey,
} from './hash-key';

const NAME = 'ANTHROPIC_USER_PROFILE_HASH_KEY';

function withKey(value: string | undefined) {
  const env = { ...process.env };
  if (value === undefined) delete env[NAME];
  else env[NAME] = value;
  jest.replaceProperty(process, 'env', env);
}

describe('readAnthropicUserProfileHashKey', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('reads a base64 key of at least 32 bytes', async () => {
    const key = Buffer.alloc(32, 3);
    withKey(` ${key.toString('base64')}\n`);
    await expect(readAnthropicUserProfileHashKey()).resolves.toEqual(key);
    withKey(key.toString('base64').replace(/=+$/, ''));
    await expect(readAnthropicUserProfileHashKey()).resolves.toEqual(key);
  });

  it.each([
    undefined,
    '',
    '   ',
    Buffer.alloc(31, 3).toString('base64'),
    `!${'A'.repeat(44)}`,
    `${'A'.repeat(22)} ${'A'.repeat(22)}`,
    'A'.repeat(45),
    `${'A'.repeat(44)}==`,
  ])('treats %p as not configured', async value => {
    withKey(value);
    await expect(readAnthropicUserProfileHashKey()).resolves.toBeNull();
  });
});

describe('readConfiguredAnthropicUserProfileHashKey', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    delete globalThis.__kilocodeServerSecretRead;
  });

  it('throws when the secret read fails, where the lenient read returns null', async () => {
    const read: ServerSecretRead = async () => {
      throw new Error('STS unavailable');
    };
    read.fromSts = () => true;
    read.many = async () => {
      throw new Error('STS unavailable');
    };
    installServerSecretRead(read);

    await expect(readConfiguredAnthropicUserProfileHashKey()).rejects.toThrow('STS unavailable');
    await expect(readAnthropicUserProfileHashKey()).resolves.toBeNull();
  });
});
