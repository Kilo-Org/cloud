import { describe, expect, it, vi } from 'vitest';
import { SecretUnavailableError, type BundleBinding } from '@kilocode/secrets-client';
import { verifyBrokerCallerProof } from '@kilocode/sts-contracts';
import {
  readCloudAgentNextAttachmentsR2Credentials,
  readCloudAgentNextSecret,
  readCloudAgentNextStoreSecret,
  readOptionalCloudAgentNextSecret,
  readCloudAgentStreamTicketSecret,
  secretReadFailure,
  secretsSource,
  type CloudAgentNextSecretName,
  type CloudAgentNextSecretsEnv,
} from './secrets';

const NAMES: CloudAgentNextSecretName[] = [
  'INTERNAL_API_SECRET',
  'NEXTAUTH_SECRET',
  'CLOUD_AGENT_STREAM_TICKET_SECRET',
  'CLOUD_AGENT_PREVIEW_SESSION_SECRET',
  'R2_ATTACHMENTS_READONLY_ACCESS_KEY_ID',
  'R2_ATTACHMENTS_READONLY_SECRET_ACCESS_KEY',
];
const ETAG = '"0123456789abcdef"';

type LegacyValue = string | { get(): Promise<string> };

function okBundle(secrets: Record<string, string>, missing: string[] = []) {
  return {
    status: 'ok' as const,
    workload: 'cloud-agent-next',
    environment: 'production' as const,
    etag: ETAG,
    stale: false,
    fetchedAt: '2026-11-27T00:00:00.000Z',
    secrets: Object.fromEntries(
      Object.entries(secrets).map(([name, value]) => [name, { value, version: 1 }])
    ),
    missing,
  };
}

/** A fresh binding per call: the client keeps one bundle per binding for the isolate. */
function stsBinding(bundle = okBundle({ INTERNAL_API_SECRET: 'bundle-internal' })) {
  const getBundle = vi.fn<BundleBinding['getBundle']>(async () => bundle);
  return { binding: { getBundle } satisfies BundleBinding, getBundle };
}

function storeSecret(value: string) {
  const get = vi.fn(async () => value);
  return { secret: { get }, get };
}

/** One canonical name bound to a legacy value, plus the source and STS the reader consults. */
function legacyEnv(
  name: CloudAgentNextSecretName,
  value: LegacyValue,
  extra: { STS?: BundleBinding; ENVIRONMENT?: string; SECRETS_SOURCE?: string } = {}
): CloudAgentNextSecretsEnv {
  const bindings: Partial<Record<CloudAgentNextSecretName, LegacyValue>> = {};
  bindings[name] = value;
  return {
    ...bindings,
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
    ...extra,
  };
}

describe('secretsSource', () => {
  it('defaults to the legacy binding source', () => {
    expect(secretsSource({})).toBe('secrets-store');
  });

  it.each(['secrets-store', 'sts'] as const)('accepts %s outside production', source => {
    expect(secretsSource({ ENVIRONMENT: 'development', SECRETS_SOURCE: source })).toBe(source);
  });

  it('pins production to the bundle whatever the selector says', () => {
    expect(secretsSource({ ENVIRONMENT: 'production' })).toBe('sts');
    expect(secretsSource({ ENVIRONMENT: 'production', SECRETS_SOURCE: 'secrets-store' })).toBe(
      'sts'
    );
    expect(secretsSource({ ENVIRONMENT: 'production', SECRETS_SOURCE: 'infisical' })).toBe('sts');
  });

  it('fails closed on an unknown source outside production', () => {
    expect(() =>
      secretsSource({ ENVIRONMENT: 'development', SECRETS_SOURCE: 'infisical' })
    ).toThrow(/SECRETS_SOURCE/);
  });
});

