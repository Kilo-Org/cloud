import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { generateKeyPairSync } from 'node:crypto';
import { SLACK_OAUTH_CREDENTIAL_ENVELOPE_SCHEME } from '@kilocode/worker-utils/slack-credential';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import {
  SlackCredentialDecryptionError,
  decryptSlackCredentialSecret,
  encryptSlackCredentialSecret,
  type SlackCredentialIdentity,
} from './credential-encryption';

const testKeyPair = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const TEST_KEY_ID = 'slack-credential-key-v1';
const TEST_KEYSET = JSON.stringify({
  active: { keyId: TEST_KEY_ID, publicKeyPem: testKeyPair.publicKey },
  decrypt: [{ keyId: TEST_KEY_ID, privateKeyPem: testKeyPair.privateKey }],
});

function installKeysetRead(keyset: string) {
  installServerSecretRead(async name => {
    if (name !== 'SLACK_CREDENTIAL_KEYSET_JSON') throw new Error(`unexpected secret read: ${name}`);
    return keyset;
  });
}

const identity: SlackCredentialIdentity = {
  credentialId: 'credential-1',
  integrationId: 'integration-1',
  slackTeamId: 'T00000001',
  owner: { type: 'org', id: 'organization-1' },
  credentialVersion: 1,
};

const BOT_TOKEN = 'xoxb-not-a-real-token';

describe('Slack credential encryption', () => {
  beforeEach(() => {
    installKeysetRead(TEST_KEYSET);
  });

  afterEach(() => {
    globalThis.__kilocodeServerSecretRead = undefined;
  });

  it('round-trips a secret and does not leak the plaintext into the envelope', async () => {
    const ciphertext = await encryptSlackCredentialSecret(BOT_TOKEN, identity, 'access');

    expect(ciphertext).not.toContain(BOT_TOKEN);
    expect(JSON.parse(ciphertext)).toMatchObject({
      scheme: SLACK_OAUTH_CREDENTIAL_ENVELOPE_SCHEME,
      version: 1,
      keyId: TEST_KEY_ID,
    });
    await expect(decryptSlackCredentialSecret(ciphertext, identity, 'access')).resolves.toBe(
      BOT_TOKEN
    );
  });

  it('binds the ciphertext to the secret kind', async () => {
    const ciphertext = await encryptSlackCredentialSecret(BOT_TOKEN, identity, 'access');

    await expect(decryptSlackCredentialSecret(ciphertext, identity, 'refresh')).rejects.toThrow(
      SlackCredentialDecryptionError
    );
  });

  // Each case is a way an attacker with database rows could try to reuse ciphertext.
  it.each([
    ['a different credential row', { credentialId: 'credential-2' }],
    ['a different integration', { integrationId: 'integration-2' }],
    ['a different Slack workspace', { slackTeamId: 'T00000002' }],
    ['a different owner id', { owner: { type: 'org', id: 'organization-2' } as const }],
    ['a different owner type', { owner: { type: 'user', id: 'organization-1' } as const }],
    ['a bumped credential version', { credentialVersion: 2 }],
  ])('refuses to decrypt under %s', async (_label, override) => {
    const ciphertext = await encryptSlackCredentialSecret(BOT_TOKEN, identity, 'access');

    await expect(
      decryptSlackCredentialSecret(ciphertext, { ...identity, ...override }, 'access')
    ).rejects.toThrow(SlackCredentialDecryptionError);
  });

  it('does not include the underlying error message in the thrown error', async () => {
    const ciphertext = await encryptSlackCredentialSecret(BOT_TOKEN, identity, 'access');

    const error = await decryptSlackCredentialSecret(
      ciphertext,
      { ...identity, credentialVersion: 2 },
      'access'
    ).then(
      () => {
        throw new Error('Expected decryption to fail');
      },
      (caught: unknown) => caught
    );

    expect(error).toBeInstanceOf(SlackCredentialDecryptionError);
    expect((error as SlackCredentialDecryptionError).message).toBe(
      'Failed to decrypt Slack access token'
    );
    expect((error as SlackCredentialDecryptionError).kind).toBe('access');
  });

  it('rejects an envelope written under a different scheme', async () => {
    const ciphertext = await encryptSlackCredentialSecret(BOT_TOKEN, identity, 'access');
    const foreign = JSON.stringify({ ...JSON.parse(ciphertext), scheme: 'some-other-scheme' });

    await expect(decryptSlackCredentialSecret(foreign, identity, 'access')).rejects.toThrow(
      SlackCredentialDecryptionError
    );
  });

  it('reports an unconfigured keyset as an unreadable credential', async () => {
    const ciphertext = await encryptSlackCredentialSecret(BOT_TOKEN, identity, 'access');
    installKeysetRead('');

    await expect(decryptSlackCredentialSecret(ciphertext, identity, 'access')).rejects.toThrow(
      SlackCredentialDecryptionError
    );
  });

  it('propagates a failed keyset read instead of reporting the credential unreadable', async () => {
    const ciphertext = await encryptSlackCredentialSecret(BOT_TOKEN, identity, 'access');
    const readFailure = new Error('STS unavailable');
    installServerSecretRead(async () => {
      throw readFailure;
    });

    const error = await decryptSlackCredentialSecret(ciphertext, identity, 'access').catch(
      (caught: unknown) => caught
    );

    expect(error).toBe(readFailure);
    expect(error).not.toBeInstanceOf(SlackCredentialDecryptionError);
    await expect(encryptSlackCredentialSecret(BOT_TOKEN, identity, 'access')).rejects.toBe(
      readFailure
    );
  });
});
