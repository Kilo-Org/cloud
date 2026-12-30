import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
  SLACK_OAUTH_CREDENTIAL_ENVELOPE_SCHEME,
  type SlackCredentialOwner,
} from '@kilocode/worker-utils/slack-credential';
import type { EnvelopePrivateKeySlots } from '@kilocode/encryption';
import type { SlackOAuthCredential } from '@kilocode/db/schema';
import type {
  SlackCredentialDecryptionError as SlackCredentialDecryptionErrorClass,
  SlackCredentialDecryptionUnavailableError as SlackCredentialDecryptionUnavailableErrorClass,
} from '@/lib/integrations/platforms/slack/credential-encryption';
import type {
  SlackCredentialKeysetError as SlackCredentialKeysetErrorClass,
  SlackCredentialKeysetReadError as SlackCredentialKeysetReadErrorClass,
} from '@/lib/integrations/platforms/slack/credential-keyset';

const getSlackCredentialByIntegrationIdMock =
  jest.fn<(integrationId: string) => Promise<SlackOAuthCredential | undefined>>();
const decryptSlackBotTokenMock =
  jest.fn<
    (
      credential: SlackOAuthCredential,
      owner: SlackCredentialOwner,
      privateKeys?: EnvelopePrivateKeySlots
    ) => Promise<string | null>
  >();
const requireSlackCredentialKeysetMock = jest.fn<() => Promise<unknown>>();

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {},
  closeAllDrizzleConnections: jest.fn(),
}));

jest.mock('@kilocode/db/schema', () => ({
  platform_integrations: {},
}));

jest.mock('@/lib/integrations/platforms/slack/credential-store', () => ({
  getSlackCredentialByIntegrationId: (integrationId: string) =>
    getSlackCredentialByIntegrationIdMock(integrationId),
  decryptSlackBotToken: (
    credential: SlackOAuthCredential,
    owner: SlackCredentialOwner,
    privateKeys?: EnvelopePrivateKeySlots
  ) => decryptSlackBotTokenMock(credential, owner, privateKeys),
  readSlackCredentialOwner: jest.fn(),
}));

jest.mock('@/lib/integrations/platforms/slack/credential-keyset', () => {
  class SlackCredentialKeysetError extends Error {}
  class SlackCredentialKeysetReadError extends Error {}
  return {
    SlackCredentialKeysetError,
    SlackCredentialKeysetReadError,
    requireSlackCredentialKeyset: () => requireSlackCredentialKeysetMock(),
  };
});

type DecisionShape = {
  action: 'remove' | 'skip';
  code?: string;
  envelope?: { format: 'legacy-rsa' | 'gcp-kms'; keyId: string; privateKeyPresent?: boolean };
};

let decide: (
  integrationId: string,
  owner: SlackCredentialOwner,
  confirmMissingKey: string | null
) => Promise<DecisionShape>;

let SlackCredentialDecryptionError: typeof SlackCredentialDecryptionErrorClass;
let SlackCredentialDecryptionUnavailableError: typeof SlackCredentialDecryptionUnavailableErrorClass;
let SlackCredentialKeysetError: typeof SlackCredentialKeysetErrorClass;
let SlackCredentialKeysetReadError: typeof SlackCredentialKeysetReadErrorClass;

const INTEGRATION_ID = '00000000-0000-4000-8000-000000000001';
const OWNER = { type: 'user' as const, id: '00000000-0000-4000-8000-000000000002' };
const KMS_KEY_VERSION =
  'projects/kilocode/locations/europe-west3/keyRings/kilo-envelopes/cryptoKeys/slack-oauth/cryptoKeyVersions/7';

const gcpEnvelope = JSON.stringify({
  scheme: 'gcp-kms-aes-256-gcm',
  version: 1,
  kmsKeyVersionName: KMS_KEY_VERSION,
  wrappedDek: Buffer.alloc(32, 1).toString('base64'),
  iv: Buffer.alloc(12, 2).toString('base64'),
  tag: Buffer.alloc(16, 3).toString('base64'),
  ciphertext: Buffer.from('sealed').toString('base64'),
});

const legacyEnvelope = JSON.stringify({
  scheme: SLACK_OAUTH_CREDENTIAL_ENVELOPE_SCHEME,
  version: 1,
  keyId: 'slack-key-v1',
  ciphertext: {
    algorithm: 'rsa-aes-256-gcm',
    version: 1,
    encryptedData: 'ZGF0YQ==',
    encryptedDEK: 'ZGVr',
  },
});

function setDeployment(production: boolean) {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    VERCEL_ENV: production ? 'production' : 'preview',
    VERCEL_TARGET_ENV: production ? 'production' : 'preview',
  });
}

