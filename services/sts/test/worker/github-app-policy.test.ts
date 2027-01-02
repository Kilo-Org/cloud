import {
  GITHUB_APP_PERMISSION_NAMES,
  GITHUB_APP_TOKEN_MAX_REPOSITORIES,
  GITHUB_REPOSITORY_NAME_MAX_LENGTH,
  GITHUB_REPOSITORY_OWNER_MAX_LENGTH,
  STS_GITHUB_APP_RELAY_INSTALLATIONS,
  type GithubAppPermissionLevel,
  type GithubAppPermissionName,
} from '@kilocode/sts-contracts';
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  GITHUB_APP_INSTALLATIONS,
  KWF_PUBLISHER_APP_PRIVATE_KEY_SECRET,
  KWF_READONLY_APP_PRIVATE_KEY_SECRET,
  MINTING_SECRET_NAMES,
} from '../../src/constants';
import { loadPolicies } from '../../src/policy/load';
import compiledPolicies from '../../src/policy/compiled.generated.json';
import {
  CI_META_JANITOR_BUNDLE_EXCEPTION,
  FORBIDDEN_GITHUB_APP_WRITE_PERMISSIONS,
  GITHUB_APP_TOKEN_GRANT,
  JobWorkflowRefSchema,
  KWF_GH_RUNNER_ALLOWED_PERMISSIONS,
  KWF_PUBLISHER_PERMISSION_CAPS,
  KWF_PUBLISHER_WRITE_PERMISSIONS,
  pinnedCiMetaJanitorPolicy,
  policyFileProblems,
  PolicySchema,
} from '../../src/policy/schema';
import { parse } from 'yaml';

const WORKFLOW = 'acme/maintainer/.github/workflows/publish.yml@refs/heads/main';

function policy(extra: string): string {
  return `
workload: ci-app-token
environments: [production]
identity:
  kind: github-oidc
  repository: acme/maintainer
  repositoryId: '900'
  repositoryOwnerId: '902'
  environment: production
  refs: [refs/heads/main]
  jobWorkflowRefs: [${WORKFLOW}]
  events: [push]
secrets: []
${extra}`;
}

function grant(fields: string): string {
  return `
dynamic:
  - grant: github-app-token
${fields}`;
}

const validFields = `    installation: kilo-maintainer
    repositories: [Kilo-Org/widgets, Kilo-Org/docs]
    permissions:
      contents: write
      pull_requests: write
      issues: read
    maxPerHour: 4`;

const validGrant = grant(validFields);

function problems(source: string): string[] {
  const parsed = PolicySchema.safeParse(parse(source));
  if (!parsed.success) throw new Error('the fixture does not parse');
  return policyFileProblems(parsed.data);
}

function schemaFails(fields: string): boolean {
  const source = fields.includes('installation:')
    ? grant(fields)
    : grant(`    installation: kilo-maintainer\n${fields}`);
  return !PolicySchema.safeParse(parse(policy(source))).success;
}

