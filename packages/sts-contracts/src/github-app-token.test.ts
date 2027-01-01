import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  GITHUB_API_BASE,
  GITHUB_API_VERSION,
  GITHUB_APP_JWT_BACKDATE_SECONDS,
  GITHUB_APP_JWT_LIFETIME_SECONDS,
  GITHUB_APP_ORGANIZATION_PERMISSION_NAMES,
  GITHUB_APP_PERMISSION_NAMES,
  GITHUB_APP_TOKEN_EXPIRY_TOLERANCE_SECONDS,
  GITHUB_APP_TOKEN_MAX_PERMISSIONS,
  GITHUB_APP_TOKEN_MAX_REPOSITORIES,
  GITHUB_APP_TOKEN_MAX_TTL_SECONDS,
  GITHUB_APP_TOKEN_MINT_BODY_MAX_BYTES,
  GITHUB_APP_TOKEN_REQUEST_MAX_BODY_BYTES,
  GITHUB_BARE_REPOSITORY_NAME_REGEX,
  GITHUB_RELAY_AUTHORIZATION_HEADER,
  GITHUB_REPOSITORY_NAME_MAX_LENGTH,
  GITHUB_REPOSITORY_OWNER_MAX_LENGTH,
  GithubAppTokenRequestSchema,
  GithubInstallationReplySchema,
  GithubRelayedInstallationReplySchema,
  SECURITY_REVIEW_GITHUB_PERMISSION,
  SECURITY_REVIEW_GITHUB_PERMISSION_DISMISS_LEVEL,
  SECURITY_REVIEW_GITHUB_PERMISSION_LEVELS,
  STS_GITHUB_APP_RELAY,
  STS_GITHUB_APP_RELAY_INSTALLATIONS,
  extractUnverifiedGithubAccessToken,
  hasSecurityReviewPermission,
  isOrganizationOnlyGithubAppPermissions,
  stsGithubAppRelayInstallationByClientId,
  stsGithubAppRelayUrl,
  summarizeGithubAccessTokenReplyShape,
  validateGithubAccessTokenReply,
  type GithubAppPermissionName,
} from './github-app-token';

describe('GitHub installation reply contracts', () => {
  const reply = {
    id: 109297838,
    app_id: 6230287,
    app_slug: 'kilo-maintainer',
    account: { login: 'Kilo-Org' },
  };

  it('pins the shared GitHub REST origin and API version', () => {
    expect(GITHUB_API_BASE).toBe('https://api.github.com');
    expect(GITHUB_API_VERSION).toBe('2022-11-28');
  });

  it('requires a positive integer app_id and non-empty identity fields on upstream replies', () => {
    expect(GithubInstallationReplySchema.safeParse(reply).success).toBe(true);
    for (const appId of [undefined, 0, -1, 1.5, '6230287']) {
      expect(
        GithubInstallationReplySchema.safeParse({ ...reply, app_id: appId }).success,
        `app_id: ${String(appId)}`
      ).toBe(false);
    }
    expect(
      GithubInstallationReplySchema.safeParse({
        app_id: reply.app_id,
        app_slug: reply.app_slug,
        account: reply.account,
      }).success
    ).toBe(false);
    expect(
      GithubInstallationReplySchema.safeParse({
        id: reply.id,
        app_id: reply.app_id,
        account: reply.account,
      }).success
    ).toBe(false);
    expect(
      GithubInstallationReplySchema.safeParse({
        id: reply.id,
        app_id: reply.app_id,
        app_slug: reply.app_slug,
      }).success
    ).toBe(false);
    expect(GithubInstallationReplySchema.safeParse({ ...reply, app_slug: '' }).success).toBe(false);
    expect(
      GithubInstallationReplySchema.safeParse({ ...reply, account: { login: '' } }).success
    ).toBe(false);
  });

  it('allows omitted app_id on relayed replies but rejects invalid app_id and missing fields', () => {
    expect(
      GithubRelayedInstallationReplySchema.safeParse({
        id: reply.id,
        app_slug: reply.app_slug,
        account: reply.account,
      }).success
    ).toBe(true);
    expect(GithubRelayedInstallationReplySchema.safeParse(reply).success).toBe(true);
    for (const appId of [0, -1, 1.5, '6230287']) {
      expect(
        GithubRelayedInstallationReplySchema.safeParse({ ...reply, app_id: appId }).success,
        `app_id: ${String(appId)}`
      ).toBe(false);
    }
    expect(
      GithubRelayedInstallationReplySchema.safeParse({
        app_id: reply.app_id,
        app_slug: reply.app_slug,
        account: reply.account,
      }).success
    ).toBe(false);
    expect(
      GithubRelayedInstallationReplySchema.safeParse({
        id: reply.id,
        app_id: reply.app_id,
        account: reply.account,
      }).success
    ).toBe(false);
    expect(
      GithubRelayedInstallationReplySchema.safeParse({
        id: reply.id,
        app_id: reply.app_id,
        app_slug: reply.app_slug,
      }).success
    ).toBe(false);
  });
});

