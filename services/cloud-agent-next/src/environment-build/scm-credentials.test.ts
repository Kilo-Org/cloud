import type { EnvironmentMemberCredentialError } from '../sandbox-control/session-credential-members.js';
import { describe, expect, it, vi } from 'vitest';
import type { EnvironmentReferenceRepository } from '@kilocode/cloud-agent-profile';
import type { Env } from '../types.js';
import {
  awsBuildOutboundContainerId,
  buildScmGrantMatchesIdentity,
  issueBuildScmGrant,
  resolveBuildScmCredential,
  buildScmGrantSchema,
} from './scm-credentials.js';
import { builderCredentialScope } from '../network-secrets/builder-scope.js';
import { BuildRepositoryUnsupportedError } from './builder-errors.js';

const member = (repoFullName: string): EnvironmentReferenceRepository => ({
  identity: { platform: 'github', repoFullName },
  repoFullName,
  leaf: repoFullName.split('/')[1]!,
});
function fixture() {
  const issue = vi.fn(async () => ({
    success: true as const,
    capability: 'kgh2.synthetic-build',
    source: 'installation' as const,
    installationId: '123',
    appType: 'standard' as const,
  }));
  const env = { GIT_TOKEN_SERVICE: { issueGitHubSessionCapability: issue } } as unknown as Pick<
    Env,
    'GIT_TOKEN_SERVICE'
  >;
  const owner = {
    environmentId: '11111111-1111-4111-8111-111111111111',
    buildId: '22222222-2222-4222-8222-222222222222',
    allocationId: '33333333-3333-4333-8333-333333333333',
    sandboxId: 'sbx-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' as const,
    userId: 'user-builder',
    orgId: 'org-builder',
  };
  return {
    issue,
    input: {
      env,
      provider: 'aws-ec2' as const,
      owner,
      outboundContainerId: awsBuildOutboundContainerId({ ...owner, provider: 'aws-ec2' }),
      members: [member('acme/one'), member('acme/two')],
      now: 1000,
      deadlineAt: 1_801_000,
    },
  };
}