describe('github-app-token grant schema', () => {
  it('types policy permission subsets against the canonical permission names', () => {
    expectTypeOf<
      keyof typeof KWF_PUBLISHER_PERMISSION_CAPS
    >().toEqualTypeOf<GithubAppPermissionName>();
    expectTypeOf<(typeof KWF_PUBLISHER_PERMISSION_CAPS)[GithubAppPermissionName]>().toEqualTypeOf<
      GithubAppPermissionLevel | undefined
    >();
    expectTypeOf<
      (typeof KWF_PUBLISHER_WRITE_PERMISSIONS)[number]
    >().toEqualTypeOf<GithubAppPermissionName>();
    expectTypeOf<
      (typeof KWF_GH_RUNNER_ALLOWED_PERMISSIONS)[number]
    >().toEqualTypeOf<GithubAppPermissionName>();
    expectTypeOf<
      (typeof FORBIDDEN_GITHUB_APP_WRITE_PERMISSIONS)[number]
    >().toEqualTypeOf<GithubAppPermissionName>();
  });

  it('keeps policy permission subsets within GITHUB_APP_PERMISSION_NAMES', () => {
    const all = new Set<string>(GITHUB_APP_PERMISSION_NAMES);
    for (const name of [
      ...Object.keys(KWF_PUBLISHER_PERMISSION_CAPS),
      ...KWF_PUBLISHER_WRITE_PERMISSIONS,
      ...KWF_GH_RUNNER_ALLOWED_PERMISSIONS,
      ...FORBIDDEN_GITHUB_APP_WRITE_PERMISSIONS,
    ]) {
      expect(all.has(name)).toBe(true);
    }
  });

  it('bounds grant repositories by the contract count and GitHub owner/name limits', () => {
    const fields = (repositories: string[]): string => `    installation: kilo-maintainer
    repositories: [${repositories.join(', ')}]
    permissions: { contents: read }
    maxPerHour: 4`;
    const owner = 'a'.repeat(GITHUB_REPOSITORY_OWNER_MAX_LENGTH);
    const name = 'b'.repeat(GITHUB_REPOSITORY_NAME_MAX_LENGTH);
    const repositories = (count: number, repositoryName = name): string[] =>
      Array.from(
        { length: count },
        (_, index) => `${owner}/${`${index}`.padStart(repositoryName.length, repositoryName)}`
      );
    expect(schemaFails(fields(repositories(GITHUB_APP_TOKEN_MAX_REPOSITORIES)))).toBe(false);
    expect(schemaFails(fields(repositories(GITHUB_APP_TOKEN_MAX_REPOSITORIES + 1)))).toBe(true);
    expect(schemaFails(fields(repositories(1, `${name}b`)))).toBe(true);
    expect(schemaFails(fields([`${owner}a/${name}`]))).toBe(true);
  });

  it('bounds jobWorkflowRefs owner and repository names by the contract limits', () => {
    const workflow = (owner: string, repository: string): string =>
      `${owner}/${repository}/.github/workflows/publish.yml@refs/heads/main`;
    const owner = 'a'.repeat(GITHUB_REPOSITORY_OWNER_MAX_LENGTH);
    const repository = 'b'.repeat(GITHUB_REPOSITORY_NAME_MAX_LENGTH);
    expect(JobWorkflowRefSchema.safeParse(workflow(owner, repository)).success).toBe(true);
    expect(JobWorkflowRefSchema.safeParse(workflow(`${owner}a`, repository)).success).toBe(false);
    expect(JobWorkflowRefSchema.safeParse(workflow(owner, `${repository}b`)).success).toBe(false);
  });

  it('loads an explicit repository and permission list on a main-only production job', () => {
    expect(schemaFails(validFields)).toBe(false);
    expect(
      loadPolicies({ 'ci-app-token.yaml': policy(validGrant) }).get('production', 'ci-app-token')
    ).toMatchObject({
      dynamic: [
        {
          grant: GITHUB_APP_TOKEN_GRANT,
          installation: 'kilo-maintainer',
          repositories: ['Kilo-Org/widgets', 'Kilo-Org/docs'],
          permissions: { contents: 'write', pull_requests: 'write', issues: 'read' },
          maxPerHour: 4,
        },
      ],
    });
  });

  it.each([
    ['a wildcard repository', '    repositories: ["*"]\n    permissions: { contents: read }'],
    [
      'a wildcard permission',
      '    repositories: [Kilo-Org/widgets]\n    permissions: { "*": read }',
    ],
    [
      'an unknown permission',
      '    repositories: [Kilo-Org/widgets]\n    permissions: { contntz: write }',
    ],
    [
      'a permission level GitHub does not have',
      '    repositories: [Kilo-Org/widgets]\n    permissions: { contents: admin }',
    ],
    [
      'metadata write',
      '    repositories: [Kilo-Org/widgets]\n    permissions: { metadata: write }',
    ],
    ['no repository', '    repositories: []\n    permissions: { contents: read }'],
    ['no permission', '    repositories: [Kilo-Org/widgets]\n    permissions: {}'],
    [
      'an unknown installation',
      '    installation: someone-else\n    repositories: [Kilo-Org/widgets]\n    permissions: { contents: read }',
    ],
    [
      'more than the KWF read-only fleet hourly ceiling',
      '    repositories: [Kilo-Org/widgets]\n    permissions: { contents: read }\n    maxPerHour: 241',
    ],
    [
      'more than the per-run ceiling',
      '    repositories: [Kilo-Org/widgets]\n    permissions: { contents: read }\n    maxPerHour: 4\n    maxPerRun: 65',
    ],
  ])('refuses %s', (_label, fields) => {
    expect(schemaFails(fields)).toBe(true);
  });

  it('refuses more than twelve mints an hour on a GitHub job', () => {
    expect(
      problems(
        policy(
          grant(`    installation: kilo-maintainer
    repositories: [Kilo-Org/widgets]
    permissions: { contents: read }
    maxPerHour: 13`)
        )
      )
    ).toContain(
      `dynamic ${GITHUB_APP_TOKEN_GRANT}: a github-oidc policy allows at most 12 mints per hour`
    );
  });

  it('refuses a repository listed twice', () => {
    expect(
      problems(
        policy(
          grant(`    installation: kilo-maintainer
    repositories: [Kilo-Org/widgets, Kilo-Org/widgets]
    permissions: { contents: read }
    maxPerHour: 4`)
        )
      )
    ).toContain(`dynamic ${GITHUB_APP_TOKEN_GRANT}: repositories contains a duplicate`);
  });

  it('refuses repositories that differ only by case', () => {
    expect(
      problems(
        policy(
          grant(`    installation: kilo-maintainer
    repositories: [Kilo-Org/widgets, Kilo-Org/Widgets]
    permissions: { contents: read }
    maxPerHour: 4`)
        )
      )
    ).toContain(`dynamic ${GITHUB_APP_TOKEN_GRANT}: repositories contains a duplicate`);
  });

  it.each([
    'secrets',
    'members',
    'administration',
    'organization_secrets',
    'keys',
    'organization_custom_org_roles',
    'environments',
    'organization_self_hosted_runners',
    'organization_hooks',
    'repository_hooks',
  ])('refuses %s at write, which can outlive the token', name => {
    expect(
      problems(
        policy(
          grant(`    installation: kilo-maintainer
    repositories: [Kilo-Org/widgets]
    permissions: { ${name}: write }
    maxPerHour: 4`)
        )
      )
    ).toContain(
      `dynamic ${GITHUB_APP_TOKEN_GRANT}: permission ${name} at write can outlive the token`
    );
  });

  it('refuses a grant on a policy without a GitHub environment or on another ref', () => {
    const withoutEnvironment = policy(validGrant).replace('  environment: production\n', '');
    expect(problems(withoutEnvironment)).toContain(
      `a github-oidc policy with dynamic ${GITHUB_APP_TOKEN_GRANT} must bind identity.environment`
    );
    const otherRef = policy(validGrant).replace(
      'refs: [refs/heads/main]',
      'refs: [refs/heads/main, refs/heads/v2]'
    );
    expect(problems(otherRef)).toContain(
      `a github-oidc policy with dynamic ${GITHUB_APP_TOKEN_GRANT} accepts only refs/heads/main`
    );
  });

  it('refuses a repository outside the installation owner', () => {
    expect(
      problems(
        policy(
          grant(`    installation: kilo-maintainer
    repositories: [acme/widgets]
    permissions: { contents: read }
    maxPerHour: 4`)
        )
      )
    ).toContain(
      `dynamic ${GITHUB_APP_TOKEN_GRANT}: repository acme/widgets is not owned by Kilo-Org, the installation's owner`
    );
  });

  it('refuses workflow_run on a github-app-token policy in every environment', () => {
    for (const environments of ['[production]', '[development]']) {
      const withRun = policy(validGrant)
        .replace('environments: [production]', `environments: ${environments}`)
        .replace('events: [push]', 'events: [workflow_run]');
      expect(problems(withRun)).toContain(
        `a github-oidc policy with dynamic ${GITHUB_APP_TOKEN_GRANT} cannot accept workflow_run`
      );
    }
  });

  it('allows multiple github-app-token entries with disjoint repositories and refuses overlap', () => {
    const disjoint = policy(`dynamic:
  - grant: github-app-token
    installation: kilo-maintainer
    repositories: [Kilo-Org/kilocode]
    permissions:
      contents: write
      metadata: read
    maxPerHour: 6
  - grant: github-app-token
    installation: kilo-maintainer
    repositories: [Kilo-Org/cloud]
    permissions:
      metadata: read
    maxPerHour: 6`);
    expect(problems(disjoint)).toEqual([]);
    const overlapping = disjoint.replace(
      'repositories: [Kilo-Org/cloud]',
      'repositories: [kilo-org/kilocode]'
    );
    expect(problems(overlapping)).toContain(
      `dynamic ${GITHUB_APP_TOKEN_GRANT}: repository kilo-org/kilocode appears in more than one grant`
    );
  });

  it('admits workflow_run only for the pinned ci-kilo-mcp-release grant and refuses any widening or unpinned caller', () => {
    const pinnedMcp = (extra: string, identityExtra = '') => `
workload: ci-kilo-mcp-release
environments: [production]
identity:
  kind: github-oidc
  repository: Kilo-Org/cloud
  repositoryId: '1145038391'
  repositoryOwnerId: '201822503'
  environment: release-kilo-mcp
  refs: [refs/heads/main]
  requireRefProtected: true
  jobWorkflowRefs: [Kilo-Org/cloud/.github/workflows/kilo-mcp-release.yml@refs/heads/main]
${identityExtra}  events: [workflow_run, schedule, workflow_dispatch]
${extra}`;
    const callerPin =
      '  callerWorkflowRefs: [Kilo-Org/cloud/.github/workflows/deploy-production.yml@refs/heads/main]\n';
    const exactGrant = `dynamic:
  - grant: github-app-token
    installation: kilo-maintainer
    repositories: [Kilo-Org/cloud]
    permissions:
      contents: write
      pull_requests: write
      workflows: write
    maxPerHour: 6
    maxPerRun: 4`;
    expect(problems(pinnedMcp(`secrets: []\n${exactGrant}`, callerPin))).toEqual([]);
    // Missing requireRefProtected is refused.
    expect(
      problems(
        pinnedMcp(`secrets: []\n${exactGrant}`, callerPin).replace(
          '  requireRefProtected: true\n',
          ''
        )
      )
    ).toContain(
      `a github-oidc policy with dynamic ${GITHUB_APP_TOKEN_GRANT} cannot accept workflow_run`
    );
    expect(
      problems(pinnedMcp(`secrets: [KILOCODE_MAINTAINER_APP_KEY]\n${exactGrant}`, callerPin))
    ).toContain(
      `a github-oidc policy with dynamic ${GITHUB_APP_TOKEN_GRANT} cannot accept workflow_run`
    );
    // Missing callerWorkflowRefs or a different caller workflow is refused.
    expect(problems(pinnedMcp(`secrets: []\n${exactGrant}`))).toContain(
      `a github-oidc policy with dynamic ${GITHUB_APP_TOKEN_GRANT} cannot accept workflow_run`
    );
    expect(
      problems(
        pinnedMcp(
          `secrets: []\n${exactGrant}`,
          '  callerWorkflowRefs: [Kilo-Org/cloud/.github/workflows/ci.yml@refs/heads/main]\n'
        )
      )
    ).toContain(
      `a github-oidc policy with dynamic ${GITHUB_APP_TOKEN_GRANT} cannot accept workflow_run`
    );
    expect(
      problems(
        pinnedMcp(
          `secrets: []\n${exactGrant.replace('repositories: [Kilo-Org/cloud]', 'repositories: [Kilo-Org/cloud, Kilo-Org/kilocode]')}`,
          callerPin
        )
      )
    ).toContain(
      `a github-oidc policy with dynamic ${GITHUB_APP_TOKEN_GRANT} cannot accept workflow_run`
    );
    expect(
      problems(
        pinnedMcp(
          `secrets: []\n${exactGrant.replace('workflows: write', 'workflows: write\n      issues: write')}`,
          callerPin
        )
      )
    ).toContain(
      `a github-oidc policy with dynamic ${GITHUB_APP_TOKEN_GRANT} cannot accept workflow_run`
    );
  });

  type RawJanitorDocument = {
    workload: string;
    environments: string[];
    identity: {
      kind: string;
      repository: string;
      repositoryId: string;
      repositoryOwnerId: string;
      environment: string;
      refs?: string[];
      requireRefProtected?: boolean;
      jobWorkflowRefs: string[];
      events: string[];
    };
    secrets: string[];
    dynamic?: Array<{
      grant: string;
      installation: string;
      repositories: string[];
      permissions: Record<string, string>;
      maxPerHour: number;
    }>;
  };

  const compiledJanitor = () =>
    structuredClone(
      compiledPolicies['ci-meta-janitor-approve.yaml'] as unknown as RawJanitorDocument
    );

  it('pins the compiled ci-meta-janitor-approve declaration to its narrow exception', () => {
    const document = PolicySchema.parse(compiledPolicies['ci-meta-janitor-approve.yaml']);
    expect(policyFileProblems(document)).toEqual([]);
    const pin = CI_META_JANITOR_BUNDLE_EXCEPTION[0];
    expect(pin).toEqual({
      workload: 'ci-meta-janitor-approve',
      repository: 'Kilo-Org/cloud',
      repositoryId: '1145038391',
      repositoryOwnerId: '201822503',
      environment: 'meta-janitor-approve',
      refs: ['refs/heads/main'],
      jobWorkflowRefs: [
        'Kilo-Org/cloud/.github/workflows/meta-janitor-approve.yml@refs/heads/main',
      ],
      events: ['issue_comment'],
      environments: ['production'],
      secrets: [],
      githubAppToken: {
        installation: 'kilo-maintainer',
        repositories: ['Kilo-Org/cloud'],
        permissions: { pull_requests: 'write' },
        maxPerHour: 12,
      },
    });
    expect(pin).not.toHaveProperty('requireRefProtected');
  });

  const widenedJanitorCases: ReadonlyArray<[string, (document: RawJanitorDocument) => void]> = [
    [
      'an added secret',
      document => {
        document.secrets.push('KILOCODE_MAINTAINER_APP_KEY');
      },
    ],
    [
      'an added event',
      document => {
        document.identity.events.push('workflow_run');
      },
    ],
    [
      'an added repository',
      document => {
        const grant = document.dynamic?.[0];
        if (grant === undefined) throw new Error('missing dynamic grant');
        grant.repositories.push('Kilo-Org/kilocode');
      },
    ],
    [
      'a wider permission',
      document => {
        const grant = document.dynamic?.[0];
        if (grant === undefined) throw new Error('missing dynamic grant');
        grant.permissions.contents = 'write';
      },
    ],
    [
      'a higher hourly cap',
      document => {
        const grant = document.dynamic?.[0];
        if (grant === undefined) throw new Error('missing dynamic grant');
        grant.maxPerHour = 13;
      },
    ],
  ];

  it.each(widenedJanitorCases)(
    'rejects a compiled declaration widened with %s',
    (_label, mutate) => {
      const document = compiledJanitor();
      mutate(document);
      expect(() => pinnedCiMetaJanitorPolicy(document)).toThrow(
        'compiled ci-meta-janitor-approve policy must match its narrow pinned exception'
      );
    }
  );

  it('applies schema defaults when deriving the ci-meta-janitor-approve pin', () => {
    const document = compiledJanitor();
    delete document.identity.refs;
    const pin = pinnedCiMetaJanitorPolicy(document);
    expect(pin.refs).toEqual(['refs/heads/main']);
  });

  it('fails clearly when the compiled ci-meta-janitor-approve declaration has no dynamic grant', () => {
    const document = compiledJanitor();
    delete document.dynamic;
    expect(() => pinnedCiMetaJanitorPolicy(document)).toThrow(
      'compiled ci-meta-janitor-approve policy must declare a github-oidc identity with an environment and one github-app-token grant'
    );
  });

  it('admits issue_comment only for the pinned ci-meta-janitor-approve grant and refuses any widening', () => {
    const pinnedJanitor = (extra: string) => `
workload: ci-meta-janitor-approve
environments: [production]
identity:
  kind: github-oidc
  repository: Kilo-Org/cloud
  repositoryId: '1145038391'
  repositoryOwnerId: '201822503'
  environment: meta-janitor-approve
  refs: [refs/heads/main]
  jobWorkflowRefs: [Kilo-Org/cloud/.github/workflows/meta-janitor-approve.yml@refs/heads/main]
  events: [issue_comment]
${extra}`;
    const exactGrant = `dynamic:
  - grant: github-app-token
    installation: kilo-maintainer
    repositories: [Kilo-Org/cloud]
    permissions:
      pull_requests: write
    maxPerHour: 12`;
    expect(problems(pinnedJanitor(`secrets: []\n${exactGrant}`))).toEqual([]);
    expect(
      problems(pinnedJanitor(`secrets: [KILOCODE_MAINTAINER_APP_KEY]\n${exactGrant}`))
    ).toContain(
      'a github-oidc policy accepts issue_comment only as the pinned meta-janitor approval policy'
    );
    expect(
      problems(
        pinnedJanitor(
          `secrets: []\n${exactGrant.replace('pull_requests: write', 'pull_requests: write\n      contents: write')}`
        )
      )
    ).toContain(
      'a github-oidc policy accepts issue_comment only as the pinned meta-janitor approval policy'
    );
  });

  it('refuses the grant on any other identity kind', () => {
    const worker = `
workload: worker
environments: [production]
identity:
  kind: worker-binding
secrets: []
dynamic:
  - grant: github-app-token
    installation: kilo-maintainer
    repositories: [Kilo-Org/widgets]
    permissions: { contents: read }
    maxPerHour: 4
`;
    expect(problems(worker)).toContain(
      `dynamic ${GITHUB_APP_TOKEN_GRANT} is only for a github-oidc, vercel-oidc, or gcp-oidc policy`
    );
  });

  it('allows read-only production github-app-token grants on gcp-oidc and refuses write, maxPerRun, or non-production', () => {
    const gcpPolicy = (environments: string, grantExtra: string, permissions: string) => `
workload: kwf-scanner
environments: ${environments}
identity:
  kind: gcp-oidc
  serviceAccountEmail: kwf-scanner@kilocode.iam.gserviceaccount.com
  subject: '106644449633204944029'
secrets: []
dynamic:
  - grant: github-app-token
    installation: kilo-maintainer
    repositories: [Kilo-Org/cloud, Kilo-Org/bouncer]
    permissions:
${permissions}
    maxPerHour: 30
${grantExtra}`;

    expect(
      problems(gcpPolicy('[production]', '', '      contents: read\n      pull_requests: read'))
    ).toEqual([]);
    expect(problems(gcpPolicy('[production]', '', '      contents: write'))).toContain(
      `dynamic ${GITHUB_APP_TOKEN_GRANT}: a gcp-oidc policy holds contents at read only`
    );
    expect(
      problems(gcpPolicy('[production]', '    maxPerRun: 4', '      contents: read'))
    ).toContain(
      `dynamic ${GITHUB_APP_TOKEN_GRANT}: a gcp-oidc policy names no run, so it cannot set maxPerRun`
    );
    expect(problems(gcpPolicy('[development, production]', '', '      contents: read'))).toContain(
      `dynamic ${GITHUB_APP_TOKEN_GRANT}: a gcp-oidc policy is served in production only`
    );
  });
});