describe('GitHub App token timing contracts', () => {
  it('keeps the relay assertion lifetime derived from the JWT backdate and lifetime', () => {
    expect(GITHUB_APP_JWT_BACKDATE_SECONDS).toBe(60);
    expect(GITHUB_APP_JWT_LIFETIME_SECONDS).toBe(540);
    expect(STS_GITHUB_APP_RELAY.assertionLifetimeSeconds).toBe(600);
    expect(STS_GITHUB_APP_RELAY.assertionLifetimeSeconds).toBe(
      GITHUB_APP_JWT_BACKDATE_SECONDS + GITHUB_APP_JWT_LIFETIME_SECONDS
    );
  });

  it('pins the installation-token expiry tolerance alongside the one-hour cap', () => {
    expect(GITHUB_APP_TOKEN_MAX_TTL_SECONDS).toBe(3600);
    expect(GITHUB_APP_TOKEN_EXPIRY_TOLERANCE_SECONDS).toBe(120);
  });

  it('derives the relay URL from the origin regardless of a trailing slash', () => {
    expect(stsGithubAppRelayUrl('https://relay.example.test')).toBe(
      'https://relay.example.test/sts-github-app'
    );
    expect(stsGithubAppRelayUrl('https://relay.example.test/')).toBe(
      stsGithubAppRelayUrl('https://relay.example.test')
    );
  });
});

describe('Security Reviews GitHub App permission contract', () => {
  it('pins vulnerability_alerts as the canonical permission with read/write acceptance', () => {
    expect(SECURITY_REVIEW_GITHUB_PERMISSION).toBe('vulnerability_alerts');
    expect(SECURITY_REVIEW_GITHUB_PERMISSION_LEVELS).toEqual(['read', 'write']);
    expect(SECURITY_REVIEW_GITHUB_PERMISSION_DISMISS_LEVEL).toBe('write');
  });

  it('accepts exactly read or write for hasSecurityReviewPermission', () => {
    expect(hasSecurityReviewPermission({ vulnerability_alerts: 'read' })).toBe(true);
    expect(hasSecurityReviewPermission({ vulnerability_alerts: 'write' })).toBe(true);
    expect(hasSecurityReviewPermission({ vulnerability_alerts: 'admin' })).toBe(false);
    expect(hasSecurityReviewPermission({ vulnerability_alerts: null })).toBe(false);
    expect(hasSecurityReviewPermission({ contents: 'write' })).toBe(false);
    expect(hasSecurityReviewPermission({})).toBe(false);
    expect(hasSecurityReviewPermission(null)).toBe(false);
    expect(hasSecurityReviewPermission(undefined)).toBe(false);
  });
});

