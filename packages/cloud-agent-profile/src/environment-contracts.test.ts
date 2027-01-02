import { describe, expect, it } from 'vitest';
import { MASKED_SECRET_VALUE } from './types';
import {
  assertValidEnvironmentKey,
  environmentRepositoryKey,
  environmentRepositoryMemberOf,
  environmentRepositoryMembers,
  isReservedEnvironmentKey,
  resolveEnvironmentIdentity,
  sameRepositoryIdentity,
  validateEnvironmentCommands,
  validateEnvironmentName,
  validateEnvironmentPlainVars,
  validateEnvironmentSecretValue,
  validateEnvironmentSecrets,
  validateEnvironmentVarCount,
} from './environment-contracts';

describe('reserved environment keys', () => {
  it('rejects runtime-owned names and prefixes', () => {
    for (const key of [
      'HOME',
      'SESSION_ID',
      'SESSION_HOME',
      'pnpm_config_store_dir',
      'SANDBOX_CONTROL_CREDENTIAL',
      'SANDBOX_CONTROL_URL',
      'PROVIDER_INSTANCE_ID',
      'CONTROL_LOG_UPLOAD_URL',
      'CONTROL_LOG_UPLOAD_GRANT',
      'CONTROL_WRAPPER_INSTANCE_ID',
      'CLOUD_AGENT_SENTRY_DSN',
      'CLOUD_AGENT_SENTRY_ENVIRONMENT',
      'SANDBOX_TRANSFER_URL',
      'SANDBOX_TRANSFER_GRANT',
      'CONTROL_PLANE_COMMIT_READ_TIMEOUT_SUBTYPE',
      'XDG_DATA_HOME',
      'KILOCODE_TOKEN',
      'KILO_PLATFORM',
      'OPENCODE_CONFIG_CONTENT',
    ]) {
      expect(isReservedEnvironmentKey(key)).toBe(true);
      expect(() => assertValidEnvironmentKey(key)).toThrow();
    }
  });

  it('allows tokens the sandbox does not own', () => {
    for (const key of [
      'GH_TOKEN',
      'GITHUB_TOKEN',
      'GITLAB_TOKEN',
      'BITBUCKET_TOKEN',
      'MY_VAR',
      'SENTRY_DSN',
      'SENTRY_AUTH_TOKEN',
      'SENTRY_ENVIRONMENT',
    ]) {
      expect(isReservedEnvironmentKey(key)).toBe(false);
      expect(() => assertValidEnvironmentKey(key)).not.toThrow();
    }
  });

  it('rejects malformed keys', () => {
    for (const key of ['', '1ABC', 'foo-bar', 'A B']) {
      expect(() => assertValidEnvironmentKey(key)).toThrow();
    }
  });
});

describe('environment value limits', () => {
  it('caps plaintext values at 256 characters', () => {
    expect(() => validateEnvironmentPlainVars({ FOO: 'x'.repeat(257) })).toThrow();
    expect(validateEnvironmentPlainVars({ FOO: 'x'.repeat(256) })).toEqual({
      FOO: 'x'.repeat(256),
    });
  });

  it('caps secret values at 8192 characters', () => {
    expect(() => validateEnvironmentSecretValue('x'.repeat(8193))).toThrow();
    expect(validateEnvironmentSecretValue('x'.repeat(8192))).toHaveLength(8192);
  });

  it.each([MASKED_SECRET_VALUE, '<unchanged>'])(
    'rejects the secret placeholder %s',
    placeholder => {
      expect(() => validateEnvironmentSecretValue(placeholder)).toThrow();
      expect(() => validateEnvironmentSecrets({ API_KEY: placeholder })).toThrow();
    }
  );

  it('caps commands at 20', () => {
    expect(() => validateEnvironmentCommands(['echo first', 'echo second'])).toThrow();
    expect(() => validateEnvironmentCommands(['x'.repeat(16_001)])).toThrow();
    expect(() => validateEnvironmentCommands([''])).toThrow();
    expect(validateEnvironmentCommands(['echo'])).toEqual(['echo']);
  });

  it('caps combined variables and secrets at 50', () => {
    expect(() => validateEnvironmentVarCount(51)).toThrow();
    expect(() => validateEnvironmentVarCount(50)).not.toThrow();
  });

  it('trims and bounds the environment name', () => {
    expect(validateEnvironmentName('  staging  ')).toBe('staging');
    expect(() => validateEnvironmentName('   ')).toThrow();
    expect(() => validateEnvironmentName('x'.repeat(101))).toThrow();
  });
});