describe('github-app-token grants of a Vercel policy', () => {
  const vercelPolicy = (grants: string) => `
workload: web
environments: [production]
identity:
  kind: vercel-oidc
  teamSlug: acme
  teamId: team_Acme1
  projectId: prj_Web1
  projectName: acme-web
  environments: [production]
secrets: []
${grants}`;

  const productionGrant = (fields: string) =>
    vercelPolicy(`environmentGrants:
  production:
    dynamic:
      - grant: github-app-token
        installation: kilo-maintainer
        repositories: [Kilo-Org/widgets]
${fields}`);

  it('loads a read-only grant in the production target alone', () => {
    const source = productionGrant(`        permissions:
          members: read
          pull_requests: read
        maxPerHour: 60`);
    expect(problems(source)).toEqual([]);
    const index = loadPolicies({ 'web.yaml': source });
    expect(index.get('production', 'web')?.dynamic).toEqual([
      {
        grant: GITHUB_APP_TOKEN_GRANT,
        installation: 'kilo-maintainer',
        repositories: ['Kilo-Org/widgets'],
        permissions: { members: 'read', pull_requests: 'read' },
        maxPerHour: 60,
      },
    ]);
    // A development STS serves no Vercel policy at all.
    expect(index.get('development', 'web')).toBeNull();
  });

  it.each(['pull_requests', 'members', 'contents'])(
    'refuses %s at write, which a Vercel policy never holds',
    name => {
      expect(
        problems(
          productionGrant(`        permissions: { ${name}: write }
        maxPerHour: 4`)
        )
      ).toContain(
        `production: dynamic ${GITHUB_APP_TOKEN_GRANT}: a vercel-oidc policy holds ${name} at read only`
      );
    }
  );

  it('refuses a run limit on a caller that names no run', () => {
    expect(
      problems(
        productionGrant(`        permissions: { pull_requests: read }
        maxPerHour: 4
        maxPerRun: 4`)
      )
    ).toContain(
      `production: dynamic ${GITHUB_APP_TOKEN_GRANT}: a vercel-oidc policy names no run, so it cannot set maxPerRun`
    );
  });

  it('refuses any dynamic grant but github-app-token in an environment grant', () => {
    expect(() =>
      loadPolicies({
        'web.yaml': vercelPolicy(`environmentGrants:
  production:
    dynamic:
      - grant: cloudflare-deploy
        permissionSet: deploy-web
        permissionGroups:
          - { id: e086da7e2179491d91ee5f35b3ca210a, name: Workers Scripts Write, scope: account }
        maxActive: 1
        maxPerHour: 1`),
      })
    ).toThrow(/environmentGrants/);
  });

  it('refuses the grant outside the production target', () => {
    expect(
      problems(
        vercelPolicy(`dynamic:
  - grant: github-app-token
    installation: kilo-maintainer
    repositories: [Kilo-Org/widgets]
    permissions: { pull_requests: read }
    maxPerHour: 4`)
      )
    ).toContain(
      `a vercel-oidc policy grants dynamic ${GITHUB_APP_TOKEN_GRANT} only in environmentGrants.production`
    );
    expect(
      problems(
        vercelPolicy(`environmentGrants:
  development:
    dynamic:
      - grant: github-app-token
        installation: kilo-maintainer
        repositories: [Kilo-Org/widgets]
        permissions: { pull_requests: read }
        maxPerHour: 4`)
      )
    ).toContain('environmentGrants.development names an environment the policy does not list');
  });
});

