import { describe, expect, it } from 'vitest';

import {
  BITBUCKET_BUILD_STATE_CONCLUSIONS,
  BITBUCKET_SLUG_MAX_LENGTH,
  COMPLETED_PROVIDER_CHECK_STATUSES,
  GITLAB_FINISHED_PIPELINE_STATUSES,
  GITLAB_PROJECT_PATH_MAX_LENGTH,
  gitlabInstanceOrigin,
  isBitbucketSlug,
  isGitLabPathSegment,
  isGitLabProjectPath,
  normalizeProviderCheckConclusion,
  ProviderCapabilitiesInputSchema,
  providerFingerprintInput,
  providerPrCheckRollupStatus,
  providerPrIdentityKey,
  providerPrLegacyKey,
  type ProviderPrRef,
  providerPrRefKey,
  providerPrScopedKey,
  ProviderWriteIdentitySchema,
} from './contracts';

const GITHUB: ProviderPrRef = { platform: 'github', owner: 'acme', repo: 'api', number: 7 };
const GITLAB: ProviderPrRef = {
  platform: 'gitlab',
  projectPath: 'acme/api',
  mrIid: 7,
  instanceHint: 'gitlab.com',
};
const BITBUCKET: ProviderPrRef = {
  platform: 'bitbucket',
  workspace: 'acme',
  repoSlug: 'api',
  prId: 7,
};

describe('providerPrRefKey', () => {
  it('is deterministic and canonical for the same ref', () => {
    expect(providerPrRefKey(GITHUB)).toBe(providerPrRefKey({ ...GITHUB }));
    expect(providerPrRefKey(GITLAB)).toBe(providerPrRefKey({ ...GITLAB }));
    expect(providerPrRefKey(BITBUCKET)).toBe(providerPrRefKey({ ...BITBUCKET }));
  });

  // The same repo name on three providers is exactly the collision the key
  // must prevent: identity is carried everywhere.
  it('never collides across providers for same-named repositories', () => {
    expect(
      new Set([providerPrRefKey(GITHUB), providerPrRefKey(GITLAB), providerPrRefKey(BITBUCKET)])
        .size
    ).toBe(3);
  });

  it('never collides across GitLab instances or against a missing hint', () => {
    const saas = providerPrRefKey(GITLAB);
    const selfHosted = providerPrRefKey({ ...GITLAB, instanceHint: 'gitlab.example.com' });
    const noHint = providerPrRefKey({ platform: 'gitlab', projectPath: 'acme/api', mrIid: 7 });
    expect(new Set([saas, selfHosted, noHint]).size).toBe(3);
    // A missing hint is its own bucket, never equal to the SaaS host.
    expect(noHint).not.toBe(saas);
  });

  it('folds a GitLab instanceHint URL to its origin', () => {
    const selfHosted = providerPrRefKey({ ...GITLAB, instanceHint: 'gitlab.example.com' });
    expect(
      providerPrRefKey({ ...GITLAB, instanceHint: 'https://GitLab.example.com/acme/api' })
    ).toBe(selfHosted);
    // A different port is a different instance.
    expect(providerPrRefKey({ ...GITLAB, instanceHint: 'gitlab.example.com:8443' })).not.toBe(
      selfHosted
    );
  });

  it('keeps nested GitLab project paths unambiguous', () => {
    // A path segment can never bleed into the instance or the iid: JSON
    // escaping keeps array elements apart.
    expect(providerPrRefKey({ ...GITLAB, projectPath: 'group/sub/repo' })).not.toBe(
      providerPrRefKey({ ...GITLAB, projectPath: 'group' })
    );
    expect(
      providerPrRefKey({
        platform: 'gitlab',
        projectPath: 'a","b',
        mrIid: 1,
        instanceHint: 'x',
      })
    ).not.toBe(
      providerPrRefKey({
        platform: 'gitlab',
        projectPath: 'b',
        mrIid: 1,
        instanceHint: `x","a`,
      })
    );
  });

  it('folds Bitbucket workspace and repository identity apart', () => {
    const otherWorkspace = providerPrRefKey({ ...BITBUCKET, workspace: 'other' });
    const otherRepo = providerPrRefKey({ ...BITBUCKET, repoSlug: 'web' });
    expect(new Set([providerPrRefKey(BITBUCKET), otherWorkspace, otherRepo]).size).toBe(3);
  });

  it('separates pull request numbers', () => {
    expect(providerPrRefKey({ ...GITHUB, number: 8 })).not.toBe(providerPrRefKey(GITHUB));
    expect(providerPrRefKey({ ...GITLAB, mrIid: 8 })).not.toBe(providerPrRefKey(GITLAB));
    expect(providerPrRefKey({ ...BITBUCKET, prId: 8 })).not.toBe(providerPrRefKey(BITBUCKET));
  });
});