describe('organization-only GitHub App permission classification', () => {
  it('derives the permission name union from GITHUB_APP_PERMISSION_NAMES', () => {
    expectTypeOf<GithubAppPermissionName>().toEqualTypeOf<
      (typeof GITHUB_APP_PERMISSION_NAMES)[number]
    >();
    expectTypeOf(GITHUB_APP_ORGANIZATION_PERMISSION_NAMES).toExtend<
      readonly GithubAppPermissionName[]
    >();
  });
  it('keeps organization-only permissions a strict subset of allowed permission names without metadata', () => {
    const all = new Set<string>(GITHUB_APP_PERMISSION_NAMES);
    for (const name of GITHUB_APP_ORGANIZATION_PERMISSION_NAMES) {
      expect(all.has(name)).toBe(true);
    }
    expect(GITHUB_APP_ORGANIZATION_PERMISSION_NAMES).not.toContain('metadata');
    expect(GITHUB_APP_ORGANIZATION_PERMISSION_NAMES).not.toContain('contents');
    expect(GITHUB_APP_ORGANIZATION_PERMISSION_NAMES).not.toContain('pull_requests');
  });

  it('returns true only when every requested permission is organization-only', () => {
    expect(isOrganizationOnlyGithubAppPermissions({ members: 'read' })).toBe(true);
    expect(
      isOrganizationOnlyGithubAppPermissions({ members: 'read', organization_plan: 'read' })
    ).toBe(true);
    expect(
      isOrganizationOnlyGithubAppPermissions({ organization_self_hosted_runners: 'write' })
    ).toBe(true);
    expect(
      isOrganizationOnlyGithubAppPermissions({
        actions: 'write',
        organization_self_hosted_runners: 'write',
      })
    ).toBe(false);
    expect(isOrganizationOnlyGithubAppPermissions({})).toBe(false);
    expect(isOrganizationOnlyGithubAppPermissions({ metadata: 'read' })).toBe(false);
    expect(isOrganizationOnlyGithubAppPermissions({ members: 'read', metadata: 'read' })).toBe(
      false
    );
    expect(isOrganizationOnlyGithubAppPermissions({ members: 'read', pull_requests: 'read' })).toBe(
      false
    );
  });
});

const NOW = 1_700_000_000_000;
const VALID_EXPIRY = new Date(NOW + 3_600_000).toISOString();
const SAMPLE_VALUE = ['synthetic', 'access', 'token'].join('_');
const VALID_REPLY = {
  token: SAMPLE_VALUE,
  expires_at: VALID_EXPIRY,
  permissions: { contents: 'read', metadata: 'read' },
  repositories: [{ full_name: 'Kilo-Org/kilocode' }],
  repository_selection: 'selected',
};
const EXPECTED = {
  repositories: ['Kilo-Org/kilocode'] as const,
  permissions: { contents: 'read' } as const,
  now: NOW,
};