describe('readCloudAgentNextSecret', () => {
  it.each(NAMES)(
    'reads %s from its binding by default and from the bundle under sts',
    async name => {
      const store = storeSecret('legacy-value');
      const sts = stsBinding(okBundle({ [name]: 'bundle-value' }));
      const env = legacyEnv(name, store.secret, { STS: sts.binding });

      expect(await readCloudAgentNextSecret(env, name)).toBe('legacy-value');
      expect(sts.getBundle).not.toHaveBeenCalled();

      expect(await readCloudAgentNextSecret({ ...env, SECRETS_SOURCE: 'sts' }, name)).toBe(
        'bundle-value'
      );
      expect(store.get).toHaveBeenCalledOnce();
      expect(sts.getBundle).toHaveBeenCalledOnce();

      // Flipping the variable back reads the legacy binding again.
      expect(
        await readCloudAgentNextSecret({ ...env, SECRETS_SOURCE: 'secrets-store' }, name)
      ).toBe('legacy-value');
      expect(store.get).toHaveBeenCalledTimes(2);
      expect(sts.getBundle).toHaveBeenCalledOnce();
    }
  );

  it('reads production from the bundle without a selector', async () => {
    const store = storeSecret('legacy-value');
    const sts = stsBinding(okBundle({ NEXTAUTH_SECRET: 'bundle-value' }));
    const env = legacyEnv('NEXTAUTH_SECRET', store.secret, {
      ENVIRONMENT: 'production',
      SECRETS_SOURCE: 'secrets-store',
      STS: sts.binding,
    });

    expect(await readCloudAgentNextSecret(env, 'NEXTAUTH_SECRET')).toBe('bundle-value');
    expect(store.get).not.toHaveBeenCalled();
  });

  it.each(['production', 'development'] as const)(
    'reads the %s broker bundle with a Cloud Agent proof',
    async environment => {
      const key = 'cloud-agent-next-test-broker-key-0123456789-abcdefghij';
      const getBundle: BundleBinding['getBundle'] = async (_request, proof) => {
        const valid = await verifyBrokerCallerProof(
          key,
          'getBundle',
          environment,
          'cloud-agent-next',
          proof
        );
        return valid
          ? { ...okBundle({ NEXTAUTH_SECRET: 'bundle-value' }), environment }
          : { status: 'denied', reason: 'identity_rejected' };
      };

      await expect(
        readCloudAgentNextSecret(
          {
            ENVIRONMENT: environment,
            STS_ENVIRONMENT: environment,
            SECRETS_SOURCE: 'sts',
            STS_BROKER_CALLER_HMAC_KEY: key,
            STS: { getBundle },
          },
          'NEXTAUTH_SECRET'
        )
      ).resolves.toBe('bundle-value');
    }
  );

  it('reads a plain Worker secret, which arrives as a string', async () => {
    expect(
      await readCloudAgentNextSecret({ INTERNAL_API_SECRET: 'plain-value' }, 'INTERNAL_API_SECRET')
    ).toBe('plain-value');
  });

  it('refuses a name the bundle does not serve without reading the legacy binding', async () => {
    const store = storeSecret('legacy-value');
    const sts = stsBinding(okBundle({}, ['INTERNAL_API_SECRET']));
    const env = legacyEnv('INTERNAL_API_SECRET', store.secret, {
      STS: sts.binding,
      SECRETS_SOURCE: 'sts',
    });

    await expect(readCloudAgentNextSecret(env, 'INTERNAL_API_SECRET')).rejects.toBeInstanceOf(
      SecretUnavailableError
    );
    expect(store.get).not.toHaveBeenCalled();
  });

  it('refuses every read without the STS binding or on an unknown source', async () => {
    const store = storeSecret('legacy-value');
    const env = legacyEnv('INTERNAL_API_SECRET', store.secret, { SECRETS_SOURCE: 'sts' });

    await expect(readCloudAgentNextSecret(env, 'INTERNAL_API_SECRET')).rejects.toThrow(
      /STS service binding is missing/
    );
    await expect(
      readCloudAgentNextSecret({ ...env, SECRETS_SOURCE: 'infisical' }, 'INTERNAL_API_SECRET')
    ).rejects.toThrow(/SECRETS_SOURCE/);
    expect(store.get).not.toHaveBeenCalled();
  });

  it('fails closed when the legacy binding is absent', async () => {
    await expect(readCloudAgentNextSecret({}, 'INTERNAL_API_SECRET')).rejects.toThrow(
      /INTERNAL_API_SECRET is not configured/
    );
  });

  it('serves every read in an isolate from one bundle call', async () => {
    const sts = stsBinding(okBundle({ INTERNAL_API_SECRET: 'bundle-internal' }));
    const env = legacyEnv('INTERNAL_API_SECRET', 'legacy-value', {
      STS: sts.binding,
      SECRETS_SOURCE: 'sts',
    });

    expect(await readCloudAgentNextSecret(env, 'INTERNAL_API_SECRET')).toBe('bundle-internal');
    expect(await readCloudAgentNextSecret(env, 'INTERNAL_API_SECRET')).toBe('bundle-internal');
    expect(sts.getBundle).toHaveBeenCalledOnce();
  });
});

