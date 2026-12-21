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
  MAX_SECRETS_PER_WRITE,
} from '@kilocode/kiloclaw-secret-catalog';
import {
  createWebKmsEncrypter,
  createWebKmsEnvelopeSealer,
  WEB_KMS_KEY_NAMES,
} from '@/lib/gcp/kms-envelope';
import { fakeGcpKms } from '@/lib/gcp/kms-test-fake';
import { kiloClawSecretSealer, type KiloClawStatusReader } from './encryption';
import {
  encryptChannelsPatchForWorker,
  encryptProvisionChannelsForWorker,
  encryptProvisionSecretsForWorker,
  encryptSecretsPatchForWorker,
} from './provision-secrets';

const USER_ID = 'user-1';
const INSTANCE_ID = '0b7d1c9e-2f4a-4c8b-9e1d-3a5f7c9b1d2e';
const KI_SANDBOX = 'ki_0b7d1c9e2f4a4c8b9e1d3a5f7c9b1d2e';
/** A legacy row's userId-derived sandboxId. */
const LEGACY_ROW_SANDBOX = 'dXNlci0x';
/** The sandbox a legacy DO holds after it drifted from its row. */
const DRIFTED_DO_SANDBOX = 'ki_99999999999940009999999999999999';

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

/** A worker status stand-in that answers with the DO's own sandboxId and records each read. */
function statusOf(sandboxId: string | null) {
  const reads: Array<{ userId: string; instanceId: string | undefined }> = [];
  const status: KiloClawStatusReader = {
    async getStatus(userId, instanceId) {
      reads.push({ userId, instanceId });
      return { sandboxId };
    },
  };
  return { status, reads };
}

const keyedInstance = { id: INSTANCE_ID, sandboxId: KI_SANDBOX };
const legacyInstance = { id: INSTANCE_ID, sandboxId: LEGACY_ROW_SANDBOX };