describe('GitHub relay wire contracts', () => {
  it('pins the relay authorization header name shared by STS and the relay', () => {
    expect(GITHUB_RELAY_AUTHORIZATION_HEADER).toBe('kilo-relay-authorization');
  });

  it('exposes a mint body bound that admits the largest valid contract payload', () => {
    const repositories = Array.from({ length: GITHUB_APP_TOKEN_MAX_REPOSITORIES }, (_, index) =>
      `${index}`.padStart(GITHUB_REPOSITORY_NAME_MAX_LENGTH, 'a')
    );
    const permissions = Object.fromEntries(
      [...GITHUB_APP_PERMISSION_NAMES]
        .sort((left, right) => right.length - left.length)
        .slice(0, GITHUB_APP_TOKEN_MAX_PERMISSIONS)
        .map(name => [name, 'write'])
    );
    const payload = JSON.stringify({ repositories, permissions });
    expect(new TextEncoder().encode(payload).byteLength).toBe(4334);
    expect(GITHUB_APP_TOKEN_MINT_BODY_MAX_BYTES).toBe(4334);
    expect(new TextEncoder().encode(payload).byteLength).toBe(GITHUB_APP_TOKEN_MINT_BODY_MAX_BYTES);
    for (const name of repositories) {
      expect(GITHUB_BARE_REPOSITORY_NAME_REGEX.test(name)).toBe(true);
    }
    expect(
      GithubAppTokenRequestSchema.safeParse({
        repositories: repositories.map(name => `Kilo-Org/${name}`),
        permissions,
      }).success
    ).toBe(true);
    expect(
      GithubAppTokenRequestSchema.safeParse({
        repositories: [`Kilo-Org/${'a'.repeat(GITHUB_REPOSITORY_NAME_MAX_LENGTH)}`],
      }).success
    ).toBe(true);
    expect(
      GithubAppTokenRequestSchema.safeParse({
        repositories: [`Kilo-Org/${'a'.repeat(GITHUB_REPOSITORY_NAME_MAX_LENGTH + 1)}`],
      }).success
    ).toBe(false);
    expect(
      GithubAppTokenRequestSchema.safeParse({
        repositories: [
          `${'a'.repeat(GITHUB_REPOSITORY_OWNER_MAX_LENGTH)}/${'a'.repeat(GITHUB_REPOSITORY_NAME_MAX_LENGTH)}`,
        ],
      }).success
    ).toBe(true);
    expect(
      GithubAppTokenRequestSchema.safeParse({
        repositories: [
          `${'a'.repeat(GITHUB_REPOSITORY_OWNER_MAX_LENGTH + 1)}/${'a'.repeat(GITHUB_REPOSITORY_NAME_MAX_LENGTH)}`,
        ],
      }).success
    ).toBe(false);
    expect(
      GithubAppTokenRequestSchema.safeParse({
        repositories: Array.from(
          { length: GITHUB_APP_TOKEN_MAX_REPOSITORIES },
          (_, index) => `Kilo-Org/repo-${index}`
        ),
      }).success
    ).toBe(true);
    expect(
      GithubAppTokenRequestSchema.safeParse({
        repositories: Array.from(
          { length: GITHUB_APP_TOKEN_MAX_REPOSITORIES + 1 },
          (_, index) => `Kilo-Org/repo-${index}`
        ),
      }).success
    ).toBe(false);
  });

  it('exposes a request body bound that admits the largest owner-qualified contract payload', () => {
    const owner = 'a'.repeat(GITHUB_REPOSITORY_OWNER_MAX_LENGTH);
    const repositories = Array.from(
      { length: GITHUB_APP_TOKEN_MAX_REPOSITORIES },
      (_, index) => `${owner}/${`${index}`.padStart(GITHUB_REPOSITORY_NAME_MAX_LENGTH, 'a')}`
    );
    const permissions = Object.fromEntries(
      [...GITHUB_APP_PERMISSION_NAMES]
        .sort((left, right) => right.length - left.length)
        .slice(0, GITHUB_APP_TOKEN_MAX_PERMISSIONS)
        .map(name => [name, 'write'])
    );
    const payload = JSON.stringify({ repositories, permissions });
    expect(new TextEncoder().encode(payload).byteLength).toBe(
      GITHUB_APP_TOKEN_REQUEST_MAX_BODY_BYTES
    );
    expect(
      GithubAppTokenRequestSchema.safeParse({
        repositories,
        permissions,
      }).success
    ).toBe(true);
    expect(
      GithubAppTokenRequestSchema.safeParse({
        repositories: [...repositories, `${owner}/extra`],
        permissions,
      }).success
    ).toBe(false);
  });
});