describe('resolveEnvironmentIdentity', () => {
  it('lowercases the GitHub repository path and nulls the other identities', () => {
    expect(
      resolveEnvironmentIdentity({ platform: 'github', repoFullName: 'Acme/Widgets' })
    ).toEqual({
      repo_full_name: 'acme/widgets',
      gitlab_clone_url: null,
      bitbucket_workspace_uuid: null,
      bitbucket_repository_uuid: null,
    });
  });

  it('keeps only the GitLab clone URL', () => {
    expect(
      resolveEnvironmentIdentity({
        platform: 'gitlab',
        repoFullName: 'Group/Project',
        gitlabCloneUrl: 'https://gitlab.com/group/project.git',
        bitbucketWorkspaceUuid: '11111111-1111-4111-8111-111111111111',
      })
    ).toEqual({
      repo_full_name: 'group/project',
      gitlab_clone_url: 'https://gitlab.com/group/project.git',
      bitbucket_workspace_uuid: null,
      bitbucket_repository_uuid: null,
    });
  });

  it('requires a GitLab clone URL', () => {
    expect(() =>
      resolveEnvironmentIdentity({ platform: 'gitlab', repoFullName: 'group/project' })
    ).toThrow();
  });

  it('keeps only the lowercased Bitbucket UUID pair', () => {
    expect(
      resolveEnvironmentIdentity({
        platform: 'bitbucket',
        repoFullName: 'Team/Repo',
        bitbucketWorkspaceUuid: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA',
        bitbucketRepositoryUuid: 'BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB',
      })
    ).toEqual({
      repo_full_name: 'team/repo',
      gitlab_clone_url: null,
      bitbucket_workspace_uuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      bitbucket_repository_uuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    });
  });

  it('rejects a Bitbucket identity missing a UUID', () => {
    expect(() =>
      resolveEnvironmentIdentity({
        platform: 'bitbucket',
        repoFullName: 'team/repo',
        bitbucketWorkspaceUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      })
    ).toThrow();
  });
});