describe('readCloudAgentNextAttachmentsR2Credentials', () => {
  const ID = 'R2_ATTACHMENTS_READONLY_ACCESS_KEY_ID';
  const SECRET = 'R2_ATTACHMENTS_READONLY_SECRET_ACCESS_KEY';

  it('reads both halves from one bundle snapshot', async () => {
    const sts = stsBinding(okBundle({ [ID]: 'bundle-access-key-id', [SECRET]: 'bundle-secret' }));
    const env = legacyEnv(ID, 'legacy-value', { STS: sts.binding, SECRETS_SOURCE: 'sts' });

    expect(await readCloudAgentNextAttachmentsR2Credentials(env)).toEqual({
      accessKeyId: 'bundle-access-key-id',
      secretAccessKey: 'bundle-secret',
    });
    expect(sts.getBundle).toHaveBeenCalledTimes(1);
  });

  it('serves the phase-one key id only when the snapshot marks the grant missing', async () => {
    const sts = stsBinding(okBundle({ [SECRET]: 'bundle-secret' }, [ID]));
    const env = legacyEnv(ID, 'legacy-value', { STS: sts.binding, SECRETS_SOURCE: 'sts' });

    expect(await readCloudAgentNextAttachmentsR2Credentials(env)).toEqual({
      accessKeyId: '0ebd35a0ab4771f6d230dd09364e0cc0',
      secretAccessKey: 'bundle-secret',
    });
  });

  it('fails closed when the snapshot does not grant the key id', async () => {
    const sts = stsBinding(okBundle({ [SECRET]: 'bundle-secret' }));
    const env = legacyEnv(ID, 'legacy-value', { STS: sts.binding, SECRETS_SOURCE: 'sts' });

    // Only `missing` may serve the phase-one id; an ungranted name uses no fallback.
    expect(await readCloudAgentNextAttachmentsR2Credentials(env)).toBeUndefined();
  });

  it('fails closed when the snapshot holds no secret', async () => {
    const sts = stsBinding(okBundle({ [ID]: 'bundle-access-key-id' }, [SECRET]));
    const env = legacyEnv(ID, 'legacy-value', { STS: sts.binding, SECRETS_SOURCE: 'sts' });

    expect(await readCloudAgentNextAttachmentsR2Credentials(env)).toBeUndefined();
  });

  it('reads the legacy pair outside the STS source', async () => {
    expect(
      await readCloudAgentNextAttachmentsR2Credentials({
        [ID]: 'plain-access-key-id',
        [SECRET]: 'plain-secret',
      })
    ).toEqual({ accessKeyId: 'plain-access-key-id', secretAccessKey: 'plain-secret' });
  });

  it('keeps an absent legacy binding failing closed', async () => {
    expect(await readCloudAgentNextAttachmentsR2Credentials({})).toBeUndefined();
  });
});