describe('GitHub installation access token reply validation', () => {
  it('accepts the read-only inventory permissions and rejects a widened installation reply', () => {
    const permissions = { administration: 'read', actions: 'read', members: 'read' } as const;
    const request = GithubAppTokenRequestSchema.parse({ permissions });
    const reply = { ...VALID_REPLY, permissions: { ...request.permissions, metadata: 'read' } };
    const expected = { ...EXPECTED, permissions };
    expect(validateGithubAccessTokenReply(reply, expected).ok).toBe(true);
    reply.permissions.actions = 'write';
    expect(validateGithubAccessTokenReply(reply, expected).ok).toBe(false);
  });

  it('accepts an exact selected reply with implicit metadata:read and case-insensitive repositories', () => {
    const validated = validateGithubAccessTokenReply(
      {
        ...VALID_REPLY,
        repositories: [{ full_name: 'kilo-org/KILOCODE' }],
      },
      EXPECTED
    );
    expect(validated).toEqual({
      ok: true,
      reply: {
        token: SAMPLE_VALUE,
        expires_at: VALID_EXPIRY,
        permissions: { contents: 'read', metadata: 'read' },
        repositories: [{ full_name: 'kilo-org/KILOCODE' }],
        repository_selection: 'selected',
      },
    });
  });

  it('enforces token syntax and length while extracting only valid unverified tokens', () => {
    expect(
      validateGithubAccessTokenReply({ ...VALID_REPLY, token: 'not a token' }, EXPECTED)
    ).toMatchObject({
      ok: false,
      unverifiedToken: null,
      detail: { check: 'missing_token' },
    });
    const oversized = 'a'.repeat(2049);
    expect(
      validateGithubAccessTokenReply({ ...VALID_REPLY, token: oversized }, EXPECTED)
    ).toMatchObject({
      ok: false,
      unverifiedToken: null,
      detail: { check: 'missing_token' },
    });
    expect(extractUnverifiedGithubAccessToken({ token: { toString: () => 'a' } })).toBeNull();
    expect(extractUnverifiedGithubAccessToken({ token: SAMPLE_VALUE })).toBe(SAMPLE_VALUE);
  });

  it('enforces UTC ISO expiry syntax, calendar rollover, and (now, now + cap] bounds', () => {
    const maxExpiry = new Date(
      NOW + (GITHUB_APP_TOKEN_MAX_TTL_SECONDS + GITHUB_APP_TOKEN_EXPIRY_TOLERANCE_SECONDS) * 1000
    ).toISOString();
    expect(
      validateGithubAccessTokenReply({ ...VALID_REPLY, expires_at: maxExpiry }, EXPECTED)
    ).toMatchObject({ ok: true });
    const overCap = new Date(
      NOW +
        (GITHUB_APP_TOKEN_MAX_TTL_SECONDS + GITHUB_APP_TOKEN_EXPIRY_TOLERANCE_SECONDS + 1) * 1000
    ).toISOString();
    expect(
      validateGithubAccessTokenReply({ ...VALID_REPLY, expires_at: overCap }, EXPECTED)
    ).toMatchObject({ ok: false, detail: { check: 'invalid_expiry' } });
    expect(
      validateGithubAccessTokenReply(
        { ...VALID_REPLY, expires_at: new Date(NOW).toISOString() },
        EXPECTED
      )
    ).toMatchObject({ ok: false, detail: { check: 'invalid_expiry' } });
    expect(
      validateGithubAccessTokenReply(
        { ...VALID_REPLY, expires_at: VALID_EXPIRY.replace('Z', '+00:00') },
        EXPECTED
      )
    ).toMatchObject({ ok: false, detail: { check: 'invalid_expiry' } });
    expect(
      validateGithubAccessTokenReply(
        { ...VALID_REPLY, expires_at: '2026-02-30T00:00:00Z' },
        { ...EXPECTED, now: Date.UTC(2026, 2, 1, 23, 0, 0) }
      )
    ).toMatchObject({ ok: false, detail: { check: 'invalid_expiry' } });
  });

  it('refuses widened or incomplete permission maps fail-closed', () => {
    expect(
      validateGithubAccessTokenReply(
        {
          ...VALID_REPLY,
          permissions: { contents: 'read', metadata: 'read', actions: 'write' },
        },
        EXPECTED
      )
    ).toMatchObject({ ok: false, detail: { check: 'extra_permission' } });
    expect(
      validateGithubAccessTokenReply(
        { ...VALID_REPLY, permissions: { contents: 'write', metadata: 'read' } },
        { ...EXPECTED, permissions: { contents: 'read' } }
      )
    ).toMatchObject({ ok: false, detail: { check: 'permission_level_mismatch' } });
    expect(
      validateGithubAccessTokenReply(
        { ...VALID_REPLY, permissions: { metadata: 'read' } },
        EXPECTED
      )
    ).toMatchObject({ ok: false, detail: { check: 'missing_permission' } });
    expect(
      validateGithubAccessTokenReply({ ...VALID_REPLY, permissions: [] }, EXPECTED)
    ).toMatchObject({ ok: false, detail: { check: 'permissions_invalid' } });
  });

  it('allows omitted repositories only for organization-only unscoped grants without metadata:read', () => {
    const orgOnly = {
      ...VALID_REPLY,
      permissions: { members: 'read' },
      repository_selection: 'selected',
    };
    delete (orgOnly as { repositories?: unknown }).repositories;
    expect(
      validateGithubAccessTokenReply(orgOnly, { ...EXPECTED, permissions: { members: 'read' } })
    ).toMatchObject({
      ok: true,
      reply: { permissions: { members: 'read' }, repository_selection: 'selected' },
    });
    expect(
      validateGithubAccessTokenReply(
        { ...orgOnly, permissions: { members: 'read', metadata: 'read' } },
        { ...EXPECTED, permissions: { members: 'read' } }
      )
    ).toMatchObject({
      ok: false,
      detail: { check: 'extra_permission', hasMetadataRead: true },
    });
    expect(
      validateGithubAccessTokenReply(
        { ...orgOnly, repositories: [], permissions: { members: 'read', metadata: 'read' } },
        { ...EXPECTED, permissions: { members: 'read' } }
      )
    ).toMatchObject({ ok: false, detail: { check: 'extra_permission' } });
  });

  it('requires selected scoped repositories with duplicate-free exact full_name matches', () => {
    expect(
      validateGithubAccessTokenReply({ ...VALID_REPLY, repository_selection: 'all' }, EXPECTED)
    ).toMatchObject({ ok: false, detail: { check: 'selection_not_selected' } });
    const missingRepos = { ...VALID_REPLY };
    delete (missingRepos as { repositories?: unknown }).repositories;
    expect(validateGithubAccessTokenReply(missingRepos, EXPECTED)).toMatchObject({
      ok: false,
      detail: { check: 'repositories_missing', selection: 'selected', reposCount: null },
    });
    expect(
      validateGithubAccessTokenReply(
        {
          ...VALID_REPLY,
          repositories: [{ full_name: 'Kilo-Org/kilocode' }, { full_name: 'kilo-org/KILOCODE' }],
        },
        EXPECTED
      )
    ).toMatchObject({ ok: false, detail: { check: 'repositories_mismatch' } });
    expect(
      validateGithubAccessTokenReply(
        { ...VALID_REPLY, repositories: [{ full_name: 'Kilo-Org/other' }] },
        EXPECTED
      )
    ).toMatchObject({ ok: false, detail: { check: 'repositories_mismatch' } });
  });

  it('summarizes reply shape without exposing values and preserves unverified token on failures', () => {
    expect(
      summarizeGithubAccessTokenReplyShape({
        repository_selection: 'all',
        repositories: [{ full_name: 'Kilo-Org/kilocode' }],
        permissions: { contents: 'read', metadata: 'read' },
      })
    ).toEqual({
      selection: 'all',
      reposCount: 1,
      hasMetadataRead: true,
      permissionCount: 2,
    });
    expect(
      validateGithubAccessTokenReply({ ...VALID_REPLY, repository_selection: 'all' }, EXPECTED)
    ).toMatchObject({
      ok: false,
      unverifiedToken: SAMPLE_VALUE,
      detail: {
        check: 'selection_not_selected',
        selection: 'all',
        reposCount: 1,
        hasMetadataRead: true,
        permissionCount: 2,
      },
    });
  });
});