describe('EC2 environment builder SCM issuance', () => {
  it('issues only workflow authority and shares a stable alias across same-provider repositories', async () => {
    const f = fixture();
    const grant = await issueBuildScmGrant(f.input);
    expect(grant).not.toHaveProperty('kilo');
    expect(grant).not.toHaveProperty('members');
    expect(grant.scm.alias).toMatch(/^kcp/);
    expect(grant.additionalRepositories?.[0].scm.alias).toBe(grant.scm.alias);
    expect(f.issue.mock.calls).toEqual(
      f.input.members.map(member => [
        {
          userId: f.input.owner.userId,
          orgId: f.input.owner.orgId,
          githubRepo: member.repoFullName,
          accessPurpose: 'workflow',
          allowUserAuthorization: false,
          outboundContainerId: grant.outboundContainerId,
        },
      ])
    );
    expect(grant.expiresAt).toBe(f.input.deadlineAt);
  });

  it('issues every repository together and keeps the launch repository first', async () => {
    const f = fixture();
    f.input.members.push(member('acme/three'));
    const issued = f.issue.getMockImplementation()!;
    let inFlight = 0;
    let peak = 0;
    f.issue.mockImplementation(async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise(resolve => setTimeout(resolve, 5));
      inFlight--;
      return issued();
    });
    const grant = await issueBuildScmGrant(f.input);
    expect(f.issue).toHaveBeenCalledTimes(3);
    expect(peak).toBe(3);
    expect(grant.repository).toMatchObject({ repo: 'acme/one' });
    expect(grant.additionalRepositories?.map(entry => entry.repository)).toMatchObject([
      { repo: 'acme/two' },
      { repo: 'acme/three' },
    ]);
  });

  it('issues the 100 repositories an environment may hold, a bounded number at a time', async () => {
    const f = fixture();
    f.input.members = Array.from({ length: 100 }, (_, index) => member(`acme/repo-${index}`));
    const issued = f.issue.getMockImplementation()!;
    let inFlight = 0;
    let peak = 0;
    f.issue.mockImplementation(async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise(resolve => setTimeout(resolve, 1));
      inFlight--;
      return issued();
    });
    const grant = await issueBuildScmGrant(f.input);
    expect(f.issue).toHaveBeenCalledTimes(100);
    expect(grant.additionalRepositories).toHaveLength(99);
    expect(peak).toBeLessThanOrEqual(8);
  });

  it('refuses more repositories than an environment may hold as final', async () => {
    const f = fixture();
    f.input.members = Array.from({ length: 101 }, (_, index) => member(`acme/repo-${index}`));
    await expect(issueBuildScmGrant(f.input)).rejects.toBeInstanceOf(
      BuildRepositoryUnsupportedError
    );
    expect(f.issue).not.toHaveBeenCalled();
  });

  it('fails the whole grant when one repository cannot be issued', async () => {
    const f = fixture();
    f.issue.mockImplementationOnce(f.issue.getMockImplementation()!);
    f.issue.mockRejectedValueOnce(new Error('synthetic issuance failure'));
    await expect(issueBuildScmGrant(f.input)).rejects.toThrow(
      'Environment repository credential is unavailable'
    );
  });

  it('reports every failed repository in environment order', async () => {
    const f = fixture();
    f.input.members = [member('acme/one'), member('acme/two'), member('acme/three')];
    const issued = f.issue.getMockImplementation()!;
    f.issue.mockImplementation(async (...args: unknown[]) => {
      const params = args[0] as { githubRepo?: string };
      if (params.githubRepo === 'acme/two') throw new Error('synthetic outage');
      if (params.githubRepo === 'acme/three') throw new Error('synthetic denial');
      return issued();
    });
    const error = await issueBuildScmGrant(f.input).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AggregateError);
    expect(
      (error as AggregateError).errors.map(
        (member: EnvironmentMemberCredentialError) => member.repoFullName
      )
    ).toEqual(['acme/two', 'acme/three']);
  });

  it('still tries every repository when the launch repository fails', async () => {
    const f = fixture();
    f.input.members = [member('acme/one'), member('acme/two'), member('acme/three')];
    const issued = f.issue.getMockImplementation()!;
    f.issue.mockImplementation(async (...args: unknown[]) => {
      const params = args[0] as { githubRepo?: string };
      if (params.githubRepo === 'acme/one') throw new Error('synthetic outage');
      if (params.githubRepo === 'acme/two') throw new Error('synthetic denial');
      return issued();
    });
    const error = await issueBuildScmGrant(f.input).catch((caught: unknown) => caught);
    expect(f.issue).toHaveBeenCalledTimes(3);
    expect(error).toBeInstanceOf(AggregateError);
    expect(
      (error as AggregateError).errors.map(
        (failure: EnvironmentMemberCredentialError) => failure.repoFullName
      )
    ).toEqual(['acme/one', 'acme/two']);
  });

  it('refuses engine substitution in persisted broker authority', async () => {
    const f = fixture();
    const grant = await issueBuildScmGrant(f.input);
    expect(buildScmGrantSchema.safeParse({ ...grant, provider: 'aws' }).success).toBe(false);
  });

  it('renews the selected member and preserves every alias', async () => {
    const f = fixture();
    const grant = await issueBuildScmGrant(f.input);
    grant.additionalRepositories![0].scm.capability!.expiresAt = 1500;
    f.issue.mockClear();
    const result = await resolveBuildScmCredential({
      env: f.input.env,
      grant,
      credential: grant.scm.alias!,
      url: 'https://api.github.com/repos/acme/two/issues',
      outboundContainerId: grant.outboundContainerId,
      now: 2000,
    });
    expect(result?.credential).toBe('kgh2.synthetic-build');
    expect(f.issue).toHaveBeenCalledOnce();
    expect(f.issue).toHaveBeenCalledWith(
      expect.objectContaining({
        githubRepo: 'acme/two',
        accessPurpose: 'workflow',
        allowUserAuthorization: false,
      })
    );
    expect(result?.grant.scm.alias).toBe(grant.scm.alias);
    expect(result?.grant.additionalRepositories?.[0].scm.alias).toBe(grant.scm.alias);
  });

  it('skips schema parsing for a grant already validated by the AWS build state reader', async () => {
    const f = fixture();
    const grant = await issueBuildScmGrant(f.input);
    f.issue.mockClear();
    const safeParse = vi.spyOn(buildScmGrantSchema, 'safeParse');
    const parse = vi.spyOn(buildScmGrantSchema, 'parse');
    try {
      const result = await resolveBuildScmCredential({
        env: f.input.env,
        grant,
        credential: grant.scm.alias!,
        url: 'https://github.com/acme/one.git',
        outboundContainerId: grant.outboundContainerId,
        now: 2000,
        grantValidated: true,
      });
      expect(result?.credential).toBe('kgh2.synthetic-build');
      expect(f.issue).not.toHaveBeenCalled();
      expect(safeParse).not.toHaveBeenCalled();
      expect(parse).not.toHaveBeenCalled();
    } finally {
      safeParse.mockRestore();
      parse.mockRestore();
    }
  });

  it('still validates renewed grants when the persisted grant was already validated', async () => {
    const f = fixture();
    const grant = await issueBuildScmGrant(f.input);
    grant.additionalRepositories![0].scm.capability!.expiresAt = 1500;
    f.issue.mockClear();
    const safeParse = vi.spyOn(buildScmGrantSchema, 'safeParse');
    const parse = vi.spyOn(buildScmGrantSchema, 'parse');
    try {
      const result = await resolveBuildScmCredential({
        env: f.input.env,
        grant,
        credential: grant.scm.alias!,
        url: 'https://api.github.com/repos/acme/two/issues',
        outboundContainerId: grant.outboundContainerId,
        now: 2000,
        grantValidated: true,
      });
      expect(result?.credential).toBe('kgh2.synthetic-build');
      expect(f.issue).toHaveBeenCalledOnce();
      expect(safeParse).not.toHaveBeenCalled();
      expect(parse).toHaveBeenCalledOnce();
    } finally {
      safeParse.mockRestore();
      parse.mockRestore();
    }
  });

  it.each(['expired', 'binding', 'alias', 'target'] as const)(
    'enforces %s authority with a validated grant',
    async change => {
      const f = fixture();
      const grant = await issueBuildScmGrant(f.input);
      f.issue.mockClear();
      let now = 2000;
      let credential = grant.scm.alias!;
      let outboundContainerId = grant.outboundContainerId;
      let url = 'https://github.com/acme/one.git';
      if (change === 'expired') now = grant.expiresAt;
      if (change === 'binding') outboundContainerId = 'other';
      if (change === 'alias') credential = grant.scm.alias!.replace('github', 'gitlab');
      if (change === 'target') url = 'http://github.com/acme/one.git';
      expect(
        await resolveBuildScmCredential({
          env: f.input.env,
          grant,
          credential,
          url,
          outboundContainerId,
          now,
          grantValidated: true,
        })
      ).toBeNull();
      expect(f.issue).not.toHaveBeenCalled();
    }
  );

  it.each(['expired', 'binding', 'alias', 'raw-token', 'workflow', 'user-fallback'])(
    'rejects %s authority before renewal',
    async change => {
      const f = fixture();
      const grant = await issueBuildScmGrant(f.input);
      f.issue.mockClear();
      let now = 2000;
      if (change === 'expired') now = grant.expiresAt;
      if (change === 'binding') grant.outboundContainerId = 'other';
      if (change === 'alias') grant.scm.alias = grant.scm.alias?.replace('github', 'gitlab');
      if (change === 'raw-token') grant.scm.nativeToken = 'synthetic-raw-token';
      if (grant.repository.type === 'github') {
        if (change === 'workflow') grant.repository.accessPurpose = 'agent';
        if (change === 'user-fallback') grant.repository.allowUserAuthorization = true;
      }
      expect(
        await resolveBuildScmCredential({
          env: f.input.env,
          grant,
          credential: grant.scm.alias!,
          url: 'https://github.com/acme/one.git',
          outboundContainerId: grant.outboundContainerId,
          now,
        })
      ).toBeNull();
      expect(f.issue).not.toHaveBeenCalled();
    }
  );

  it('rejects unsupported GitLab hosts before any issuance', async () => {
    const f = fixture();
    f.input.members.push({
      identity: { platform: 'gitlab', cloneUrl: 'https://private.example.com/team/repo.git' },
      repoFullName: 'team/repo',
      leaf: 'repo',
    });
    await expect(issueBuildScmGrant(f.input)).rejects.toThrow('supported public host');
    expect(f.issue).not.toHaveBeenCalled();
  });

  it('rejects injected session or model state in persisted build grants', async () => {
    const grant = await issueBuildScmGrant(fixture().input);
    expect(buildScmGrantSchema.safeParse({ ...grant, kilo: { token: 'synthetic' } }).success).toBe(
      false
    );
  });

  it('accepts the managed provider and refuses retired providers', async () => {
    const grant = await issueBuildScmGrant(fixture().input);
    expect(buildScmGrantSchema.safeParse(grant).success).toBe(true);
    for (const provider of ['cloudflare', 'vercel']) {
      const parsed = buildScmGrantSchema.safeParse({ ...grant, provider });
      expect(parsed.success).toBe(false);
      expect(parsed.error?.issues.some(issue => issue.path[0] === 'provider')).toBe(true);
    }
  });

  it('requires every allocation, actor, owner and outbound field to match the grant', async () => {
    const grant = await issueBuildScmGrant(fixture().input);
    expect(buildScmGrantMatchesIdentity(grant, grant)).toBe(true);
    const mismatches: Array<Partial<typeof grant>> = [
      { provider: 'cloudflare-containers' },
      { environmentId: '44444444-4444-4444-8444-444444444444' },
      { buildId: '55555555-5555-4555-8555-555555555555' },
      { allocationId: '66666666-6666-4666-8666-666666666666' },
      { sandboxId: 'sbx-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' },
      { userId: 'another-user' },
      { orgId: 'another-org' },
      { outboundContainerId: 'another-container' },
    ];
    for (const mismatch of mismatches) {
      expect(
        buildScmGrantMatchesIdentity(grant, { ...grant, ...mismatch }),
        JSON.stringify(mismatch)
      ).toBe(false);
    }
  });
});