describe('caller workflow pins', () => {
  const pinned = (callers: string) => `
workload: ci-app-token
environments: [production]
identity:
  kind: github-oidc
  repository: acme/maintainer
  repositoryId: '900'
  repositoryOwnerId: '902'
  environment: production
  refs: [refs/heads/main]
  jobWorkflowRefs: [${WORKFLOW}]
  callerWorkflowRefs: ${callers}
  events: [push]
secrets: []
`;

  it('loads a caller pin and includes it in the policy identity', () => {
    const source = pinned('[acme/maintainer/.github/workflows/deploy.yml@refs/heads/main]');
    const index = loadPolicies({ 'ci-app-token.yaml': source });
    expect(index.get('production', 'ci-app-token')?.identity).toMatchObject({
      callerWorkflowRefs: ['acme/maintainer/.github/workflows/deploy.yml@refs/heads/main'],
    });
    expect(index.snapshot('production')[0]?.identity).toContain(
      '|caller-workflows:acme/maintainer/.github/workflows/deploy.yml@refs/heads/main'
    );
  });

  it.each([
    [
      '[acme/maintainer/.github/workflows/deploy.yml@refs/heads/main, acme/maintainer/.github/workflows/deploy.yml@refs/heads/main]',
      'identity.callerWorkflowRefs contains a duplicate',
    ],
    [
      '[acme/other/.github/workflows/deploy.yml@refs/heads/main]',
      'caller workflow acme/other/.github/workflows/deploy.yml@refs/heads/main is not a workflow file of acme/maintainer',
    ],
    [
      '[acme/maintainer/.github/workflows/deploy.yml@refs/heads/v2]',
      'caller workflow acme/maintainer/.github/workflows/deploy.yml@refs/heads/v2 runs on a ref that identity.refs does not list',
    ],
  ])('refuses %s', (callers, message) => {
    expect(problems(pinned(callers))).toContain(message);
  });

  it('refuses a pin combined with directWorkflow', () => {
    const source = pinned('[acme/maintainer/.github/workflows/deploy.yml@refs/heads/main]').replace(
      '  callerWorkflowRefs:',
      '  directWorkflow: true\n  callerWorkflowRefs:'
    );
    expect(problems(source)).toContain(
      'identity.callerWorkflowRefs cannot be combined with repoContextRef or directWorkflow'
    );
  });

  it('refuses a wildcard caller', () => {
    expect(
      PolicySchema.safeParse(
        parse(pinned('[acme/maintainer/.github/workflows/*.yml@refs/heads/main]'))
      ).success
    ).toBe(false);
  });

  it('pins kwf-readonly to its own client id, installation, slug and minting-only key', () => {
    expect(GITHUB_APP_INSTALLATIONS['kwf-readonly']).toEqual({
      clientId: 'Iv23liMlEYSrUC604QEa',
      owner: 'Kilo-Org',
      slug: 'kilo-kwf-readonly',
      privateKeySecret: 'KWF_READONLY_APP_PRIVATE_KEY',
    });
    expect(STS_GITHUB_APP_RELAY_INSTALLATIONS['kwf-readonly']).toEqual({
      owner: 'Kilo-Org',
      appSlug: 'kilo-kwf-readonly',
      appId: 6204657,
      clientId: 'Iv23liMlEYSrUC604QEa',
      installationId: 192631215,
    });
    expect(KWF_READONLY_APP_PRIVATE_KEY_SECRET).toBe('KWF_READONLY_APP_PRIVATE_KEY');
    expect(MINTING_SECRET_NAMES).toContain('KWF_READONLY_APP_PRIVATE_KEY');
  });

  it('pins kwf-publisher to its own client id, installation, slug and minting-only key', () => {
    expect(GITHUB_APP_INSTALLATIONS['kwf-publisher']).toEqual({
      clientId: 'Iv23lijtA0k2aHGkvemj',
      owner: 'Kilo-Org',
      slug: 'kilo-kwf-publisher',
      privateKeySecret: 'KWF_PUBLISHER_APP_PRIVATE_KEY',
    });
    expect(STS_GITHUB_APP_RELAY_INSTALLATIONS['kwf-publisher']).toEqual({
      owner: 'Kilo-Org',
      appSlug: 'kilo-kwf-publisher',
      appId: 6230287,
      clientId: 'Iv23lijtA0k2aHGkvemj',
      installationId: 193195957,
    });
    expect(KWF_PUBLISHER_APP_PRIVATE_KEY_SECRET).toBe('KWF_PUBLISHER_APP_PRIVATE_KEY');
    expect(MINTING_SECRET_NAMES).toContain('KWF_PUBLISHER_APP_PRIVATE_KEY');
  });

  it('pins kilo-release-committer to its own client id, installation, slug and minting-only key', () => {
    expect(GITHUB_APP_INSTALLATIONS['kilo-release-committer']).toEqual({
      clientId: 'Iv23liEsn5Oiy5Tcg4uJ',
      owner: 'Kilo-Org',
      slug: 'kilo-release-committer',
      privateKeySecret: 'KILOCODE_RELEASE_COMMITTER_APP_PRIVATE_KEY',
    });
    expect(STS_GITHUB_APP_RELAY_INSTALLATIONS['kilo-release-committer']).toEqual({
      owner: 'Kilo-Org',
      appSlug: 'kilo-release-committer',
      appId: 6233487,
      clientId: 'Iv23liEsn5Oiy5Tcg4uJ',
      installationId: 193273155,
    });
    expect(MINTING_SECRET_NAMES).toContain('KILOCODE_RELEASE_COMMITTER_APP_PRIVATE_KEY');
  });

  it('admits kilo-release-committer only for ci-kilocode-release-push on Kilo-Org/kilocode with contents only', () => {
    const releasePushPolicy = (
      workload: string,
      environment: string,
      repositories: string,
      permissions: string
    ) => `
workload: ${workload}
environments: [production]
identity:
  kind: github-oidc
  repository: Kilo-Org/kilocode
  repositoryId: '946087422'
  repositoryOwnerId: '201822503'
  legacySubject: true
  environment: ${environment}
  requireRefProtected: true
  jobWorkflowRefs:
    - Kilo-Org/kilocode/.github/workflows/publish.yml@refs/heads/main
  events:
    - workflow_dispatch
secrets: []
dynamic:
  - grant: github-app-token
    installation: kilo-release-committer
    repositories: ${repositories}
    permissions:
${permissions}
    maxPerHour: 6
    maxPerRun: 2
`;
    expect(
      problems(
        releasePushPolicy(
          'ci-kilocode-release-push',
          'release-commit-push',
          '[Kilo-Org/kilocode]',
          '      contents: write'
        )
      )
    ).toEqual([]);
    expect(
      problems(
        releasePushPolicy(
          'ci-kilocode-release',
          'release-keys',
          '[Kilo-Org/kilocode]',
          '      contents: write'
        )
      )
    ).toContain(
      `dynamic ${GITHUB_APP_TOKEN_GRANT}: kilo-release-committer is only for the ci-kilocode-release-push github-oidc workload`
    );
    expect(
      problems(
        releasePushPolicy(
          'ci-kilocode-release-push',
          'release-commit-push',
          '[Kilo-Org/kilocode, Kilo-Org/homebrew-tap]',
          '      contents: write'
        )
      )
    ).toContain(
      `dynamic ${GITHUB_APP_TOKEN_GRANT}: kilo-release-committer is limited to Kilo-Org/kilocode`
    );
    expect(
      problems(
        releasePushPolicy(
          'ci-kilocode-release-push',
          'release-commit-push',
          '[Kilo-Org/kilocode]',
          '      contents: write\n      pull_requests: write'
        )
      )
    ).toContain(
      `dynamic ${GITHUB_APP_TOKEN_GRANT}: kilo-release-committer holds pull_requests at no access only`
    );
    // jobWorkflowEvents overrides events at verification time, so the pin must refuse it too.
    expect(
      problems(
        releasePushPolicy(
          'ci-kilocode-release-push',
          'release-commit-push',
          '[Kilo-Org/kilocode]',
          '      contents: write'
        ).replace(
          '  events:\n    - workflow_dispatch',
          '  events:\n    - workflow_dispatch\n  jobWorkflowEvents:\n    Kilo-Org/kilocode/.github/workflows/publish.yml@refs/heads/main: [push]'
        )
      )
    ).toContain(
      `dynamic ${GITHUB_APP_TOKEN_GRANT}: kilo-release-committer is only for the ci-kilocode-release-push github-oidc workload`
    );
  });

  it('reserves checks write for the isolated production publisher on cloud', () => {
    const source = compiledPolicies['kwf-publisher.yaml'];
    const checks = source.dynamic.find(entry => entry.permissions.checks === 'write');
    if (!checks) throw new Error('missing checks grant');
    const isolated = { ...source, dynamic: [checks] };
    expect(policyFileProblems(PolicySchema.parse(isolated))).toEqual([]);
    const denial = `dynamic ${GITHUB_APP_TOKEN_GRANT}: checks write requires the isolated production publisher grant on Kilo-Org/cloud`;
    for (const change of [
      { repositories: ['Kilo-Org/kilocode'] },
      { repositories: ['Kilo-Org/kilo-workflow'] },
      { repositories: ['Kilo-Org/cloud', 'Kilo-Org/bouncer'] },
      { installation: 'kwf-readonly' },
      ...['contents', 'workflows', 'pull_requests'].map(name => ({
        permissions: { checks: 'write', [name]: 'write' },
      })),
      { permissions: { checks: 'write', contents: 'read' } },
    ]) {
      const document = { ...source, dynamic: [{ ...checks, ...change }] };
      expect(policyFileProblems(PolicySchema.parse(document)), JSON.stringify(change)).toContain(
        denial
      );
    }
    for (const change of [
      { workload: 'kwf-fixer' },
      { identity: { ...source.identity, subject: '105242345012212103848' } },
      {
        identity: {
          ...source.identity,
          serviceAccountEmail: 'kwf-fixer@kilocode.iam.gserviceaccount.com',
        },
      },
      { environments: ['production', 'development'] },
    ]) {
      expect(policyFileProblems(PolicySchema.parse({ ...isolated, ...change }))).toContain(denial);
    }
    expect(
      problems(policy(grant(validFields.replace('contents: write', 'checks: write'))))
    ).toContain(denial);
    expect(
      policyFileProblems(PolicySchema.parse({ ...source, dynamic: [checks, checks] }))
    ).toContain('dynamic lists the publisher checks grant twice');
    const readonly = {
      ...checks,
      installation: 'kwf-readonly',
      permissions: { contents: 'read' },
      maxPerHour: 30,
    };
    for (const dynamic of [
      [checks, readonly],
      [readonly, checks],
    ]) {
      expect(policyFileProblems(PolicySchema.parse({ ...source, dynamic }))).toContain(
        `dynamic ${GITHUB_APP_TOKEN_GRANT}: repository Kilo-Org/cloud appears in more than one grant`
      );
    }
  });

  it('admits kwf-publisher writes only for the kwf-publisher GCP workload and refuses forbidden permissions and the minting key', () => {
    const publisherPolicy = (
      workload: string,
      installation: string,
      permissions: string,
      secrets: string,
      serviceAccountEmail = `${workload}@kilocode.iam.gserviceaccount.com`,
      subject = '105242345012212103847'
    ) => `
workload: ${workload}
environments: [production]
identity:
  kind: gcp-oidc
  serviceAccountEmail: ${serviceAccountEmail}
  subject: '${subject}'
secrets: ${secrets}
dynamic:
  - grant: github-app-token
    installation: ${installation}
    repositories: [Kilo-Org/cloud]
    permissions:
${permissions}
    maxPerHour: 30
`;
    const publisherPermissions = `      contents: write
      pull_requests: write
      issues: write
      workflows: write
      checks: read
      statuses: read`;
    expect(
      problems(publisherPolicy('kwf-publisher', 'kwf-publisher', publisherPermissions, '[]'))
    ).toEqual([]);
    // The same write grant on kwf-readonly, or kwf-publisher for another workload, is refused.
    const readonlyProblems = problems(
      publisherPolicy('kwf-publisher', 'kwf-readonly', publisherPermissions, '[]')
    );
    expect(readonlyProblems).toContain(
      `dynamic ${GITHUB_APP_TOKEN_GRANT}: a gcp-oidc policy holds contents at read only`
    );
    expect(readonlyProblems).toContain(
      `dynamic ${GITHUB_APP_TOKEN_GRANT}: a gcp-oidc policy holds workflows at read only`
    );
    // workflows: write is refused for kwf-publisher outside cloud and bouncer (e.g. kilocode).
    const kilocodeWorkflowsPolicy = publisherPolicy(
      'kwf-publisher',
      'kwf-publisher',
      publisherPermissions,
      '[]'
    ).replace('repositories: [Kilo-Org/cloud]', 'repositories: [Kilo-Org/kilocode]');
    expect(problems(kilocodeWorkflowsPolicy)).toContain(
      `dynamic ${GITHUB_APP_TOKEN_GRANT}: kwf-publisher holds workflows at write only on Kilo-Org/cloud, Kilo-Org/bouncer`
    );
    expect(
      problems(publisherPolicy('kwf-fixer', 'kwf-publisher', publisherPermissions, '[]'))
    ).toContain(
      `dynamic ${GITHUB_APP_TOKEN_GRANT}: kwf-publisher is only for the kwf-publisher gcp-oidc or ci-kwf-deps-bump/ci-kwf-warm-image-bake github-oidc workloads`
    );
    // A workload merely named kwf-publisher under another GCP identity is refused too: the
    // exact service account and subject are pinned.
    for (const [serviceAccountEmail, subject] of [
      ['other-publisher@kilocode.iam.gserviceaccount.com', '105242345012212103847'],
      ['kwf-publisher@kilocode.iam.gserviceaccount.com', '102614159542622075779'],
    ] as const) {
      expect(
        problems(
          publisherPolicy(
            'kwf-publisher',
            'kwf-publisher',
            publisherPermissions,
            '[]',
            serviceAccountEmail,
            subject
          )
        ),
        `${serviceAccountEmail}/${subject}`
      ).toContain(
        `dynamic ${GITHUB_APP_TOKEN_GRANT}: kwf-publisher is only for the kwf-publisher gcp-oidc or ci-kwf-deps-bump/ci-kwf-warm-image-bake github-oidc workloads`
      );
    }
    for (const [name, cap] of [
      ['actions', 'no access'],
      ['administration', 'no access'],
      ['statuses', 'read'],
    ] as const) {
      expect(
        problems(publisherPolicy('kwf-publisher', 'kwf-publisher', `      ${name}: write`, '[]')),
        name
      ).toContain(`dynamic ${GITHUB_APP_TOKEN_GRANT}: kwf-publisher holds ${name} at ${cap} only`);
    }
    expect(
      problems(
        publisherPolicy('kwf-publisher', 'kwf-publisher', `      administration: write`, '[]')
      )
    ).toContain(
      `dynamic ${GITHUB_APP_TOKEN_GRANT}: permission administration at write can outlive the token`
    );
    expect(
      problems(
        publisherPolicy(
          'kwf-publisher',
          'kwf-publisher',
          publisherPermissions,
          '[KWF_PUBLISHER_APP_PRIVATE_KEY]'
        )
      )
    ).toContain(
      'secret KWF_PUBLISHER_APP_PRIVATE_KEY is a minting credential (/ci/minting); no policy may be granted it'
    );
  });

  it('admits kwf-publisher for pinned GitHub publishing workflows and refuses widening', () => {
    const depsPolicy = (
      workload = 'ci-kwf-deps-bump',
      environment = 'kwf-deps-bump',
      repositories = '[Kilo-Org/kilo-workflow]',
      permissions = '      contents: write\n      pull_requests: write',
      maxPerHour = 4,
      events = '[schedule, workflow_dispatch]'
    ) => `
workload: ${workload}
environments: [production]
identity:
  kind: github-oidc
  repository: Kilo-Org/kilo-workflow
  repositoryId: '1318016543'
  repositoryOwnerId: '201822503'
  environment: ${environment}
  refs: [refs/heads/main]
  requireRefProtected: true
  jobWorkflowRefs: [Kilo-Org/kilo-workflow/.github/workflows/weekly-deps-bump.yml@refs/heads/main]
  directWorkflow: true
  events: ${events}
secrets: []
dynamic:
  - grant: github-app-token
    installation: kwf-publisher
    repositories: ${repositories}
    permissions:
${permissions}
    maxPerHour: ${String(maxPerHour)}
`;
    const bakePolicy = depsPolicy('ci-kwf-warm-image-bake', 'kwf-warm-image-bake')
      .replace('weekly-deps-bump.yml', 'bake-warm-runner-image.yml')
      .replace('schedule', 'workflow_run');
    expect(problems(bakePolicy)).toEqual([]);
    expect(problems(depsPolicy())).toEqual([]);
    expect(
      loadPolicies({ 'ci-kwf-deps-bump.yaml': depsPolicy() }).get('production', 'ci-kwf-deps-bump')
    ).toMatchObject({
      workload: 'ci-kwf-deps-bump',
      dynamic: [
        {
          grant: GITHUB_APP_TOKEN_GRANT,
          installation: 'kwf-publisher',
          repositories: ['Kilo-Org/kilo-workflow'],
          permissions: { contents: 'write', pull_requests: 'write' },
          maxPerHour: 4,
        },
      ],
    });
    const kwfPublisherOnly = `dynamic ${GITHUB_APP_TOKEN_GRANT}: kwf-publisher is only for the kwf-publisher gcp-oidc or ci-kwf-deps-bump/ci-kwf-warm-image-bake github-oidc workloads`;
    for (const [from, to] of [
      ['environment: kwf-warm-image-bake', 'environment: kwf-deps-bump'],
      ['repository: Kilo-Org/kilo-workflow', 'repository: Kilo-Org/cloud'],
      ['bake-warm-runner-image.yml', 'weekly-deps-bump.yml'],
      ['workflow_run', 'schedule'],
      ['  directWorkflow: true\n', ''],
      ['pull_requests: write', 'pull_requests: read'],
      ['maxPerHour: 4', 'maxPerHour: 5'],
      ['workflow_run, workflow_dispatch', 'workflow_dispatch'],
    ] as const) {
      expect(problems(bakePolicy.replace(from, to)), from).toContain(kwfPublisherOnly);
    }
    expect(problems(bakePolicy.replace('[Kilo-Org/kilo-workflow]', '[Kilo-Org/cloud]'))).toContain(
      kwfPublisherOnly
    );
    expect(problems(bakePolicy.replace('  requireRefProtected: true\n', ''))).toContain(
      kwfPublisherOnly
    );
    expect(
      problems(
        bakePolicy.replace(
          '  directWorkflow: true\n',
          '  directWorkflow: true\n  callerWorkflowRefs: [Kilo-Org/kilo-workflow/.github/workflows/bake-warm-runner-image.yml@refs/heads/main]\n'
        )
      )
    ).toContain(kwfPublisherOnly);
    expect(problems(bakePolicy.replace('pull_requests: write', 'issues: write'))).toContain(
      kwfPublisherOnly
    );
    expect(problems(depsPolicy('ci-other'))).toContain(kwfPublisherOnly);
    expect(problems(depsPolicy().replace('  requireRefProtected: true\n', ''))).toContain(
      kwfPublisherOnly
    );
    for (const [label, mutated] of [
      [
        'events outside the allowed set',
        depsPolicy(
          'ci-kwf-deps-bump',
          'kwf-deps-bump',
          '[Kilo-Org/kilo-workflow]',
          '      contents: write\n      pull_requests: write',
          4,
          '[push]'
        ),
      ],
      ['wrong environment', depsPolicy('ci-kwf-deps-bump', 'kwf-deps-bump-other')],
      [
        'wrong repositoryId',
        depsPolicy().replace("repositoryId: '1318016543'", "repositoryId: '999'"),
      ],
      ['wrong jobWorkflowRefs', depsPolicy().replace('weekly-deps-bump.yml', 'other.yml')],
    ] as const) {
      expect(problems(mutated), label).toContain(kwfPublisherOnly);
    }
    expect(problems(depsPolicy('ci-kwf-deps-bump', 'kwf-deps-bump', '[Kilo-Org/cloud]'))).toContain(
      `dynamic ${GITHUB_APP_TOKEN_GRANT}: ci-kwf-deps-bump is limited to Kilo-Org/kilo-workflow`
    );
    for (const name of ['workflows', 'issues']) {
      expect(
        problems(
          depsPolicy(
            'ci-kwf-deps-bump',
            'kwf-deps-bump',
            '[Kilo-Org/kilo-workflow]',
            `      contents: write\n      pull_requests: write\n      ${name}: write`
          )
        ),
        name
      ).toContain(
        `dynamic ${GITHUB_APP_TOKEN_GRANT}: ci-kwf-deps-bump holds ${name} at no access only`
      );
    }
    expect(
      problems(
        depsPolicy(
          'ci-kwf-deps-bump',
          'kwf-deps-bump',
          '[Kilo-Org/kilo-workflow]',
          '      contents: write\n      pull_requests: write',
          5
        )
      )
    ).toContain(
      `dynamic ${GITHUB_APP_TOKEN_GRANT}: ci-kwf-deps-bump allows at most 4 mints per hour`
    );
    expect(
      problems(depsPolicy().replace('    maxPerHour: 4', '    maxPerHour: 4\n    maxPerRun: 2'))
    ).toContain(`dynamic ${GITHUB_APP_TOKEN_GRANT}: ci-kwf-deps-bump must not set maxPerRun`);
  });

  it('admits checks and statuses read on kwf-readonly for a GCP workload and refuses writes and the minting key as a bundle secret', () => {
    const kwfPolicy = (installation: string, permissions: string, secrets: string) => `
workload: kwf-fixer
environments: [production]
identity:
  kind: gcp-oidc
  serviceAccountEmail: kwf-fixer@kilocode.iam.gserviceaccount.com
  subject: '102614159542622075779'
secrets: ${secrets}
dynamic:
  - grant: github-app-token
    installation: ${installation}
    repositories: [Kilo-Org/cloud, Kilo-Org/bouncer, Kilo-Org/kilocode]
    permissions:
${permissions}
    maxPerHour: 30
`;
    const readAll = `      actions: read
      contents: read
      pull_requests: read
      checks: read
      statuses: read`;
    expect(problems(kwfPolicy('kwf-readonly', readAll, '[]'))).toEqual([]);
    for (const name of [
      'actions',
      'contents',
      'pull_requests',
      'checks',
      'statuses',
      'workflows',
    ]) {
      expect(problems(kwfPolicy('kwf-readonly', `      ${name}: write`, '[]')), name).toContain(
        `dynamic ${GITHUB_APP_TOKEN_GRANT}: a gcp-oidc policy holds ${name} at read only`
      );
    }
    expect(
      problems(kwfPolicy('kwf-readonly', readAll, '[KWF_READONLY_APP_PRIVATE_KEY]'))
    ).toContain(
      'secret KWF_READONLY_APP_PRIVATE_KEY is a minting credential (/ci/minting); no policy may be granted it'
    );
  });

  it('refuses unpinned workflows: write grants that can outlive the 1-hour token', () => {
    const unpinnedWorkflowsWrite = policy(
      grant(`    installation: kilo-maintainer
    repositories: [Kilo-Org/widgets]
    permissions:
      contents: read
      workflows: write
    maxPerHour: 4`)
    );
    expect(problems(unpinnedWorkflowsWrite)).toContain(
      `dynamic ${GITHUB_APP_TOKEN_GRANT}: permission workflows at write can outlive the token without directWorkflow, callerWorkflowRefs, or a pinned policy`
    );
  });

  it('pins kilo-env-sync to its own client id, installation, slug and minting-only key', () => {
    expect(GITHUB_APP_INSTALLATIONS['kilo-env-sync']).toEqual({
      clientId: 'Iv23liK0dGlXXpZVIpAB',
      owner: 'Kilo-Org',
      slug: 'kilo-env-sync',
      privateKeySecret: 'KILO_ENV_SYNC_APP_PRIVATE_KEY',
    });
    expect(STS_GITHUB_APP_RELAY_INSTALLATIONS['kilo-env-sync']).toEqual({
      owner: 'Kilo-Org',
      appSlug: 'kilo-env-sync',
      appId: 6248997,
      clientId: 'Iv23liK0dGlXXpZVIpAB',
      installationId: 193648583,
    });
    expect(MINTING_SECRET_NAMES).toContain('KILO_ENV_SYNC_APP_PRIVATE_KEY');
  });

  it('admits kilo-env-sync only for production-env-sync reconcile-env-vars.yml policies with actions_variables on their own repository', () => {
    const envSyncPolicy = (
      environment: string,
      repositories: string,
      permissions: string,
      secrets = '[]',
      extraIdentity = ''
    ) => `
workload: ci-env-sync-github
environments: [production]
identity:
  kind: github-oidc
  repository: Kilo-Org/cloud
  repositoryId: '1145038391'
  repositoryOwnerId: '201822503'
  environment: ${environment}
  refs: [refs/heads/main]
  requireRefProtected: true
  jobWorkflowRefs: [Kilo-Org/cloud/.github/workflows/reconcile-env-vars.yml@refs/heads/main]
  callerWorkflowRefs: [Kilo-Org/cloud/.github/workflows/sync-env-vars.yml@refs/heads/main]
  events: [push, schedule, workflow_dispatch]
${extraIdentity}secrets: ${secrets}
dynamic:
  - grant: github-app-token
    installation: kilo-env-sync
    repositories: ${repositories}
    permissions:
${permissions}
    maxPerHour: 12
    maxPerRun: 2
`;
    expect(
      problems(
        envSyncPolicy('production-env-sync', '[Kilo-Org/cloud]', '      actions_variables: write')
      )
    ).toEqual([]);
    const bouncerEnvSyncPolicy = (
      overrides: {
        environments?: string;
        secrets?: string;
        dynamic?: string;
      } = {}
    ) =>
      envSyncPolicy(
        'production-env-sync',
        '[Kilo-Org/bouncer]',
        '      actions_variables: write',
        overrides.secrets ?? '[]'
      )
        .replace('workload: ci-env-sync-github', 'workload: ci-bouncer-env-sync-github')
        .replace(
          'environments: [production]',
          `environments: ${overrides.environments ?? '[production]'}`
        )
        .replace('repository: Kilo-Org/cloud', 'repository: Kilo-Org/bouncer')
        .replace("repositoryId: '1145038391'", "repositoryId: '1395255492'")
        .replace(
          'callerWorkflowRefs: [Kilo-Org/cloud/.github/workflows/sync-env-vars.yml@refs/heads/main]',
          'callerWorkflowRefs: [Kilo-Org/bouncer/.github/workflows/sync-env-vars.yml@refs/heads/main]'
        )
        .replace(
          /dynamic:[\s\S]*$/,
          overrides.dynamic ??
            `dynamic:
  - grant: github-app-token
    installation: kilo-env-sync
    repositories: [Kilo-Org/bouncer]
    permissions:
      actions_variables: write
    maxPerHour: 12
    maxPerRun: 2
`
        );
    expect(problems(bouncerEnvSyncPolicy())).toEqual([]);
    expect(problems(bouncerEnvSyncPolicy({ secrets: '[SOME_SECRET]' }))).toContain(
      'job workflow Kilo-Org/cloud/.github/workflows/reconcile-env-vars.yml@refs/heads/main is not a workflow file of Kilo-Org/bouncer'
    );
    expect(problems(bouncerEnvSyncPolicy({ dynamic: 'dynamic: []\n' }))).toContain(
      'job workflow Kilo-Org/cloud/.github/workflows/reconcile-env-vars.yml@refs/heads/main is not a workflow file of Kilo-Org/bouncer'
    );
    expect(problems(bouncerEnvSyncPolicy({ environments: '[production, development]' }))).toContain(
      'job workflow Kilo-Org/cloud/.github/workflows/reconcile-env-vars.yml@refs/heads/main is not a workflow file of Kilo-Org/bouncer'
    );
    expect(problems(bouncerEnvSyncPolicy().replace('  requireRefProtected: true\n', ''))).toContain(
      'job workflow Kilo-Org/cloud/.github/workflows/reconcile-env-vars.yml@refs/heads/main is not a workflow file of Kilo-Org/bouncer'
    );
    expect(
      problems(envSyncPolicy('production', '[Kilo-Org/cloud]', '      actions_variables: write'))
    ).toContain(
      `dynamic ${GITHUB_APP_TOKEN_GRANT}: kilo-env-sync is only for production github-oidc policies running Kilo-Org/cloud/.github/workflows/reconcile-env-vars.yml@refs/heads/main in production-env-sync with callerWorkflowRefs`
    );
    expect(
      problems(
        envSyncPolicy(
          'production-env-sync',
          '[Kilo-Org/cloud, Kilo-Org/bouncer]',
          '      actions_variables: write'
        )
      )
    ).toContain(
      `dynamic ${GITHUB_APP_TOKEN_GRANT}: kilo-env-sync is limited to the policy's own repository (Kilo-Org/cloud)`
    );
    expect(
      problems(
        envSyncPolicy(
          'production-env-sync',
          '[Kilo-Org/cloud]',
          '      actions_variables: write\n      contents: write'
        )
      )
    ).toContain(
      `dynamic ${GITHUB_APP_TOKEN_GRANT}: kilo-env-sync holds contents at no access only`
    );
    expect(
      problems(
        envSyncPolicy(
          'production-env-sync',
          '[Kilo-Org/cloud]',
          '      actions_variables: write',
          '[KILO_ENV_SYNC_APP_PRIVATE_KEY]'
        )
      )
    ).toContain(
      'secret KILO_ENV_SYNC_APP_PRIVATE_KEY is a minting credential (/ci/minting); no policy may be granted it'
    );
  });

  it('allows up to 240 mints/hr only for the pinned KWF fleet and publisher grants and caps other GCP grants at 60', () => {
    const gcpPolicy = (
      workload: string,
      email: string,
      subject: string,
      installation: string,
      maxPerHour: number,
      permissions = '      contents: read'
    ) => `
workload: ${workload}
environments: [production]
identity:
  kind: gcp-oidc
  serviceAccountEmail: ${email}
  subject: '${subject}'
secrets: []
dynamic:
  - grant: github-app-token
    installation: ${installation}
    repositories: [Kilo-Org/cloud]
    permissions:
${permissions}
    maxPerHour: ${String(maxPerHour)}
`;
    expect(
      problems(
        gcpPolicy(
          'kwf-fixer',
          'kwf-fixer@kilocode.iam.gserviceaccount.com',
          '102614159542622075779',
          'kwf-readonly',
          240
        )
      )
    ).toEqual([]);
    expect(
      problems(
        gcpPolicy(
          'kwf-fixer-launcher',
          'kwf-fixer-launcher@kilocode.iam.gserviceaccount.com',
          '100757197578204354553',
          'kwf-readonly',
          120
        )
      )
    ).toEqual([]);
    expect(
      problems(
        gcpPolicy(
          'kwf-fixer',
          'other@kilocode.iam.gserviceaccount.com',
          '102614159542622075779',
          'kwf-readonly',
          61
        )
      )
    ).toContain('dynamic github-app-token: a gcp-oidc policy allows at most 60 mints per hour');
    expect(
      problems(
        gcpPolicy(
          'kwf-scanner',
          'kwf-scanner@kilocode.iam.gserviceaccount.com',
          '106644449633204944029',
          'kwf-readonly',
          61
        )
      )
    ).toContain('dynamic github-app-token: a gcp-oidc policy allows at most 60 mints per hour');
    expect(
      problems(
        gcpPolicy(
          'kwf-publisher',
          'kwf-publisher@kilocode.iam.gserviceaccount.com',
          '105242345012212103847',
          'kwf-publisher',
          240,
          '      contents: write'
        )
      )
    ).toEqual([]);
    // Past 240 the grant schema itself refuses it, for every identity.
    expect(
      PolicySchema.safeParse(
        parse(
          gcpPolicy(
            'kwf-publisher',
            'kwf-publisher@kilocode.iam.gserviceaccount.com',
            '105242345012212103847',
            'kwf-publisher',
            241,
            '      contents: write'
          )
        )
      ).success
    ).toBe(false);
    // A workload merely named kwf-publisher keeps the 60/hour ceiling.
    expect(
      problems(
        gcpPolicy(
          'kwf-publisher',
          'other@kilocode.iam.gserviceaccount.com',
          '105242345012212103847',
          'kwf-publisher',
          61,
          '      contents: write'
        )
      )
    ).toContain('dynamic github-app-token: a gcp-oidc policy allows at most 60 mints per hour');
  });

  it('pins kilo-kwf-gh-runner to its own client id, installation, slug and minting-only key', () => {
    expect(GITHUB_APP_INSTALLATIONS['kilo-kwf-gh-runner']).toEqual({
      clientId: 'Iv23li0082Ov52Kq90Dt',
      owner: 'Kilo-Org',
      slug: 'kilo-kwf-gh-runner',
      privateKeySecret: 'KILO_KWF_GH_RUNNER_APP_PRIVATE_KEY',
    });
    expect(STS_GITHUB_APP_RELAY_INSTALLATIONS['kilo-kwf-gh-runner']).toEqual({
      owner: 'Kilo-Org',
      appSlug: 'kilo-kwf-gh-runner',
      appId: 6361091,
      clientId: 'Iv23li0082Ov52Kq90Dt',
      installationId: 196514838,
    });
    expect(MINTING_SECRET_NAMES).toContain('KILO_KWF_GH_RUNNER_APP_PRIVATE_KEY');
  });

  it('admits kilo-kwf-gh-runner only for production kwf-webhook on Kilo-Org/cloud with actions and organization_self_hosted_runners only', () => {
    const runnerPolicy = (
      overrides: {
        workload?: string;
        environments?: string;
        email?: string;
        subject?: string;
        installation?: string;
        repositories?: string;
        permissions?: string;
        maxPerHour?: number;
        extraGrantLines?: string;
        secrets?: string;
      } = {}
    ) => `
workload: ${overrides.workload ?? 'kwf-webhook'}
environments: ${overrides.environments ?? '[production]'}
identity:
  kind: gcp-oidc
  serviceAccountEmail: ${overrides.email ?? 'kwf-webhook@kilocode.iam.gserviceaccount.com'}
  subject: '${overrides.subject ?? '106228513654147855689'}'
secrets: ${overrides.secrets ?? '[]'}
dynamic:
  - grant: github-app-token
    installation: ${overrides.installation ?? 'kilo-kwf-gh-runner'}
    repositories: ${overrides.repositories ?? '[Kilo-Org/cloud]'}
    permissions:
${overrides.permissions ?? '      actions: write\n      organization_self_hosted_runners: write'}
    maxPerHour: ${String(overrides.maxPerHour ?? 120)}
${overrides.extraGrantLines ?? ''}`;

    // Happy path: write or read on actions + organization_self_hosted_runners, up to 120/hr.
    expect(problems(runnerPolicy())).toEqual([]);
    expect(
      problems(
        runnerPolicy({
          permissions: '      actions: read\n      organization_self_hosted_runners: read',
        })
      )
    ).toEqual([]);

    // Identity pins: wrong workload, service account, subject, or non-production environment.
    for (const bad of [
      { workload: 'kwf-publisher' },
      { email: 'other@kilocode.iam.gserviceaccount.com' },
      { subject: '105242345012212103847' },
      { environments: '[development]' },
      { environments: '[production, development]' },
    ]) {
      expect(problems(runnerPolicy(bad))).toContain(
        `dynamic ${GITHUB_APP_TOKEN_GRANT}: kilo-kwf-gh-runner is only for the production kwf-webhook gcp-oidc workload`
      );
    }

    // A github-oidc workload cannot use kilo-kwf-gh-runner or write organization_self_hosted_runners.
    const githubAttempt = problems(
      policy(
        grant(`    installation: kilo-kwf-gh-runner
    repositories: [Kilo-Org/cloud]
    permissions:
      actions: write
      organization_self_hosted_runners: write
    maxPerHour: 4`)
      )
    );
    expect(githubAttempt).toContain(
      `dynamic ${GITHUB_APP_TOKEN_GRANT}: kilo-kwf-gh-runner is only for the production kwf-webhook gcp-oidc workload`
    );
    expect(githubAttempt).toContain(
      `dynamic ${GITHUB_APP_TOKEN_GRANT}: permission organization_self_hosted_runners at write can outlive the token`
    );

    // Repository pin: strictly Kilo-Org/cloud alone.
    expect(problems(runnerPolicy({ repositories: '[Kilo-Org/bouncer]' }))).toContain(
      `dynamic ${GITHUB_APP_TOKEN_GRANT}: kilo-kwf-gh-runner is limited to Kilo-Org/cloud`
    );
    expect(
      problems(runnerPolicy({ repositories: '[Kilo-Org/cloud, Kilo-Org/bouncer]' }))
    ).toContain(
      `dynamic ${GITHUB_APP_TOKEN_GRANT}: kilo-kwf-gh-runner is limited to Kilo-Org/cloud`
    );

    // Permission cap: every permission other than actions / organization_self_hosted_runners is refused.
    for (const [name, level] of [
      ['administration', 'write'],
      ['contents', 'read'],
      ['contents', 'write'],
      ['workflows', 'write'],
      ['secrets', 'write'],
    ] as const) {
      expect(
        problems(
          runnerPolicy({
            permissions: `      actions: write\n      organization_self_hosted_runners: write\n      ${name}: ${level}`,
          })
        )
      ).toContain(
        `dynamic ${GITHUB_APP_TOKEN_GRANT}: kilo-kwf-gh-runner holds ${name} at no access only`
      );
    }

    // Limits: capped at 120/hr and no maxPerRun on gcp-oidc.
    expect(problems(runnerPolicy({ maxPerHour: 121 }))).toContain(
      `dynamic ${GITHUB_APP_TOKEN_GRANT}: a gcp-oidc policy allows at most 120 mints per hour`
    );
    expect(problems(runnerPolicy({ extraGrantLines: '    maxPerRun: 2\n' }))).toContain(
      `dynamic ${GITHUB_APP_TOKEN_GRANT}: a gcp-oidc policy names no run, so it cannot set maxPerRun`
    );

    // Another installation on kwf-webhook cannot hold write permissions.
    expect(problems(runnerPolicy({ installation: 'kilo-maintainer', maxPerHour: 60 }))).toContain(
      `dynamic ${GITHUB_APP_TOKEN_GRANT}: a gcp-oidc policy holds organization_self_hosted_runners at read only`
    );

    // Minting key cannot be granted as a bundle secret.
    expect(problems(runnerPolicy({ secrets: '[KILO_KWF_GH_RUNNER_APP_PRIVATE_KEY]' }))).toContain(
      'secret KILO_KWF_GH_RUNNER_APP_PRIVATE_KEY is a minting credential (/ci/minting); no policy may be granted it'
    );
  });
});