describe('readCloudAgentNextStoreSecret', () => {
  it('reads the Secrets Store copy, never the plain inbound Worker secret', async () => {
    const inbound = storeSecret('inbound-value');
    const store = storeSecret('outbound-value');
    const env: CloudAgentNextSecretsEnv = {
      INTERNAL_API_SECRET: inbound.secret,
      INTERNAL_API_SECRET_PROD: store.secret,
    };

    expect(await readCloudAgentNextSecret(env, 'INTERNAL_API_SECRET')).toBe('inbound-value');
    expect(await readCloudAgentNextStoreSecret(env, 'INTERNAL_API_SECRET')).toBe('outbound-value');
    expect(inbound.get).toHaveBeenCalledOnce();
    expect(store.get).toHaveBeenCalledOnce();
  });

  it('reads a plain Worker secret, which arrives as a string', async () => {
    expect(
      await readCloudAgentNextStoreSecret(
        { INTERNAL_API_SECRET_PROD: 'plain-store-value' },
        'INTERNAL_API_SECRET'
      )
    ).toBe('plain-store-value');
  });

  it('reads the same bundle key as the plain family under sts', async () => {
    const sts = stsBinding(okBundle({ INTERNAL_API_SECRET: 'bundle-internal' }));
    const inbound = storeSecret('inbound-value');
    const store = storeSecret('outbound-value');
    const env: CloudAgentNextSecretsEnv = {
      INTERNAL_API_SECRET: inbound.secret,
      INTERNAL_API_SECRET_PROD: store.secret,
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
      STS: sts.binding,
      SECRETS_SOURCE: 'sts',
    };

    expect(await readCloudAgentNextSecret(env, 'INTERNAL_API_SECRET')).toBe('bundle-internal');
    expect(await readCloudAgentNextStoreSecret(env, 'INTERNAL_API_SECRET')).toBe('bundle-internal');
    expect(inbound.get).not.toHaveBeenCalled();
    expect(store.get).not.toHaveBeenCalled();
    expect(sts.getBundle).toHaveBeenCalledOnce();
  });

  it('fails closed when the store binding or the STS binding is absent', async () => {
    await expect(
      readCloudAgentNextStoreSecret({ INTERNAL_API_SECRET: 'inbound-value' }, 'INTERNAL_API_SECRET')
    ).rejects.toThrow(/INTERNAL_API_SECRET_PROD is not configured/);

    const store = storeSecret('outbound-value');
    const stsless: CloudAgentNextSecretsEnv = {
      INTERNAL_API_SECRET_PROD: store.secret,
      SECRETS_SOURCE: 'sts',
    };
    await expect(readCloudAgentNextStoreSecret(stsless, 'INTERNAL_API_SECRET')).rejects.toThrow(
      /STS service binding is missing/
    );
    expect(store.get).not.toHaveBeenCalled();
  });
});

describe('secretReadFailure', () => {
  it.each([
    ['unavailable', true],
    ['denied', false],
    ['not_granted', false],
    ['missing', false],
  ] as const)('keeps the %s reason and its retryability', (reason, retryable) => {
    expect(secretReadFailure(new SecretUnavailableError(reason))).toEqual({ reason, retryable });
  });

  it('returns no classification for an error without a secret reason', () => {
    expect(secretReadFailure(new Error('NEXTAUTH_SECRET is not configured'))).toBeUndefined();
    expect(secretReadFailure(undefined)).toBeUndefined();
  });
});

