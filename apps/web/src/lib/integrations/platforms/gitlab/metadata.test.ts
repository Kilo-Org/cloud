import { DEFAULT_GITLAB_INSTANCE_URL } from './instance-url';
import {
  GitLabInstanceUrlMetadataSchema,
  GitLabProjectWebhookMetadataSchema,
  parseConfiguredGitLabWebhooks,
  parseGitLabIntegrationMetadata,
  readConfiguredGitLabWebhooks,
  readGitLabInstanceUrl,
  readGitLabWebhookSecret,
} from './metadata';

describe('parseConfiguredGitLabWebhooks', () => {
  it('accepts valid configured webhook entries and optional fields', () => {
    const parsed = parseConfiguredGitLabWebhooks({
      '123': {
        hook_id: 42,
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-02T00:00:00.000Z',
        signing_key_version: 'abc123',
      },
    });

    expect(parsed).toEqual({
      '123': {
        hook_id: 42,
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-02T00:00:00.000Z',
        signing_key_version: 'abc123',
      },
    });
  });

  it('drops invalid project ID keys', () => {
    const entry = { hook_id: 42, created_at: '2026-01-01T00:00:00.000Z' };
    const parsed = parseConfiguredGitLabWebhooks({
      '1': entry,
      '0': entry,
      '01': entry,
      '-1': entry,
      abc: entry,
      '1.5': entry,
      '9007199254740992': entry,
    });

    expect(parsed).toEqual({ '1': entry });
  });

  it('drops malformed entries without discarding valid siblings', () => {
    const valid = { hook_id: 42, created_at: '2026-01-01T00:00:00.000Z' };
    const parsed = parseConfiguredGitLabWebhooks({
      '123': valid,
      '124': { hook_id: 0, created_at: '2026-01-01T00:00:00.000Z' },
      '125': { hook_id: -3, created_at: '2026-01-01T00:00:00.000Z' },
      '126': { hook_id: 1.5, created_at: '2026-01-01T00:00:00.000Z' },
      '127': { hook_id: '42', created_at: '2026-01-01T00:00:00.000Z' },
      '128': { created_at: '2026-01-01T00:00:00.000Z' },
      '129': { hook_id: 42, created_at: '' },
      '130': { hook_id: 42 },
      '131': null,
      '132': { hook_id: 42, created_at: '2026-01-01T00:00:00.000Z', updated_at: 5 },
      '133': {
        hook_id: 42,
        created_at: '2026-01-01T00:00:00.000Z',
        signing_key_version: 7,
      },
    });

    expect(parsed).toEqual({ '123': valid });
  });

  it.each([[undefined], [null], ['malformed'], [42], [['123']]])(
    'returns an empty map for non-object/array input %p',
    value => {
      expect(parseConfiguredGitLabWebhooks(value)).toEqual({});
    }
  );
});

describe('readConfiguredGitLabWebhooks', () => {
  it('reads a nested configured_webhooks map from object metadata', () => {
    expect(
      readConfiguredGitLabWebhooks({
        configured_webhooks: { '123': { hook_id: 42, created_at: '2026-01-01T00:00:00.000Z' } },
      })
    ).toEqual({ '123': { hook_id: 42, created_at: '2026-01-01T00:00:00.000Z' } });
  });

  it.each([[null], [undefined], ['metadata'], [42], [['configured_webhooks']]])(
    'returns an empty map for non-object/array metadata %p',
    metadata => {
      expect(readConfiguredGitLabWebhooks(metadata)).toEqual({});
    }
  );
});

describe('readGitLabInstanceUrl', () => {
  it('preserves a non-empty string URL for downstream normalization', () => {
    expect(readGitLabInstanceUrl({ gitlab_instance_url: 'https://gitlab.example.com/' })).toBe(
      'https://gitlab.example.com/'
    );
  });

  it.each([
    [undefined],
    [null],
    ['metadata'],
    [42],
    [[]],
    [{}],
    [{ gitlab_instance_url: '' }],
    [{ gitlab_instance_url: 42 }],
    [{ gitlab_instance_url: { href: 'https://gitlab.example.com' } }],
  ])('defaults to gitlab.com for unusable value %p', metadata => {
    expect(readGitLabInstanceUrl(metadata)).toBe(DEFAULT_GITLAB_INSTANCE_URL);
  });
});

describe('readGitLabWebhookSecret', () => {
  it('returns a non-empty string and treats everything else as absent', () => {
    expect(readGitLabWebhookSecret({ webhook_secret: 'secret' })).toBe('secret');
    expect(readGitLabWebhookSecret({ webhook_secret: '' })).toBeUndefined();
    expect(readGitLabWebhookSecret({ webhook_secret: 42 })).toBeUndefined();
    expect(readGitLabWebhookSecret(null)).toBeUndefined();
  });
});

describe('parseGitLabIntegrationMetadata', () => {
  it('parses readable fields and defaults unusable values', () => {
    expect(
      parseGitLabIntegrationMetadata({
        gitlab_instance_url: 'https://gitlab.example.com',
        webhook_secret: 'secret',
        configured_webhooks: { '123': { hook_id: 42, created_at: '2026-01-01T00:00:00.000Z' } },
        auth_type: 'pat',
        token_expires_at: '2026-02-01T00:00:00.000Z',
      })
    ).toEqual({
      instanceUrl: 'https://gitlab.example.com',
      webhookSecret: 'secret',
      configuredWebhooks: {
        '123': { hook_id: 42, created_at: '2026-01-01T00:00:00.000Z' },
      },
      authType: 'pat',
      tokenExpiresAt: '2026-02-01T00:00:00.000Z',
    });
  });

  it('treats non-object/array metadata, non-string values, and empty strings as absent', () => {
    expect(parseGitLabIntegrationMetadata(['not', 'metadata'])).toEqual({
      instanceUrl: DEFAULT_GITLAB_INSTANCE_URL,
      webhookSecret: undefined,
      configuredWebhooks: {},
      authType: undefined,
      tokenExpiresAt: undefined,
    });
    expect(
      parseGitLabIntegrationMetadata({
        gitlab_instance_url: '',
        webhook_secret: 42,
        auth_type: 'unknown',
        token_expires_at: '',
      })
    ).toEqual({
      instanceUrl: DEFAULT_GITLAB_INSTANCE_URL,
      webhookSecret: undefined,
      configuredWebhooks: {},
      authType: undefined,
      tokenExpiresAt: undefined,
    });
  });
});

describe('strict metadata schemas', () => {
  it('rejects a missing webhook secret or non-string instance URL', () => {
    expect(GitLabProjectWebhookMetadataSchema.safeParse({}).success).toBe(false);
    expect(GitLabProjectWebhookMetadataSchema.safeParse({ webhook_secret: '' }).success).toBe(
      false
    );
    expect(
      GitLabProjectWebhookMetadataSchema.safeParse({
        webhook_secret: 'secret',
        gitlab_instance_url: 42,
      }).success
    ).toBe(false);
    expect(GitLabProjectWebhookMetadataSchema.safeParse({ webhook_secret: 'secret' }).success).toBe(
      true
    );
  });

  it('rejects a non-string instance URL', () => {
    expect(GitLabInstanceUrlMetadataSchema.safeParse({ gitlab_instance_url: 42 }).success).toBe(
      false
    );
    expect(GitLabInstanceUrlMetadataSchema.safeParse({}).success).toBe(true);
    expect(
      GitLabInstanceUrlMetadataSchema.safeParse({
        gitlab_instance_url: 'https://gitlab.example.com',
      }).success
    ).toBe(true);
  });
});