describe('KiloClaw secrets sealed with Cloud KMS', () => {
  it('seals provision channels and secrets under the stored ki_ sandbox with no status read', async () => {
    const { sealer, open } = kmsFixture();
    const { status, reads } = statusOf(null);
    const writer = kiloClawSecretSealer(
      { userId: USER_ID, instance: keyedInstance },
      status,
      sealer
    );

    const channels = await encryptProvisionChannelsForWorker(
      { telegramBotToken: 'tg-token', slackBotToken: undefined },
      writer
    );
    const secrets = await encryptProvisionSecretsForWorker(
      { telegramBotToken: 'tg-mirror', CUSTOM_SECRET: 'custom' },
      writer
    );

    expect(reads).toEqual([]);
    expect(Object.keys(channels ?? {})).toEqual(['telegramBotToken']);
    await expect(
      open(
        channels?.telegramBotToken,
        buildKiloClawChannelSecretAad(KI_SANDBOX, 'telegramBotToken')
      )
    ).resolves.toBe('tg-token');
    // A channel field sent as a secret keeps the channel AAD, as the worker's reader expects.
    await expect(
      open(secrets?.TELEGRAM_BOT_TOKEN, aadForEncryptedSecret(KI_SANDBOX, 'TELEGRAM_BOT_TOKEN'))
    ).resolves.toBe('tg-mirror');
    await expect(
      open(secrets?.CUSTOM_SECRET, aadForEncryptedSecret(KI_SANDBOX, 'CUSTOM_SECRET'))
    ).resolves.toBe('custom');
  });

  it.each([
    ['an un-drifted', LEGACY_ROW_SANDBOX],
    ['a drifted', DRIFTED_DO_SANDBOX],
  ])(
    'seals a legacy instance provision under %s DO sandbox read once from the worker',
    async (_label, liveSandbox) => {
      const { sealer, open } = kmsFixture();
      const { status, reads } = statusOf(liveSandbox);
      const writer = kiloClawSecretSealer(
        { userId: USER_ID, instance: legacyInstance },
        status,
        sealer
      );

      const secrets = await encryptProvisionSecretsForWorker(
        { CUSTOM_SECRET: 'custom', OTHER_SECRET: 'other' },
        writer
      );
      const channels = await encryptProvisionChannelsForWorker(
        { discordBotToken: 'discord' },
        writer
      );

      expect(reads).toEqual([{ userId: USER_ID, instanceId: INSTANCE_ID }]);
      await expect(
        open(secrets?.CUSTOM_SECRET, aadForEncryptedSecret(liveSandbox, 'CUSTOM_SECRET'))
      ).resolves.toBe('custom');
      await expect(
        open(
          channels?.discordBotToken,
          buildKiloClawChannelSecretAad(liveSandbox, 'discordBotToken')
        )
      ).resolves.toBe('discord');
      if (liveSandbox !== LEGACY_ROW_SANDBOX) {
        // The row's own sandbox no longer opens what the drifted DO reads.
        await expect(
          open(secrets?.CUSTOM_SECRET, aadForEncryptedSecret(LEGACY_ROW_SANDBOX, 'CUSTOM_SECRET'))
        ).rejects.toThrow(GcpKmsError);
      }
    }
  );

  it('seals legacy instance patches under the live DO sandbox', async () => {
    const { sealer, open } = kmsFixture();
    const { status, reads } = statusOf(DRIFTED_DO_SANDBOX);
    const writer = kiloClawSecretSealer(
      { userId: USER_ID, instance: legacyInstance },
      status,
      sealer
    );

    const channels = await encryptChannelsPatchForWorker(
      { telegramBotToken: 'tg-token', slackAppToken: null },
      writer
    );
    const secrets = await encryptSecretsPatchForWorker(
      { slackBotToken: 'slack-bot', REMOVED: null },
      writer
    );

    expect(reads).toHaveLength(1);
    expect(channels.slackAppToken).toBeNull();
    expect(secrets.REMOVED).toBeNull();
    await expect(
      open(
        channels.telegramBotToken,
        buildKiloClawChannelSecretAad(DRIFTED_DO_SANDBOX, 'telegramBotToken')
      )
    ).resolves.toBe('tg-token');
    await expect(
      open(
        secrets.slackBotToken,
        buildKiloClawChannelSecretAad(DRIFTED_DO_SANDBOX, 'slackBotToken')
      )
    ).resolves.toBe('slack-bot');
  });

  it('reads no status for a legacy instance write that seals nothing', async () => {
    const { sealer } = kmsFixture();
    const { status, reads } = statusOf(LEGACY_ROW_SANDBOX);
    const writer = kiloClawSecretSealer(
      { userId: USER_ID, instance: legacyInstance },
      status,
      sealer
    );

    await expect(encryptChannelsPatchForWorker({ slackAppToken: null }, writer)).resolves.toEqual({
      slackAppToken: null,
    });
    expect(reads).toEqual([]);
  });

  it('refuses a legacy instance whose DO reports no sandbox, before any Cloud KMS call', async () => {
    const { kms, sealer } = kmsFixture();
    const { status } = statusOf(null);
    const writer = kiloClawSecretSealer(
      { userId: USER_ID, instance: legacyInstance },
      status,
      sealer
    );

    await expect(
      encryptSecretsPatchForWorker({ CUSTOM_SECRET: 'custom' }, writer)
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(kms.calls).toEqual([]);
  });

  it('refuses secrets on a fresh provision, whose sandbox the worker has not named yet', async () => {
    const { kms, sealer } = kmsFixture();
    const { status, reads } = statusOf(KI_SANDBOX);
    const writer = kiloClawSecretSealer({ userId: USER_ID, instance: null }, status, sealer);

    await expect(
      encryptProvisionChannelsForWorker({ telegramBotToken: 'tg-token' }, writer)
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    await expect(encryptProvisionSecretsForWorker(undefined, writer)).resolves.toBeUndefined();
    expect(kms.calls).toEqual([]);
    expect(reads).toEqual([]);
  });

  it('rejects an over-cap secrets record before any status read or Cloud KMS call', async () => {
    const { kms, sealer } = kmsFixture();
    const { status, reads } = statusOf(LEGACY_ROW_SANDBOX);
    const writer = kiloClawSecretSealer(
      { userId: USER_ID, instance: legacyInstance },
      status,
      sealer
    );
    const overCap = Object.fromEntries(
      Array.from({ length: MAX_SECRETS_PER_WRITE + 1 }, (_, index) => [`SECRET_${index}`, 'v'])
    );

    await expect(encryptSecretsPatchForWorker(overCap, writer)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    await expect(encryptProvisionSecretsForWorker(overCap, writer)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(reads).toEqual([]);
    expect(kms.calls).toEqual([]);
  });

  it('fails closed when Cloud KMS fails and never writes an RSA envelope', async () => {
    const { kms, sealer } = kmsFixture();
    const { status } = statusOf(null);
    kms.failWith(503);

    await expect(
      encryptSecretsPatchForWorker(
        { CUSTOM_SECRET: 'custom' },
        kiloClawSecretSealer({ userId: USER_ID, instance: keyedInstance }, status, sealer)
      )
    ).rejects.toThrow(GcpKmsError);
  });
});

describe('KiloClaw secrets outside production', () => {
  it('keeps the legacy RSA writer and reads no status', async () => {
    expect(createWebKmsEnvelopeSealer('kiloclaw-env')).toBeUndefined();
    const { status, reads } = statusOf(LEGACY_ROW_SANDBOX);

    const secrets = await encryptSecretsPatchForWorker(
      { CUSTOM_SECRET: 'custom' },
      kiloClawSecretSealer({ userId: USER_ID, instance: legacyInstance }, status)
    );

    expect(classifyEnvelope(secrets.CUSTOM_SECRET)).toBe('legacy-rsa');
    expect(reads).toEqual([]);
  });
});