function storedCredential(ciphertext: string): SlackOAuthCredential {
  return {
    id: '00000000-0000-4000-8000-000000000003',
    platform_integration_id: INTEGRATION_ID,
    slack_team_id: 'T00000001',
    slack_enterprise_id: null,
    is_enterprise_install: false,
    bot_user_id: null,
    access_token_encrypted: ciphertext,
    access_token_expires_at: null,
    refresh_token_encrypted: null,
    granted_scopes: null,
    credential_version: 1,
    refresh_claimed_at: null,
    refresh_attempt_count: 0,
    next_refresh_attempt_at: null,
    last_refreshed_at: null,
    revoked_at: null,
    revocation_reason: null,
    last_used_at: null,
    created_at: '2026-11-21T00:00:00.000Z',
    updated_at: '2026-11-21T00:00:00.000Z',
  };
}

describe('remove unreadable Slack integration decision', () => {
  beforeEach(async () => {
    getSlackCredentialByIntegrationIdMock.mockReset();
    decryptSlackBotTokenMock.mockReset();
    requireSlackCredentialKeysetMock.mockReset();
    ({ decide } = await import('./d2026-11-21_remove-unreadable-slack-integration'));
    ({ SlackCredentialDecryptionError, SlackCredentialDecryptionUnavailableError } =
      await import('@/lib/integrations/platforms/slack/credential-encryption'));
    ({ SlackCredentialKeysetError, SlackCredentialKeysetReadError } =
      await import('@/lib/integrations/platforms/slack/credential-keyset'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('treats a usable Cloud KMS row as usable without loading the RSA keyset', async () => {
    setDeployment(true);
    const credential = storedCredential(gcpEnvelope);
    getSlackCredentialByIntegrationIdMock.mockResolvedValue(credential);
    decryptSlackBotTokenMock.mockResolvedValue('synthetic-value');

    await expect(decide(INTEGRATION_ID, OWNER, null)).resolves.toEqual({
      action: 'skip',
      code: 'stored_credential_usable',
      envelope: { format: 'gcp-kms', keyId: KMS_KEY_VERSION },
    });
    expect(decryptSlackBotTokenMock).toHaveBeenCalledWith(credential, OWNER, undefined);
    expect(requireSlackCredentialKeysetMock).not.toHaveBeenCalled();
  });

  it('removes a Cloud KMS row with a permanent decryption failure', async () => {
    setDeployment(true);
    const credential = storedCredential(gcpEnvelope);
    getSlackCredentialByIntegrationIdMock.mockResolvedValue(credential);
    decryptSlackBotTokenMock.mockRejectedValue(new SlackCredentialDecryptionError('access'));

    await expect(decide(INTEGRATION_ID, OWNER, null)).resolves.toEqual({
      action: 'remove',
      envelope: { format: 'gcp-kms', keyId: KMS_KEY_VERSION },
    });
    expect(decryptSlackBotTokenMock).toHaveBeenCalledWith(credential, OWNER, undefined);
    expect(requireSlackCredentialKeysetMock).not.toHaveBeenCalled();
  });

  it('skips a Cloud KMS row when KMS auth or configuration makes the read unavailable', async () => {
    setDeployment(true);
    const credential = storedCredential(gcpEnvelope);
    getSlackCredentialByIntegrationIdMock.mockResolvedValue(credential);
    decryptSlackBotTokenMock.mockRejectedValue(
      new SlackCredentialDecryptionUnavailableError('access')
    );

    await expect(decide(INTEGRATION_ID, OWNER, null)).resolves.toEqual({
      action: 'skip',
      code: 'kms_unavailable',
      envelope: { format: 'gcp-kms', keyId: KMS_KEY_VERSION },
    });
    expect(decryptSlackBotTokenMock).toHaveBeenCalledWith(credential, OWNER, undefined);
    expect(requireSlackCredentialKeysetMock).not.toHaveBeenCalled();
  });

  it('skips Cloud KMS rows as unavailable outside production', async () => {
    setDeployment(false);
    getSlackCredentialByIntegrationIdMock.mockResolvedValue(storedCredential(gcpEnvelope));

    await expect(decide(INTEGRATION_ID, OWNER, null)).resolves.toEqual({
      action: 'skip',
      code: 'kms_unavailable',
      envelope: { format: 'gcp-kms', keyId: KMS_KEY_VERSION },
    });
    expect(decryptSlackBotTokenMock).not.toHaveBeenCalled();
    expect(requireSlackCredentialKeysetMock).not.toHaveBeenCalled();
  });

  it('classifies a malformed Cloud KMS envelope as invalid ciphertext', async () => {
    setDeployment(true);
    const malformed = JSON.stringify({
      ...JSON.parse(gcpEnvelope),
      iv: Buffer.alloc(4, 2).toString('base64'),
    });
    getSlackCredentialByIntegrationIdMock.mockResolvedValue(storedCredential(malformed));

    await expect(decide(INTEGRATION_ID, OWNER, null)).resolves.toEqual({
      action: 'skip',
      code: 'ciphertext_invalid',
    });
    expect(decryptSlackBotTokenMock).not.toHaveBeenCalled();
    expect(requireSlackCredentialKeysetMock).not.toHaveBeenCalled();
  });

  it('propagates a transient Cloud KMS outage', async () => {
    setDeployment(true);
    getSlackCredentialByIntegrationIdMock.mockResolvedValue(storedCredential(gcpEnvelope));
    const outage = new SlackCredentialKeysetReadError();
    decryptSlackBotTokenMock.mockRejectedValue(outage);

    await expect(decide(INTEGRATION_ID, OWNER, null)).rejects.toBe(outage);
  });

  it('reports keyset_not_configured only for legacy RSA rows without a keyset', async () => {
    setDeployment(true);
    getSlackCredentialByIntegrationIdMock.mockResolvedValue(storedCredential(legacyEnvelope));
    requireSlackCredentialKeysetMock.mockRejectedValue(new SlackCredentialKeysetError());

    await expect(decide(INTEGRATION_ID, OWNER, null)).resolves.toEqual({
      action: 'skip',
      code: 'keyset_not_configured',
    });
    expect(decryptSlackBotTokenMock).not.toHaveBeenCalled();
  });

  it('rejects a malformed legacy envelope before loading the keyset', async () => {
    setDeployment(true);
    const malformed = JSON.stringify({
      ...JSON.parse(legacyEnvelope),
      ciphertext: { algorithm: 'rsa-aes-256-gcm', encryptedDEK: 'ZGVr' },
    });
    getSlackCredentialByIntegrationIdMock.mockResolvedValue(storedCredential(malformed));

    await expect(decide(INTEGRATION_ID, OWNER, null)).resolves.toEqual({
      action: 'skip',
      code: 'ciphertext_invalid',
    });
    expect(requireSlackCredentialKeysetMock).not.toHaveBeenCalled();
    expect(decryptSlackBotTokenMock).not.toHaveBeenCalled();
  });

  it('decrypts a legacy row whose key is present', async () => {
    setDeployment(true);
    const credential = storedCredential(legacyEnvelope);
    const privateKeys: EnvelopePrivateKeySlots = {
      active: { keyId: 'slack-key-v1', privateKeyPem: 'synthetic-private-key' },
    };
    getSlackCredentialByIntegrationIdMock.mockResolvedValue(credential);
    requireSlackCredentialKeysetMock.mockResolvedValue({ privateKeys });
    decryptSlackBotTokenMock.mockResolvedValue('synthetic-value');

    await expect(decide(INTEGRATION_ID, OWNER, null)).resolves.toEqual({
      action: 'skip',
      code: 'stored_credential_usable',
      envelope: { format: 'legacy-rsa', keyId: 'slack-key-v1', privateKeyPresent: true },
    });
    expect(decryptSlackBotTokenMock).toHaveBeenCalledWith(credential, OWNER, privateKeys);
  });

  it('requires --confirm-missing-key for a legacy row whose key is absent', async () => {
    setDeployment(true);
    getSlackCredentialByIntegrationIdMock.mockResolvedValue(storedCredential(legacyEnvelope));
    requireSlackCredentialKeysetMock.mockResolvedValue({
      privateKeys: { active: { keyId: 'other-key' } },
    });

    await expect(decide(INTEGRATION_ID, OWNER, null)).resolves.toEqual({
      action: 'skip',
      code: 'keyset_missing_private_key',
      envelope: { format: 'legacy-rsa', keyId: 'slack-key-v1', privateKeyPresent: false },
    });
    expect(decryptSlackBotTokenMock).not.toHaveBeenCalled();
  });

  it('removes a legacy row once a missing key is confirmed', async () => {
    setDeployment(true);
    const credential = storedCredential(legacyEnvelope);
    const privateKeys: EnvelopePrivateKeySlots = { active: { keyId: 'other-key' } };
    getSlackCredentialByIntegrationIdMock.mockResolvedValue(credential);
    requireSlackCredentialKeysetMock.mockResolvedValue({ privateKeys });
    decryptSlackBotTokenMock.mockRejectedValue(new SlackCredentialDecryptionError('access'));

    await expect(decide(INTEGRATION_ID, OWNER, 'slack-key-v1')).resolves.toEqual({
      action: 'remove',
      envelope: { format: 'legacy-rsa', keyId: 'slack-key-v1', privateKeyPresent: false },
    });
    expect(decryptSlackBotTokenMock).toHaveBeenCalledTimes(1);
    expect(decryptSlackBotTokenMock).toHaveBeenCalledWith(credential, OWNER, privateKeys);
  });
});
