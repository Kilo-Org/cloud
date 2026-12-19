import type { EncryptedEnvelope } from '@kilocode/encryption';
import type { KiloClawSecretSealer } from '@/lib/kiloclaw/encryption';
import { encryptProvisionSecretsForWorker } from './provision-secrets';

/** A recognisable envelope naming the slot and value it sealed. */
function sealed(slot: string, value: string): EncryptedEnvelope {
  return {
    encryptedData: `${slot}:${value}`,
    encryptedDEK: 'dek',
    algorithm: 'rsa-aes-256-gcm',
    version: 1,
  };
}

const sealer: KiloClawSecretSealer = {
  channel: async (field, value) => sealed(`channel:${field}`, value),
  envVar: async (envVarName, value) => sealed(envVarName, value),
  googleTarball: async value => sealed('google', value),
};

describe('encryptProvisionSecretsForWorker', () => {
  it('maps valid manual Composio secret keys to worker env var names before encrypting', async () => {
    await expect(
      encryptProvisionSecretsForWorker(
        { composioConsumerKey: 'ck_manual_credential_123', CUSTOM_SECRET: 'kept' },
        sealer
      )
    ).resolves.toEqual({
      COMPOSIO_CONSUMER_KEY: sealed('COMPOSIO_CONSUMER_KEY', 'ck_manual_credential_123'),
      CUSTOM_SECRET: sealed('CUSTOM_SECRET', 'kept'),
    });
  });

  it('keeps manual Composio validation when secrets are passed during provision', async () => {
    await expect(
      encryptProvisionSecretsForWorker({ composioConsumerKey: 'ck_short' }, sealer)
    ).rejects.toThrow('Composio consumer keys start with ck_');
  });

  it('rejects a Composio CLI user API key, which belongs to a different surface', async () => {
    await expect(
      encryptProvisionSecretsForWorker({ composioConsumerKey: 'uak_manual_credential_123' }, sealer)
    ).rejects.toThrow('Composio consumer keys start with ck_');
  });

  // Credentials configured before the Composio Connect switch keep flowing to
  // the instance as ordinary custom secrets, so a stale CLI login is not
  // silently broken by an upgrade.
  it('passes legacy Composio CLI env vars through untouched', async () => {
    await expect(
      encryptProvisionSecretsForWorker(
        { COMPOSIO_USER_API_KEY: 'uak_manual_credential_123', COMPOSIO_ORG: 'org-1' },
        sealer
      )
    ).resolves.toEqual({
      COMPOSIO_USER_API_KEY: sealed('COMPOSIO_USER_API_KEY', 'uak_manual_credential_123'),
      COMPOSIO_ORG: sealed('COMPOSIO_ORG', 'org-1'),
    });
  });
});