describe('STS GitHub App relay installations', () => {
  it('pins the inventory App to its own issuer and installation', () => {
    expect(stsGithubAppRelayInstallationByClientId('Iv23liaFaTAPuzCEENG1')).toEqual({
      name: 'kilo-infra-github',
      owner: 'Kilo-Org',
      appSlug: 'kilo-infra-github',
      appId: 6407900,
      clientId: 'Iv23liaFaTAPuzCEENG1',
      installationId: 197822711,
    });
  });

  it('pins kilo-maintainer to the live kilo-maintainer App identity', () => {
    expect(STS_GITHUB_APP_RELAY_INSTALLATIONS['kilo-maintainer']).toEqual({
      owner: 'Kilo-Org',
      appSlug: 'kilo-maintainer',
      appId: 2837726,
      clientId: 'Iv23liaoCOSZgYYc58tR',
      installationId: 109297838,
    });
  });

  it('pins kwf-publisher to the live kilo-kwf-publisher App identity', () => {
    expect(STS_GITHUB_APP_RELAY_INSTALLATIONS['kwf-publisher']).toEqual({
      owner: 'Kilo-Org',
      appSlug: 'kilo-kwf-publisher',
      appId: 6230287,
      clientId: 'Iv23lijtA0k2aHGkvemj',
      installationId: 193195957,
    });
    expect(stsGithubAppRelayInstallationByClientId('Iv23lijtA0k2aHGkvemj')).toEqual({
      name: 'kwf-publisher',
      owner: 'Kilo-Org',
      appSlug: 'kilo-kwf-publisher',
      appId: 6230287,
      clientId: 'Iv23lijtA0k2aHGkvemj',
      installationId: 193195957,
    });
  });

  it('keeps every installation app id, client id and installation id distinct', () => {
    const installations = Object.values(STS_GITHUB_APP_RELAY_INSTALLATIONS);
    expect(new Set(installations.map(({ appId }) => appId)).size).toBe(installations.length);
    expect(new Set(installations.map(({ clientId }) => clientId)).size).toBe(installations.length);
    expect(new Set(installations.map(({ installationId }) => installationId)).size).toBe(
      installations.length
    );
    expect(Object.keys(STS_GITHUB_APP_RELAY_INSTALLATIONS).sort()).toEqual([
      'kilo-env-sync',
      'kilo-infra-github',
      'kilo-kwf-gh-runner',
      'kilo-maintainer',
      'kilo-release-committer',
      'kwf-publisher',
      'kwf-readonly',
    ]);
  });

  it('pins kilo-release-committer to the live kilo-release-committer App identity', () => {
    expect(STS_GITHUB_APP_RELAY_INSTALLATIONS['kilo-release-committer']).toEqual({
      owner: 'Kilo-Org',
      appSlug: 'kilo-release-committer',
      appId: 6233487,
      clientId: 'Iv23liEsn5Oiy5Tcg4uJ',
      installationId: 193273155,
    });
    expect(stsGithubAppRelayInstallationByClientId('Iv23liEsn5Oiy5Tcg4uJ')).toEqual({
      name: 'kilo-release-committer',
      owner: 'Kilo-Org',
      appSlug: 'kilo-release-committer',
      appId: 6233487,
      clientId: 'Iv23liEsn5Oiy5Tcg4uJ',
      installationId: 193273155,
    });
  });

  it('pins kilo-env-sync to the live kilo-env-sync App identity', () => {
    expect(STS_GITHUB_APP_RELAY_INSTALLATIONS['kilo-env-sync']).toEqual({
      owner: 'Kilo-Org',
      appSlug: 'kilo-env-sync',
      appId: 6248997,
      clientId: 'Iv23liK0dGlXXpZVIpAB',
      installationId: 193648583,
    });
    expect(stsGithubAppRelayInstallationByClientId('Iv23liK0dGlXXpZVIpAB')).toEqual({
      name: 'kilo-env-sync',
      owner: 'Kilo-Org',
      appSlug: 'kilo-env-sync',
      appId: 6248997,
      clientId: 'Iv23liK0dGlXXpZVIpAB',
      installationId: 193648583,
    });
  });

  it('pins kilo-kwf-gh-runner to the live kilo-kwf-gh-runner App identity', () => {
    expect(STS_GITHUB_APP_RELAY_INSTALLATIONS['kilo-kwf-gh-runner']).toEqual({
      owner: 'Kilo-Org',
      appSlug: 'kilo-kwf-gh-runner',
      appId: 6361091,
      clientId: 'Iv23li0082Ov52Kq90Dt',
      installationId: 196514838,
    });
    expect(stsGithubAppRelayInstallationByClientId('Iv23li0082Ov52Kq90Dt')).toEqual({
      name: 'kilo-kwf-gh-runner',
      owner: 'Kilo-Org',
      appSlug: 'kilo-kwf-gh-runner',
      appId: 6361091,
      clientId: 'Iv23li0082Ov52Kq90Dt',
      installationId: 196514838,
    });
  });
});
