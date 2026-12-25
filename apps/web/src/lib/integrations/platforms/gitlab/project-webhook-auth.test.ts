import { createHash } from 'node:crypto';
import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { getSecretUnavailableReason as GetSecretUnavailableReason } from '@kilocode/web-shared/lib/server-secret';
import type { selectGitLabProjectWebhookSigningKey as SelectGitLabProjectWebhookSigningKey } from './project-webhook-auth';

const CURRENT_SIGNING_KEY = 'a'.repeat(64);
const PREVIOUS_SIGNING_KEY = 'b'.repeat(64);

const mockReadServerSecret = jest.fn(async (_name: string): Promise<string> => '');

jest.mock('@kilocode/web-shared/lib/server-secret', () => {
  const actual = jest.requireActual<{
    getSecretUnavailableReason: typeof GetSecretUnavailableReason;
  }>('@kilocode/web-shared/lib/server-secret');
  return {
    getSecretUnavailableReason: actual.getSecretUnavailableReason,
    readServerSecret: (name: string) => mockReadServerSecret(name),
  };
});

let selectGitLabProjectWebhookSigningKey: typeof SelectGitLabProjectWebhookSigningKey;

function secretUnavailable(reason: string) {
  return Object.assign(new Error(`secret ${reason}`), { name: 'SecretUnavailableError', reason });
}

function signingKeyVersion(key: string): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 24);
}

function tokenForVersion(version: string): string {
  return `${version}.${'c'.repeat(64)}`;
}

describe('selectGitLabProjectWebhookSigningKey', () => {
  beforeAll(async () => {
    ({ selectGitLabProjectWebhookSigningKey } = await import('./project-webhook-auth'));
  });

  beforeEach(() => {
    mockReadServerSecret.mockReset();
    mockReadServerSecret.mockImplementation(async name => {
      if (name === 'GITLAB_PROJECT_WEBHOOK_SIGNING_KEY') return CURRENT_SIGNING_KEY;
      return '';
    });
  });

  it('returns null when the previous signing key is directly missing', async () => {
    const missing = secretUnavailable('missing');
    mockReadServerSecret.mockImplementation(async name => {
      if (name === 'GITLAB_PROJECT_WEBHOOK_SIGNING_KEY') return CURRENT_SIGNING_KEY;
      throw missing;
    });

    await expect(
      selectGitLabProjectWebhookSigningKey(tokenForVersion(signingKeyVersion(PREVIOUS_SIGNING_KEY)))
    ).resolves.toBeNull();
  });

  it('returns null when a wrapped previous signing key error is missing', async () => {
    const wrapped = new Error('wrapped secret read failure', {
      cause: secretUnavailable('missing'),
    });
    mockReadServerSecret.mockImplementation(async name => {
      if (name === 'GITLAB_PROJECT_WEBHOOK_SIGNING_KEY') return CURRENT_SIGNING_KEY;
      throw wrapped;
    });

    await expect(
      selectGitLabProjectWebhookSigningKey(tokenForVersion(signingKeyVersion(PREVIOUS_SIGNING_KEY)))
    ).resolves.toBeNull();
  });

  it('selects the previous key when the token matches a configured previous key', async () => {
    mockReadServerSecret.mockImplementation(async name => {
      if (name === 'GITLAB_PROJECT_WEBHOOK_SIGNING_KEY') return CURRENT_SIGNING_KEY;
      if (name === 'GITLAB_PROJECT_WEBHOOK_PREVIOUS_SIGNING_KEY') return PREVIOUS_SIGNING_KEY;
      return '';
    });

    await expect(
      selectGitLabProjectWebhookSigningKey(tokenForVersion(signingKeyVersion(PREVIOUS_SIGNING_KEY)))
    ).resolves.toEqual({
      key: PREVIOUS_SIGNING_KEY,
      version: signingKeyVersion(PREVIOUS_SIGNING_KEY),
    });
  });

  it.each(['unavailable', 'not_granted', 'denied'])(
    'rethrows a wrapped previous signing key %s error unchanged',
    async reason => {
      const wrapped = new Error('wrapped secret read failure', {
        cause: secretUnavailable(reason),
      });
      mockReadServerSecret.mockImplementation(async name => {
        if (name === 'GITLAB_PROJECT_WEBHOOK_SIGNING_KEY') return CURRENT_SIGNING_KEY;
        throw wrapped;
      });

      await expect(
        selectGitLabProjectWebhookSigningKey(
          tokenForVersion(signingKeyVersion(PREVIOUS_SIGNING_KEY))
        )
      ).rejects.toBe(wrapped);
    }
  );

  it('rethrows an unrelated previous signing key error unchanged', async () => {
    const failure = new Error('unrelated read failure');
    mockReadServerSecret.mockImplementation(async name => {
      if (name === 'GITLAB_PROJECT_WEBHOOK_SIGNING_KEY') return CURRENT_SIGNING_KEY;
      throw failure;
    });

    await expect(
      selectGitLabProjectWebhookSigningKey(tokenForVersion(signingKeyVersion(PREVIOUS_SIGNING_KEY)))
    ).rejects.toBe(failure);
  });
});