describe('environmentRepositoryKey', () => {
  it('normalizes GitHub and Bitbucket identities with platform prefixes', () => {
    expect(environmentRepositoryKey({ platform: 'github', repoFullName: '  Acme/Web ' })).toBe(
      'github:acme/web'
    );
    expect(
      environmentRepositoryKey({
        platform: 'bitbucket',
        repoFullName: 'team/repo',
        bitbucketWorkspaceUuid: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA',
        bitbucketRepositoryUuid: 'BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB',
      })
    ).toBe('bitbucket:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
    expect(environmentRepositoryKey({ platform: 'github', repoFullName: 'acme/web' })).not.toBe(
      environmentRepositoryKey({ platform: 'gitlab', repoFullName: 'acme/web' })
    );
  });

  it('uses the lowercased project path from the clone URL for GitLab keys', () => {
    expect(
      environmentRepositoryKey({
        platform: 'gitlab',
        repoFullName: 'stale/name',
        gitlabCloneUrl: 'https://gitlab.com/Group/Sub/Project.git',
      })
    ).toBe('gitlab:group/sub/project');
    expect(
      environmentRepositoryKey({
        platform: 'gitlab',
        repoFullName: 'group/sub/project',
        gitlabCloneUrl: 'https://gitlab.com/group/sub/project.git',
      })
    ).toBe('gitlab:group/sub/project');
    expect(
      environmentRepositoryKey({
        platform: 'gitlab',
        repoFullName: 'Group/Project',
        gitlabCloneUrl: 'not-a-url',
      })
    ).toBe('gitlab:group/project');
  });
});

describe('sameRepositoryIdentity', () => {
  const bitbucket = (workspaceUuid: string, repositoryUuid: string) => ({
    platform: 'bitbucket' as const,
    workspaceUuid,
    repositoryUuid,
  });

  it('compares GitHub repositories without regard to case', () => {
    const left = { platform: 'github' as const, repoFullName: 'Acme/Widgets' };
    expect(sameRepositoryIdentity(left, { ...left, repoFullName: 'acme/widgets' })).toBe(true);
    expect(sameRepositoryIdentity(left, { ...left, repoFullName: 'acme/other' })).toBe(false);
  });

  it('compares GitLab repositories by their trimmed clone URL', () => {
    const left = { platform: 'gitlab' as const, cloneUrl: 'https://gitlab.com/g/p.git' };
    expect(
      sameRepositoryIdentity(left, { ...left, cloneUrl: ' https://gitlab.com/g/p.git ' })
    ).toBe(true);
    expect(sameRepositoryIdentity(left, { ...left, cloneUrl: 'https://gitlab.com/g/q.git' })).toBe(
      false
    );
  });

  it('compares Bitbucket repositories by both UUIDs without regard to case', () => {
    const left = bitbucket(
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    );
    expect(
      sameRepositoryIdentity(
        left,
        bitbucket('AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA', 'BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB')
      )
    ).toBe(true);
    expect(
      sameRepositoryIdentity(
        left,
        bitbucket('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc')
      )
    ).toBe(false);
  });

  it('never matches repositories of different platforms', () => {
    expect(
      sameRepositoryIdentity(
        { platform: 'github', repoFullName: 'g/p' },
        { platform: 'gitlab', cloneUrl: 'g/p' }
      )
    ).toBe(false);
  });
});

describe('environmentRepositoryMembers', () => {
  const github = {
    platform: 'github' as const,
    repoFullName: 'acme/widgets',
    gitlabCloneUrl: null,
    bitbucketWorkspaceUuid: null,
    bitbucketRepositoryUuid: null,
  };
  const gitlab = {
    platform: 'gitlab' as const,
    repoFullName: 'group/project',
    gitlabCloneUrl: 'https://gitlab.com/group/project.git',
    bitbucketWorkspaceUuid: null,
    bitbucketRepositoryUuid: null,
  };
  const bitbucket = {
    platform: 'bitbucket' as const,
    repoFullName: 'team/repo',
    gitlabCloneUrl: null,
    bitbucketWorkspaceUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    bitbucketRepositoryUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  };

  it('flattens a V2 entry into a member with nulls for other platforms', () => {
    expect(
      environmentRepositoryMemberOf({ platform: 'github', repoFullName: 'acme/widgets' })
    ).toEqual(github);
    expect(
      environmentRepositoryMemberOf({
        platform: 'gitlab',
        repoFullName: 'group/project',
        gitlabCloneUrl: 'https://gitlab.com/group/project.git',
      })
    ).toEqual(gitlab);
    expect(
      environmentRepositoryMemberOf({
        platform: 'bitbucket',
        repoFullName: 'team/repo',
        bitbucketWorkspaceUuid: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA',
        bitbucketRepositoryUuid: 'BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB',
      })
    ).toEqual({
      ...bitbucket,
      bitbucketWorkspaceUuid: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA',
      bitbucketRepositoryUuid: 'BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB',
    });
  });

  it('reads V2 repositories and falls back to V1 identity columns', () => {
    expect(environmentRepositoryMembers({ repositories: [github, gitlab] })).toEqual([
      github,
      gitlab,
    ]);
    expect(environmentRepositoryMembers(github)).toEqual([github]);
    expect(environmentRepositoryMembers(bitbucket)).toEqual([bitbucket]);
  });

  it('returns a fresh five-field member for a V1 environment response', () => {
    const v1Response = {
      id: 'env-1',
      name: 'widgets',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      plainVars: [],
      commands: [],
      startCommands: [],
      configurationRevision: 1,
      sandboxAllocation: null,
      egressMode: null,
      egressAllowlist: null,
      egressRequiredHosts: [],
      isDraft: false,
      secretKeys: [],
      ...bitbucket,
    };

    const members = environmentRepositoryMembers(v1Response);

    expect(members).toEqual([bitbucket]);
    expect(members[0]).not.toBe(v1Response);
  });
});
