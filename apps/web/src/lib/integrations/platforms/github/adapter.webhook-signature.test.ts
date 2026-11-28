import crypto from 'crypto';

import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { verifyGitHubWebhookSignature } from './adapter';

/**
 * The jest moduleNameMapper redirects `@/lib/integrations/platforms/github/adapter`
 * to an always-accepting stub, so this suite imports `./adapter` to exercise the
 * real verifier.
 */

const STANDARD_SECRET = 'standard-webhook-secret';
const LITE_SECRET = 'lite-webhook-secret';
const PAYLOAD = JSON.stringify({ action: 'opened', installation: { id: 42 } });

function signatureFor(payload: string, secret: string): string {
  return `sha256=${crypto.createHmac('sha256', secret).update(payload).digest('hex')}`;
}

const ORIGINAL_STANDARD = process.env.GITHUB_APP_WEBHOOK_SECRET;
const ORIGINAL_LITE = process.env.GITHUB_LITE_APP_WEBHOOK_SECRET;

function setSecrets(standard: string | undefined, lite: string | undefined): void {
  setEnv('GITHUB_APP_WEBHOOK_SECRET', standard);
  setEnv('GITHUB_LITE_APP_WEBHOOK_SECRET', lite);
}

function setEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
    return;
  }
  process.env[name] = value;
}

afterEach(() => {
  globalThis.__kilocodeServerSecretRead = undefined;
  setSecrets(ORIGINAL_STANDARD, ORIGINAL_LITE);
});

describe('verifyGitHubWebhookSignature', () => {
  it('accepts a delivery signed with the configured secret', async () => {
    setSecrets(STANDARD_SECRET, LITE_SECRET);

    await expect(
      verifyGitHubWebhookSignature(PAYLOAD, signatureFor(PAYLOAD, STANDARD_SECRET), 'standard')
    ).resolves.toBe('valid');
    await expect(
      verifyGitHubWebhookSignature(PAYLOAD, signatureFor(PAYLOAD, LITE_SECRET), 'lite')
    ).resolves.toBe('valid');
  });

  it('reports an unconfigured secret and never accepts a signature made with an empty key', async () => {
    setSecrets(undefined, undefined);

    await expect(
      verifyGitHubWebhookSignature(PAYLOAD, signatureFor(PAYLOAD, ''), 'standard')
    ).resolves.toBe('unconfigured');
    await expect(
      verifyGitHubWebhookSignature(PAYLOAD, signatureFor(PAYLOAD, ''), 'lite')
    ).resolves.toBe('unconfigured');
  });

  it('treats an empty configured value as unconfigured', async () => {
    setSecrets('', '');

    await expect(
      verifyGitHubWebhookSignature(PAYLOAD, signatureFor(PAYLOAD, ''), 'lite')
    ).resolves.toBe('unconfigured');
  });

  it('rejects a signature made with a different key', async () => {
    setSecrets(STANDARD_SECRET, LITE_SECRET);

    await expect(
      verifyGitHubWebhookSignature(PAYLOAD, signatureFor(PAYLOAD, 'other-secret'), 'standard')
    ).resolves.toBe('invalid');
  });

  it('does not accept the lite app signature for the standard app', async () => {
    setSecrets(STANDARD_SECRET, LITE_SECRET);

    await expect(
      verifyGitHubWebhookSignature(PAYLOAD, signatureFor(PAYLOAD, LITE_SECRET), 'standard')
    ).resolves.toBe('invalid');
  });

  it('rejects a delivery whose body changed after signing', async () => {
    setSecrets(STANDARD_SECRET, LITE_SECRET);
    const signature = signatureFor(PAYLOAD, STANDARD_SECRET);

    await expect(verifyGitHubWebhookSignature(`${PAYLOAD} `, signature, 'standard')).resolves.toBe(
      'invalid'
    );
  });

  it('rejects a missing or malformed signature header', async () => {
    setSecrets(STANDARD_SECRET, LITE_SECRET);

    await expect(verifyGitHubWebhookSignature(PAYLOAD, '', 'standard')).resolves.toBe('invalid');
    await expect(verifyGitHubWebhookSignature(PAYLOAD, 'sha256=not-hex', 'standard')).resolves.toBe(
      'invalid'
    );
    await expect(verifyGitHubWebhookSignature(PAYLOAD, 'sha1=abc', 'standard')).resolves.toBe(
      'invalid'
    );
  });

  it('verifies with the installed read value, not the environment value', async () => {
    setSecrets('env-value-must-not-be-used', 'env-value-must-not-be-used');
    installServerSecretRead(async name =>
      name === 'GITHUB_APP_WEBHOOK_SECRET' ? STANDARD_SECRET : LITE_SECRET
    );

    await expect(
      verifyGitHubWebhookSignature(PAYLOAD, signatureFor(PAYLOAD, STANDARD_SECRET), 'standard')
    ).resolves.toBe('valid');
    await expect(
      verifyGitHubWebhookSignature(
        PAYLOAD,
        signatureFor(PAYLOAD, 'env-value-must-not-be-used'),
        'standard'
      )
    ).resolves.toBe('invalid');
  });

  it('rejects rather than reporting unconfigured or valid when the secret read fails', async () => {
    setSecrets(STANDARD_SECRET, LITE_SECRET);
    installServerSecretRead(async () => {
      throw new Error('STS unavailable');
    });

    await expect(
      verifyGitHubWebhookSignature(PAYLOAD, signatureFor(PAYLOAD, STANDARD_SECRET), 'standard')
    ).rejects.toThrow('STS unavailable');
  });
});
