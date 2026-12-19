import { describe, expect, it } from '@jest/globals';
import {
  classifyEnvelope,
  createGcpKmsDecrypter,
  GcpKmsError,
  type AnyEncryptedEnvelope,
} from '@kilocode/encryption';
import {
  aadForEncryptedSecret,
  buildKiloClawChannelSecretAad,
} from '@kilocode/kiloclaw-secret-catalog';
import {
  createWebKmsEncrypter,
  createWebKmsEnvelopeSealer,
  WEB_KMS_KEY_NAMES,
} from '@/lib/gcp/kms-envelope';
import { fakeGcpKms } from '@/lib/gcp/kms-test-fake';
import { kiloClawSecretSealer, provisionSandboxId } from './encryption';
import {
  encryptChannelsPatchForWorker,
  encryptProvisionChannelsForWorker,
  encryptProvisionSecretsForWorker,
  encryptSecretsPatchForWorker,
} from './provision-secrets';

const INSTANCE_ID = '0b7d1c9e-2f4a-4c8b-9e1d-3a5f7c9b1d2e';
const SANDBOX_ID = 'ki_0b7d1c9e2f4a4c8b9e1d3a5f7c9b1d2e';

function kmsFixture() {
  const kms = fakeGcpKms();
  const sealer = createWebKmsEnvelopeSealer(
    'kiloclaw-env',
    createWebKmsEncrypter('kiloclaw-env', kms.options)
  );
  // The worker's decrypter, holding no RSA key.
  const decrypter = createGcpKmsDecrypter({
    keyName: WEB_KMS_KEY_NAMES['kiloclaw-env'],
    federatedBinding: { fetch: kms.options.fetch },
  });
  const open = (envelope: AnyEncryptedEnvelope | null | undefined, aad: string) => {
    if (!envelope || classifyEnvelope(envelope) !== 'gcp-kms' || !('scheme' in envelope)) {
      throw new Error('Expected a Cloud KMS envelope');
    }
    return decrypter.decrypt(envelope, aad);
  };
  return { kms, sealer, open };
}

describe('KiloClaw secrets sealed with Cloud KMS', () => {
  it('binds a provision to the sandbox the worker derives from the instance id', () => {
    expect(provisionSandboxId(INSTANCE_ID)).toBe(SANDBOX_ID);
    expect(provisionSandboxId(null)).toBeNull();
  });

  it('seals provision channels and secrets under the AADs the worker opens them with', async () => {
    const { sealer, open } = kmsFixture();
    const writer = kiloClawSecretSealer(provisionSandboxId(INSTANCE_ID), sealer);

    const channels = await encryptProvisionChannelsForWorker(
      { telegramBotToken: 'tg-token', slackBotToken: undefined },
      writer
    );
    const secrets = await encryptProvisionSecretsForWorker(
      { telegramBotToken: 'tg-mirror', CUSTOM_SECRET: 'custom' },
      writer
    );

    expect(Object.keys(channels ?? {})).toEqual(['telegramBotToken']);
    await expect(
      open(
        channels?.telegramBotToken,
        buildKiloClawChannelSecretAad(SANDBOX_ID, 'telegramBotToken')
      )
    ).resolves.toBe('tg-token');
    // A channel field sent as a secret keeps the channel AAD, as the worker's reader expects.
    await expect(
      open(secrets?.TELEGRAM_BOT_TOKEN, aadForEncryptedSecret(SANDBOX_ID, 'TELEGRAM_BOT_TOKEN'))
    ).resolves.toBe('tg-mirror');
    await expect(
      open(secrets?.CUSTOM_SECRET, aadForEncryptedSecret(SANDBOX_ID, 'CUSTOM_SECRET'))
    ).resolves.toBe('custom');
  });

  it('seals patches under the active sandbox and refuses another sandbox', async () => {
    const { sealer, open } = kmsFixture();
    const writer = kiloClawSecretSealer(SANDBOX_ID, sealer);

    const channels = await encryptChannelsPatchForWorker(
      { discordBotToken: 'discord', slackAppToken: null },
      writer
    );
    const secrets = await encryptSecretsPatchForWorker(
      { slackBotToken: 'slack-bot', CUSTOM_SECRET: 'custom', REMOVED: null },
      writer
    );

    expect(channels.slackAppToken).toBeNull();
    expect(secrets.REMOVED).toBeNull();
    await expect(
      open(channels.discordBotToken, buildKiloClawChannelSecretAad(SANDBOX_ID, 'discordBotToken'))
    ).resolves.toBe('discord');
    await expect(
      open(secrets.slackBotToken, buildKiloClawChannelSecretAad(SANDBOX_ID, 'slackBotToken'))
    ).resolves.toBe('slack-bot');
    await expect(
      open(secrets.CUSTOM_SECRET, aadForEncryptedSecret('ki_other', 'CUSTOM_SECRET'))
    ).rejects.toThrow(GcpKmsError);
  });

  it('refuses secrets on a fresh provision, whose sandbox the worker has not named yet', async () => {
    const { kms, sealer } = kmsFixture();
    const writer = kiloClawSecretSealer(provisionSandboxId(null), sealer);

    await expect(
      encryptProvisionChannelsForWorker({ telegramBotToken: 'tg-token' }, writer)
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    await expect(encryptProvisionSecretsForWorker(undefined, writer)).resolves.toBeUndefined();
    expect(kms.calls).toEqual([]);
  });

  it('fails closed when Cloud KMS fails and never writes an RSA envelope', async () => {
    const { kms, sealer } = kmsFixture();
    kms.failWith(503);

    await expect(
      encryptSecretsPatchForWorker(
        { CUSTOM_SECRET: 'custom' },
        kiloClawSecretSealer(SANDBOX_ID, sealer)
      )
    ).rejects.toThrow(GcpKmsError);
  });
});

describe('KiloClaw secrets outside production', () => {
  it('keeps the legacy RSA writer', async () => {
    expect(createWebKmsEnvelopeSealer('kiloclaw-env')).toBeUndefined();

    const secrets = await encryptSecretsPatchForWorker(
      { CUSTOM_SECRET: 'custom' },
      kiloClawSecretSealer(SANDBOX_ID)
    );

    expect(classifyEnvelope(secrets.CUSTOM_SECRET)).toBe('legacy-rsa');
  });
});