describe('providerPrLegacyKey', () => {
  it('lowercases the repository path and keeps the legacy owner/repo#number shape', () => {
    expect(providerPrLegacyKey({ owner: 'Acme', repo: 'API', number: 7 })).toBe('acme/api#7');
  });
});

describe('providerPrIdentityKey', () => {
  it('keeps the normalized legacy bytes for an absent or GitHub ref', () => {
    expect(providerPrIdentityKey({ owner: 'Acme', repo: 'API', number: 7 })).toBe('acme/api#7');
    expect(providerPrIdentityKey({ owner: 'Acme', repo: 'API', number: 7 }, GITHUB)).toBe(
      'acme/api#7'
    );
  });

  it('appends the provider identity once for GitLab and Bitbucket refs', () => {
    expect(providerPrIdentityKey({ owner: 'acme', repo: 'api', number: 7 }, GITLAB)).toBe(
      `acme/api#7@${providerPrRefKey(GITLAB)}`
    );
    expect(providerPrIdentityKey({ owner: 'acme', repo: 'api', number: 7 }, BITBUCKET)).toBe(
      `acme/api#7@${providerPrRefKey(BITBUCKET)}`
    );
  });
});

describe('providerPrScopedKey', () => {
  it('keeps absent-ref and GitHub legacy key bytes unchanged', () => {
    expect(providerPrScopedKey(undefined, 'acme/api#7')).toBe('acme/api#7');
    expect(providerPrScopedKey(GITHUB, 'acme/api#7')).toBe('acme/api#7');
  });

  it('appends the canonical ref key exactly once for GitLab and Bitbucket', () => {
    expect(providerPrScopedKey(GITLAB, 'acme/api#7')).toBe(
      `acme/api#7@${providerPrRefKey(GITLAB)}`
    );
    expect(providerPrScopedKey(BITBUCKET, 'acme/api#7')).toBe(
      `acme/api#7@${providerPrRefKey(BITBUCKET)}`
    );
  });
});

describe('providerFingerprintInput', () => {
  it('preserves the exact GitLab field names, values, and insertion order', () => {
    const input = providerFingerprintInput(
      { platform: 'gitlab', projectPath: 'acme/api', mrIid: 7, instanceHint: 'gitlab.com' },
      { body: 'hello' }
    );
    expect(Object.keys(input)).toEqual([
      'platform',
      'projectPath',
      'instanceHint',
      'number',
      'body',
    ]);
    expect(input).toEqual({
      platform: 'gitlab',
      projectPath: 'acme/api',
      instanceHint: 'gitlab.com',
      number: 7,
      body: 'hello',
    });
  });

  it('preserves the exact Bitbucket field names, values, and insertion order', () => {
    const input = providerFingerprintInput(
      { platform: 'bitbucket', workspace: 'acme', repoSlug: 'api', prId: 7 },
      { body: 'hello' }
    );
    expect(Object.keys(input)).toEqual(['platform', 'workspace', 'repoSlug', 'number', 'body']);
    expect(input).toEqual({
      platform: 'bitbucket',
      workspace: 'acme',
      repoSlug: 'api',
      number: 7,
      body: 'hello',
    });
  });
});

describe('providerPrCheckRollupStatus', () => {
  // One canonical table so web and mobile can never drift: every verdict maps
  // to the same bucket the server rollup and the rendered rows both use.
  it.each([
    ['in_progress', null, 'pending'],
    ['queued', null, 'pending'],
    ['completed', 'success', 'success'],
    ['completed', 'SUCCESS', 'success'],
    ['completed', 'failure', 'failure'],
    ['completed', 'error', 'failure'],
    ['completed', 'cancelled', 'failure'],
    ['completed', 'timed_out', 'failure'],
    ['completed', 'action_required', 'failure'],
    ['completed', 'stale', 'failure'],
    ['completed', 'skipped', 'skipped'],
    ['completed', 'neutral', 'skipped'],
    ['completed', null, 'pending'],
    ['completed', 'something-else', 'pending'],
  ] as const)('classifies %s/%s as %s', (status, conclusion, expected) => {
    expect(providerPrCheckRollupStatus(status, conclusion)).toBe(expected);
  });
});