describe('readOptionalCloudAgentNextSecret', () => {
  const NAME = 'CLOUD_AGENT_PREVIEW_SESSION_SECRET' as const;

  it('returns undefined when the secrets-store binding is unconfigured or blank', async () => {
    await expect(readOptionalCloudAgentNextSecret({}, NAME)).resolves.toBeUndefined();
    await expect(readOptionalCloudAgentNextSecret({ [NAME]: '' }, NAME)).resolves.toBeUndefined();
    await expect(
      readOptionalCloudAgentNextSecret({ [NAME]: '   ' }, NAME)
    ).resolves.toBeUndefined();
  });

  it('returns the stored value when the secrets-store binding is configured', async () => {
    await expect(
      readOptionalCloudAgentNextSecret({ [NAME]: 'preview-secret' }, NAME)
    ).resolves.toBe('preview-secret');
  });

  it('returns undefined under sts when the bundle marks the secret missing or blank', async () => {
    const missing = stsBinding(okBundle({}, [NAME]));
    const missingEnv: CloudAgentNextSecretsEnv = {
      SECRETS_SOURCE: 'sts',
      STS: missing.binding,
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
    };
    await expect(readOptionalCloudAgentNextSecret(missingEnv, NAME)).resolves.toBeUndefined();

    const blank = stsBinding(okBundle({ [NAME]: '   ' }));
    const blankEnv: CloudAgentNextSecretsEnv = {
      SECRETS_SOURCE: 'sts',
      STS: blank.binding,
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
    };
    await expect(readOptionalCloudAgentNextSecret(blankEnv, NAME)).resolves.toBeUndefined();
  });

  it('returns the stored value under sts when the bundle holds it', async () => {
    const sts = stsBinding(okBundle({ [NAME]: 'bundle-preview' }));
    const env: CloudAgentNextSecretsEnv = {
      SECRETS_SOURCE: 'sts',
      STS: sts.binding,
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
    };

    await expect(readOptionalCloudAgentNextSecret(env, NAME)).resolves.toBe('bundle-preview');
  });

  it('rejects when the secrets-store binding throws', async () => {
    const env: CloudAgentNextSecretsEnv = {
      [NAME]: {
        get: vi.fn(async () => {
          throw new Error('secrets-store unavailable');
        }),
      },
    };

    await expect(readOptionalCloudAgentNextSecret(env, NAME)).rejects.toThrow(
      /secrets-store unavailable/
    );
  });

  it('rejects an unrecognized SECRETS_SOURCE and a missing STS binding', async () => {
    await expect(
      readOptionalCloudAgentNextSecret(
        { ENVIRONMENT: 'development', SECRETS_SOURCE: 'infisical' },
        NAME
      )
    ).rejects.toThrow(/SECRETS_SOURCE/);
    await expect(readOptionalCloudAgentNextSecret({ SECRETS_SOURCE: 'sts' }, NAME)).rejects.toThrow(
      /STS service binding is missing/
    );
  });

  it('rejects not_granted when the STS bundle neither holds nor marks the secret missing', async () => {
    const sts = stsBinding(okBundle({ NEXTAUTH_SECRET: 'bundle-nextauth' }));
    const env: CloudAgentNextSecretsEnv = {
      SECRETS_SOURCE: 'sts',
      STS: sts.binding,
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
    };

    await expect(readOptionalCloudAgentNextSecret(env, NAME)).rejects.toMatchObject({
      reason: 'not_granted',
    });
  });

  it('rejects denied when STS refuses the bundle', async () => {
    const getBundle = vi.fn<BundleBinding['getBundle']>(async () => ({
      status: 'denied' as const,
      reason: 'unknown_workload' as const,
    }));
    const env: CloudAgentNextSecretsEnv = {
      SECRETS_SOURCE: 'sts',
      STS: { getBundle },
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
    };

    await expect(readOptionalCloudAgentNextSecret(env, NAME)).rejects.toMatchObject({
      reason: 'denied',
    });
  });

  it('rejects unavailable when STS cannot serve the bundle', async () => {
    const getBundle = vi.fn<BundleBinding['getBundle']>(async () => ({
      status: 'unavailable' as const,
      reason: 'internal' as const,
      retryAfterSeconds: 30,
    }));
    const env: CloudAgentNextSecretsEnv = {
      SECRETS_SOURCE: 'sts',
      STS: { getBundle },
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
    };

    await expect(readOptionalCloudAgentNextSecret(env, NAME)).rejects.toMatchObject({
      reason: 'unavailable',
    });
  });
});