describe('Cloudflare environment builder SCM issuance', () => {
  function cloudflare() {
    const f = fixture();
    const { owner } = f.input;
    return {
      ...f,
      input: {
        ...f.input,
        provider: 'cloudflare-containers' as const,
        owner: { ...owner, sandboxId: builderCredentialScope(owner.environmentId) },
        outboundContainerId: 'container-1',
      },
    };
  }

  it('accepts the Cloudflare managed provider and refuses retired providers', async () => {
    const grant = await issueBuildScmGrant(cloudflare().input);
    expect(grant.provider).toBe('cloudflare-containers');
    expect(buildScmGrantSchema.safeParse(grant).success).toBe(true);
    for (const provider of ['cloudflare', 'vercel']) {
      const parsed = buildScmGrantSchema.safeParse({ ...grant, provider });
      expect(parsed.success).toBe(false);
      expect(parsed.error?.issues.some(issue => issue.path[0] === 'provider')).toBe(true);
    }
  });

  it('scopes the aliases to the environment and binds them to the builder container', async () => {
    const f = cloudflare();
    const grant = await issueBuildScmGrant(f.input);
    expect(grant).toMatchObject({
      provider: 'cloudflare-containers',
      sandboxId: builderCredentialScope(f.input.owner.environmentId),
      outboundContainerId: 'container-1',
    });
    expect(f.issue).toHaveBeenCalledWith(
      expect.objectContaining({ outboundContainerId: 'container-1' })
    );
    expect(
      buildScmGrantSchema.safeParse({
        ...grant,
        sandboxId: builderCredentialScope('44444444-4444-4444-8444-444444444444'),
      }).success
    ).toBe(false);
    expect(
      buildScmGrantSchema.safeParse({ ...grant, sandboxId: f.input.owner.environmentId }).success
    ).toBe(false);
  });

  it('refuses an AWS grant that carries the environment scope', async () => {
    const f = fixture();
    const { owner } = f.input;
    // Only the alias scope is wrong: the AWS outbound identity stays valid.
    await expect(
      issueBuildScmGrant({
        ...f.input,
        owner: { ...owner, sandboxId: builderCredentialScope(owner.environmentId) },
      })
    ).rejects.toThrow();
    await expect(issueBuildScmGrant(f.input)).resolves.toMatchObject({ provider: 'aws-ec2' });
  });

  it('issues a GitLab alias for a clone URL without the .git suffix', async () => {
    const f = cloudflare();
    const gitlab = vi.fn(async () => ({
      success: true as const,
      capability: 'kgl2.synthetic-build',
      instanceOrigin: 'https://gitlab.example.com',
      instanceHost: 'gitlab.example.com',
      projectPath: 'team/repo',
      integrationId: '55555555-5555-4555-8555-555555555555',
      authType: 'oauth',
      identity: { accountId: 'account-1', accountLogin: null },
      glabIsOAuth2: true,
    }));
    const env = { GIT_TOKEN_SERVICE: { issueGitLabSessionCapability: gitlab } } as unknown as Pick<
      Env,
      'GIT_TOKEN_SERVICE'
    >;
    const grant = await issueBuildScmGrant({
      ...f.input,
      env,
      members: [
        {
          identity: { platform: 'gitlab', cloneUrl: 'https://gitlab.example.com/team/repo' },
          repoFullName: 'team/repo',
          leaf: 'repo',
        },
      ],
    });
    expect(grant.repository).toEqual({
      type: 'gitlab',
      url: 'https://gitlab.example.com/team/repo.git',
    });
    expect(grant.scm.alias).toMatch(/^kcp/);
  });

  it('refuses a GitLab clone URL that is not a repository URL as final', async () => {
    const f = cloudflare();
    await expect(
      issueBuildScmGrant({
        ...f.input,
        members: [
          {
            identity: { platform: 'gitlab', cloneUrl: 'git@gitlab.example.com:team/repo.git' },
            repoFullName: 'team/repo',
            leaf: 'repo',
          },
        ],
      })
    ).rejects.toBeInstanceOf(BuildRepositoryUnsupportedError);
    expect(f.issue).not.toHaveBeenCalled();
  });
});