describe('provider identity validation', () => {
  const ORG_ID = '00000000-0000-4000-8000-000000000001';

  it('rejects reserved GitLab path segments and malformed slugs', () => {
    for (const segment of ['.', '..', '-']) {
      expect(isGitLabPathSegment(segment)).toBe(false);
    }
    expect(isGitLabPathSegment('repo')).toBe(true);
    expect(isGitLabProjectPath('group/sub/repo')).toBe(true);
    expect(isGitLabProjectPath('group/.')).toBe(false);
    expect(isGitLabProjectPath('group/../repo')).toBe(false);
    expect(isGitLabProjectPath('group/-/repo')).toBe(false);
    expect(isGitLabProjectPath('repo')).toBe(false);
    const exactLimitPath = `${'a/'.repeat(GITLAB_PROJECT_PATH_MAX_LENGTH / 2 - 1)}aa`;
    expect(exactLimitPath).toHaveLength(GITLAB_PROJECT_PATH_MAX_LENGTH);
    expect(isGitLabProjectPath(exactLimitPath)).toBe(true);
    const overLimitPath = `${'a/'.repeat(GITLAB_PROJECT_PATH_MAX_LENGTH / 2)}b`;
    expect(overLimitPath).toHaveLength(GITLAB_PROJECT_PATH_MAX_LENGTH + 1);
    expect(isGitLabProjectPath(overLimitPath)).toBe(false);
    expect(isBitbucketSlug('acme')).toBe(true);
    expect(isBitbucketSlug('-acme')).toBe(false);
    expect(isBitbucketSlug('a'.repeat(BITBUCKET_SLUG_MAX_LENGTH))).toBe(true);
    expect(isBitbucketSlug('a'.repeat(BITBUCKET_SLUG_MAX_LENGTH + 1))).toBe(false);
  });

  it('validates write identities with strict discriminated arms', () => {
    expect(
      ProviderWriteIdentitySchema.safeParse({
        platform: 'gitlab',
        projectPath: 'group/sub/repo',
        mrIid: 7,
      }).success
    ).toBe(true);
    expect(
      ProviderWriteIdentitySchema.safeParse({
        platform: 'gitlab',
        projectPath: 'group/../repo',
        mrIid: 7,
      }).success
    ).toBe(false);
    expect(
      ProviderWriteIdentitySchema.safeParse({
        platform: 'gitlab',
        projectPath: 'group/sub/repo',
        mrIid: 7,
        unknown: true,
      }).success
    ).toBe(false);
    expect(
      ProviderWriteIdentitySchema.safeParse({
        platform: 'bitbucket',
        workspace: 'acme',
        repoSlug: 'api',
        prId: 7,
      }).success
    ).toBe(false);
    expect(
      ProviderWriteIdentitySchema.safeParse({
        platform: 'bitbucket',
        organizationId: ORG_ID,
        workspace: 'acme',
        repoSlug: 'api',
        prId: 7,
      }).success
    ).toBe(true);
  });

  it('validates capability identities with strict arms and required Bitbucket organization', () => {
    expect(ProviderCapabilitiesInputSchema.safeParse({ platform: 'gitlab' }).success).toBe(true);
    expect(
      ProviderCapabilitiesInputSchema.safeParse({ platform: 'gitlab', unknown: true }).success
    ).toBe(false);
    expect(ProviderCapabilitiesInputSchema.safeParse({ platform: 'bitbucket' }).success).toBe(
      false
    );
    expect(
      ProviderCapabilitiesInputSchema.safeParse({
        platform: 'bitbucket',
        organizationId: ORG_ID,
      }).success
    ).toBe(true);
  });
});

describe('provider check status normalization', () => {
  it('keeps terminal sets and conclusion mapping in one place', () => {
    expect(GITLAB_FINISHED_PIPELINE_STATUSES.has('canceled')).toBe(true);
    expect(GITLAB_FINISHED_PIPELINE_STATUSES.has('running')).toBe(false);
    expect(BITBUCKET_BUILD_STATE_CONCLUSIONS.get('SUCCESSFUL')).toBe('success');
    expect(BITBUCKET_BUILD_STATE_CONCLUSIONS.get('FAILED')).toBe('failed');
    expect(BITBUCKET_BUILD_STATE_CONCLUSIONS.get('INPROGRESS')).toBeUndefined();
    expect(COMPLETED_PROVIDER_CHECK_STATUSES.has('manual')).toBe(true);
    expect(COMPLETED_PROVIDER_CHECK_STATUSES.has('created')).toBe(false);
    expect(normalizeProviderCheckConclusion('failed')).toBe('failure');
    expect(normalizeProviderCheckConclusion('canceled')).toBe('cancelled');
    expect(normalizeProviderCheckConclusion('success')).toBe('success');
    expect(normalizeProviderCheckConclusion(null)).toBeNull();
  });
});

describe('gitlabInstanceOrigin', () => {
  it('normalizes scheme, case, path, and query but keeps the port', () => {
    expect(gitlabInstanceOrigin()).toBe('');
    expect(gitlabInstanceOrigin('  ')).toBe('');
    expect(gitlabInstanceOrigin('GitLab.Example.com')).toBe('gitlab.example.com');
    expect(gitlabInstanceOrigin('https://gitlab.example.com/group/repo')).toBe(
      'gitlab.example.com'
    );
    expect(gitlabInstanceOrigin('gitlab.example.com:8443')).toBe('gitlab.example.com:8443');
    expect(gitlabInstanceOrigin('gitlab.example.com/?x=1')).toBe('gitlab.example.com');
  });
});