describe('readCloudAgentStreamTicketSecret', () => {
  it('fails closed in production when STS omits CLOUD_AGENT_STREAM_TICKET_SECRET even if NEXTAUTH_SECRET is in the bundle', async () => {
    const { binding, getBundle } = stsBinding(
      okBundle({ NEXTAUTH_SECRET: 'bundle-nextauth' }, ['CLOUD_AGENT_STREAM_TICKET_SECRET'])
    );
    const env: CloudAgentNextSecretsEnv = {
      ENVIRONMENT: 'production',
      STS: binding,
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
    };

    await expect(readCloudAgentStreamTicketSecret(env)).resolves.toBeNull();
    expect(getBundle).toHaveBeenCalledTimes(1);
  });

  it('returns CLOUD_AGENT_STREAM_TICKET_SECRET in production when present alongside NEXTAUTH_SECRET', async () => {
    const { binding } = stsBinding(
      okBundle({
        CLOUD_AGENT_STREAM_TICKET_SECRET: 'bundle-stream',
        NEXTAUTH_SECRET: 'bundle-nextauth',
      })
    );
    const env: CloudAgentNextSecretsEnv = {
      ENVIRONMENT: 'production',
      STS: binding,
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
    };

    await expect(readCloudAgentStreamTicketSecret(env)).resolves.toBe('bundle-stream');
  });

  it('returns CLOUD_AGENT_STREAM_TICKET_SECRET outside production when present alongside NEXTAUTH_SECRET', async () => {
    const { binding, getBundle } = stsBinding(
      okBundle({
        CLOUD_AGENT_STREAM_TICKET_SECRET: 'bundle-stream',
        NEXTAUTH_SECRET: 'bundle-nextauth',
      })
    );
    const env: CloudAgentNextSecretsEnv = {
      ENVIRONMENT: 'development',
      SECRETS_SOURCE: 'sts',
      STS: binding,
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
    };

    await expect(readCloudAgentStreamTicketSecret(env)).resolves.toBe('bundle-stream');
    expect(getBundle).toHaveBeenCalledTimes(1);
  });

  it('falls back to NEXTAUTH_SECRET outside production only when STS marks CLOUD_AGENT_STREAM_TICKET_SECRET missing', async () => {
    const { binding } = stsBinding(
      okBundle({ NEXTAUTH_SECRET: 'bundle-nextauth' }, ['CLOUD_AGENT_STREAM_TICKET_SECRET'])
    );
    const env: CloudAgentNextSecretsEnv = {
      ENVIRONMENT: 'development',
      SECRETS_SOURCE: 'sts',
      STS: binding,
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
    };

    await expect(readCloudAgentStreamTicketSecret(env)).resolves.toBe('bundle-nextauth');
  });

  it.each(['', '   ', '\t\n'])(
    'falls back to NEXTAUTH_SECRET outside production when STS has a blank CLOUD_AGENT_STREAM_TICKET_SECRET (%j)',
    async blank => {
      const { binding } = stsBinding(
        okBundle({
          CLOUD_AGENT_STREAM_TICKET_SECRET: blank,
          NEXTAUTH_SECRET: 'bundle-nextauth',
        })
      );
      const env: CloudAgentNextSecretsEnv = {
        ENVIRONMENT: 'development',
        SECRETS_SOURCE: 'sts',
        STS: binding,
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
      };

      await expect(readCloudAgentStreamTicketSecret(env)).resolves.toBe('bundle-nextauth');
    }
  );

  it.each(['', '   ', '\t\n'])(
    'filters out a blank NEXTAUTH_SECRET fallback when CLOUD_AGENT_STREAM_TICKET_SECRET is marked missing (%j)',
    async blank => {
      const { binding } = stsBinding(
        okBundle({ NEXTAUTH_SECRET: blank }, ['CLOUD_AGENT_STREAM_TICKET_SECRET'])
      );
      const env: CloudAgentNextSecretsEnv = {
        ENVIRONMENT: 'development',
        SECRETS_SOURCE: 'sts',
        STS: binding,
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
      };

      await expect(readCloudAgentStreamTicketSecret(env)).resolves.toBeNull();
    }
  );

  it('filters out an absent NEXTAUTH_SECRET fallback when CLOUD_AGENT_STREAM_TICKET_SECRET is marked missing', async () => {
    const { binding } = stsBinding(okBundle({}, ['CLOUD_AGENT_STREAM_TICKET_SECRET']));
    const env: CloudAgentNextSecretsEnv = {
      ENVIRONMENT: 'development',
      SECRETS_SOURCE: 'sts',
      STS: binding,
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
    };

    await expect(readCloudAgentStreamTicketSecret(env)).resolves.toBeNull();
  });

  it.each(['', '   ', '\t\n'])(
    'filters out a blank NEXTAUTH_SECRET fallback when CLOUD_AGENT_STREAM_TICKET_SECRET is blank (%j)',
    async blank => {
      const { binding } = stsBinding(
        okBundle({
          CLOUD_AGENT_STREAM_TICKET_SECRET: '  ',
          NEXTAUTH_SECRET: blank,
        })
      );
      const env: CloudAgentNextSecretsEnv = {
        ENVIRONMENT: 'development',
        SECRETS_SOURCE: 'sts',
        STS: binding,
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
      };

      await expect(readCloudAgentStreamTicketSecret(env)).resolves.toBeNull();
    }
  );

  it('filters out an absent NEXTAUTH_SECRET fallback when CLOUD_AGENT_STREAM_TICKET_SECRET is blank', async () => {
    const { binding } = stsBinding(okBundle({ CLOUD_AGENT_STREAM_TICKET_SECRET: '  ' }));
    const env: CloudAgentNextSecretsEnv = {
      ENVIRONMENT: 'development',
      SECRETS_SOURCE: 'sts',
      STS: binding,
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
    };

    await expect(readCloudAgentStreamTicketSecret(env)).resolves.toBeNull();
  });

  it.each(['', '   ', '\t\n'])(
    'fails closed in production when STS has a blank CLOUD_AGENT_STREAM_TICKET_SECRET (%j) even if NEXTAUTH_SECRET is present',
    async blank => {
      const { binding } = stsBinding(
        okBundle({
          CLOUD_AGENT_STREAM_TICKET_SECRET: blank,
          NEXTAUTH_SECRET: 'bundle-nextauth',
        })
      );
      const env: CloudAgentNextSecretsEnv = {
        ENVIRONMENT: 'production',
        STS: binding,
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
      };

      await expect(readCloudAgentStreamTicketSecret(env)).resolves.toBeNull();
    }
  );

  it('fails closed outside production when STS denies the bundle instead of falling back', async () => {
    const getBundle = vi.fn<BundleBinding['getBundle']>(async () => ({
      status: 'denied' as const,
      reason: 'unknown_workload' as const,
    }));
    const env: CloudAgentNextSecretsEnv = {
      ENVIRONMENT: 'development',
      SECRETS_SOURCE: 'sts',
      STS: { getBundle },
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
    };

    await expect(readCloudAgentStreamTicketSecret(env)).resolves.toBeNull();
    expect(getBundle).toHaveBeenCalledTimes(1);
  });

  it('fails closed outside production when STS omits CLOUD_AGENT_STREAM_TICKET_SECRET from both secrets and missing (not_granted)', async () => {
    const { binding, getBundle } = stsBinding(okBundle({ NEXTAUTH_SECRET: 'bundle-nextauth' }, []));
    const env: CloudAgentNextSecretsEnv = {
      ENVIRONMENT: 'development',
      SECRETS_SOURCE: 'sts',
      STS: binding,
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
    };

    await expect(readCloudAgentStreamTicketSecret(env)).resolves.toBeNull();
    expect(getBundle).toHaveBeenCalledTimes(1);
  });

  it('fails closed outside production when a configured secrets-store CLOUD_AGENT_STREAM_TICKET_SECRET binding rejects', async () => {
    const env: CloudAgentNextSecretsEnv = {
      ENVIRONMENT: 'development',
      CLOUD_AGENT_STREAM_TICKET_SECRET: {
        get: vi.fn(async () => {
          throw new Error('secrets-store unavailable');
        }),
      },
      NEXTAUTH_SECRET: 'legacy-nextauth',
    };

    await expect(readCloudAgentStreamTicketSecret(env)).resolves.toBeNull();
  });

  it('fails closed outside production when the secrets-store NEXTAUTH_SECRET fallback binding rejects', async () => {
    const env: CloudAgentNextSecretsEnv = {
      ENVIRONMENT: 'development',
      NEXTAUTH_SECRET: {
        get: vi.fn(async () => {
          throw new Error('secrets-store unavailable');
        }),
      },
    };

    await expect(readCloudAgentStreamTicketSecret(env)).resolves.toBeNull();
  });

  it.each(['development', undefined] as const)(
    'fails closed to null when SECRETS_SOURCE is unrecognized outside production (ENVIRONMENT %j) without reading legacy bindings or STS',
    async environment => {
      const streamGet = vi.fn(async () => 'legacy-stream');
      const nextauthGet = vi.fn(async () => 'legacy-nextauth');
      const { binding, getBundle } = stsBinding(
        okBundle({
          CLOUD_AGENT_STREAM_TICKET_SECRET: 'bundle-stream',
          NEXTAUTH_SECRET: 'bundle-nextauth',
        })
      );
      const env: CloudAgentNextSecretsEnv = {
        ...(environment === undefined ? {} : { ENVIRONMENT: environment }),
        SECRETS_SOURCE: 'infisical',
        CLOUD_AGENT_STREAM_TICKET_SECRET: { get: streamGet },
        NEXTAUTH_SECRET: { get: nextauthGet },
        STS: binding,
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
      };

      await expect(readCloudAgentStreamTicketSecret(env)).resolves.toBeNull();
      expect(streamGet).not.toHaveBeenCalled();
      expect(nextauthGet).not.toHaveBeenCalled();
      expect(getBundle).not.toHaveBeenCalled();
    }
  );

  it.each(['PRODUCTION', 'Production', ' production '])(
    'fails closed on the secrets-store path for non-canonical production ENVIRONMENT %j when CLOUD_AGENT_STREAM_TICKET_SECRET is absent',
    async environment => {
      for (const source of [undefined, 'secrets-store'] as const) {
        const nextauthGet = vi.fn(async () => 'legacy-nextauth');
        const env: CloudAgentNextSecretsEnv = {
          ENVIRONMENT: environment,
          ...(source === undefined ? {} : { SECRETS_SOURCE: source }),
          NEXTAUTH_SECRET: { get: nextauthGet },
        };

        await expect(readCloudAgentStreamTicketSecret(env)).resolves.toBeNull();
        expect(nextauthGet).not.toHaveBeenCalled();
      }
    }
  );

  it.each(['PRODUCTION', 'Production', ' production '])(
    'fails closed on the secrets-store path for non-canonical production ENVIRONMENT %j when CLOUD_AGENT_STREAM_TICKET_SECRET is blank',
    async environment => {
      for (const source of [undefined, 'secrets-store'] as const) {
        const streamGet = vi.fn(async () => '  ');
        const nextauthGet = vi.fn(async () => 'legacy-nextauth');
        const env: CloudAgentNextSecretsEnv = {
          ENVIRONMENT: environment,
          ...(source === undefined ? {} : { SECRETS_SOURCE: source }),
          CLOUD_AGENT_STREAM_TICKET_SECRET: { get: streamGet },
          NEXTAUTH_SECRET: { get: nextauthGet },
        };

        await expect(readCloudAgentStreamTicketSecret(env)).resolves.toBeNull();
        expect(nextauthGet).not.toHaveBeenCalled();
      }
    }
  );

  it.each(['PRODUCTION', 'Production', ' production '])(
    'returns a configured CLOUD_AGENT_STREAM_TICKET_SECRET on the secrets-store path for non-canonical production ENVIRONMENT %j without reading NEXTAUTH_SECRET',
    async environment => {
      for (const source of [undefined, 'secrets-store'] as const) {
        const streamGet = vi.fn(async () => 'legacy-stream');
        const nextauthGet = vi.fn(async () => 'legacy-nextauth');
        const env: CloudAgentNextSecretsEnv = {
          ENVIRONMENT: environment,
          ...(source === undefined ? {} : { SECRETS_SOURCE: source }),
          CLOUD_AGENT_STREAM_TICKET_SECRET: { get: streamGet },
          NEXTAUTH_SECRET: { get: nextauthGet },
        };

        await expect(readCloudAgentStreamTicketSecret(env)).resolves.toBe('legacy-stream');
        expect(streamGet).toHaveBeenCalledTimes(1);
        expect(nextauthGet).not.toHaveBeenCalled();
      }
    }
  );

  it.each(['PRODUCTION', 'Production', ' production '])(
    'fails closed on the sts path for non-canonical production ENVIRONMENT %j when CLOUD_AGENT_STREAM_TICKET_SECRET is marked missing',
    async environment => {
      const { binding } = stsBinding(
        okBundle({ NEXTAUTH_SECRET: 'bundle-nextauth' }, ['CLOUD_AGENT_STREAM_TICKET_SECRET'])
      );
      const env: CloudAgentNextSecretsEnv = {
        ENVIRONMENT: environment,
        SECRETS_SOURCE: 'sts',
        STS: binding,
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
      };

      await expect(readCloudAgentStreamTicketSecret(env)).resolves.toBeNull();
    }
  );

  it.each(['PRODUCTION', 'Production', ' production '])(
    'fails closed on the sts path for non-canonical production ENVIRONMENT %j when CLOUD_AGENT_STREAM_TICKET_SECRET is blank',
    async environment => {
      const { binding } = stsBinding(
        okBundle({
          CLOUD_AGENT_STREAM_TICKET_SECRET: '   ',
          NEXTAUTH_SECRET: 'bundle-nextauth',
        })
      );
      const env: CloudAgentNextSecretsEnv = {
        ENVIRONMENT: environment,
        SECRETS_SOURCE: 'sts',
        STS: binding,
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
      };

      await expect(readCloudAgentStreamTicketSecret(env)).resolves.toBeNull();
    }
  );
});
