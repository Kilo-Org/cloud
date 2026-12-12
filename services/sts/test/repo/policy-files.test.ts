import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { STS_DENIED_PROBE_APL_EXCLUSION } from '@kilocode/sts-contracts';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { POLICY_FILES } from '../../src/policy';
import { loadPolicies } from '../../src/policy/load';
import { PolicySchema, PolicySnapshotSchema, policyFileProblems } from '../../src/policy/schema';
import {
  policyFileNames,
  repoRoot,
  serviceRoot,
  shippedPolicyDocuments,
  shippedPolicySources,
} from './repo';

function publicSecretNamesInPolicy(policy: {
  secrets: readonly string[];
  localOnlySecrets?: readonly string[];
  environmentGrants: Record<
    string,
    { secrets: readonly string[]; aliases?: Readonly<Record<string, string>> } | undefined
  >;
}): string[] {
  const publicName = /^NEXT_PUBLIC_/i;
  const names: string[] = [...policy.secrets, ...(policy.localOnlySecrets ?? [])];
  for (const grants of Object.values(policy.environmentGrants)) {
    if (!grants) continue;
    names.push(
      ...grants.secrets,
      ...Object.keys(grants.aliases ?? {}),
      ...Object.values(grants.aliases ?? {})
    );
  }
  return names.filter(name => publicName.test(name));
}

const KWF_WORKLOAD = 'kwf-drain';
const KWF_FILE = `${KWF_WORKLOAD}.yaml`;
const KWF_EMAIL = 'kwf-drain@kilocode.iam.gserviceaccount.com';
const KWF_SUBJECT = '113771608034185910046';
const KWF_SECRETS = [
  'KWF_GITHUB_READER_APP',
  'KWF_GITHUB_TOKEN',
  'KWF_MCP_KEYS',
  'KWF_SLACK_BOT_TOKEN',
];
const KWF_SOURCE = readFileSync(join(serviceRoot, 'policy', KWF_FILE), 'utf8');

describe('policy files', () => {
  it('lists every file in the policy directory and no other', () => {
    expect(policyFileNames()).toEqual([...POLICY_FILES].sort());
  });

  it('names each file after its workload and passes the strict schema and cross-field checks', () => {
    for (const { file, document } of shippedPolicyDocuments()) {
      const parsed = PolicySchema.safeParse(document);
      if (!parsed.success) throw new Error(`${file}: ${z.prettifyError(parsed.error)}`);
      expect(file).toBe(`${parsed.data.workload}.yaml`);
      expect(policyFileProblems(parsed.data), file).toEqual([]);
    }
  });

  it('allows the Cloud Agent runtime grant only in production', () => {
    const policies = loadPolicies(shippedPolicySources());
    expect(policies.get('development', 'cloud-agent-next')).toBeNull();
    expect(policies.get('production', 'cloud-agent-next')).toMatchObject({
      audiences: expect.arrayContaining(['uts']),
      scopes: expect.arrayContaining(['uts:token-exchange', 'uts:delegation-renew']),
    });
  });

  it('lists no ai-gateway-secure-proxy policy, so it mints no outbound workload token', () => {
    const policies = loadPolicies(shippedPolicySources());
    expect(policies.get('production', 'ai-gateway-secure-proxy')).toBeNull();
  });

  it('grants the KWF refresher only the production UTS mint scope under its two Google pins', () => {
    const policies = loadPolicies({ [KWF_FILE]: KWF_SOURCE });
    expect(policies.get('development', KWF_WORKLOAD)).toBeNull();
    expect(policies.all()).toEqual([
      {
        workload: KWF_WORKLOAD,
        sharedFolder: '/workloads/kwf',
        environments: ['production'],
        identity: { kind: 'gcp-oidc', subject: KWF_SUBJECT, serviceAccountEmail: KWF_EMAIL },
        audiences: ['uts'],
        scopes: ['uts:bot-token.mint'],
        secrets: KWF_SECRETS,
        dynamic: [],
        environmentGrants: {},
      },
    ]);
  });

  it('pins every shipped KWF workload to production-only gcp-oidc with exact subject, secrets, and scopes', () => {
    const policies = loadPolicies(shippedPolicySources());
    const expectedKwf = [
      {
        workload: 'kwf-dashboard',
        subject: '105620112599043259002',
        scopes: ['uts:bot-token.mint'],
        secrets: ['KWF_GITHUB_READER_APP', 'KWF_GITHUB_TOKEN', 'KWF_MCP_KEYS'],
      },
      {
        workload: 'kwf-drain',
        subject: '113771608034185910046',
        scopes: ['uts:bot-token.mint'],
        secrets: KWF_SECRETS,
      },
      {
        workload: 'kwf-drain-webhook',
        subject: '102699573859352595546',
        scopes: ['uts:bot-token.mint'],
        secrets: [
          'KWF_DRAIN_WEBHOOK_SECRET',
          'KWF_FORGE_BITBUCKET_TOKENS',
          'KWF_FORGE_GITHUB_APP',
          'KWF_FORGE_GITLAB_TOKEN',
          'KWF_GITHUB_READER_APP',
          'KWF_GITHUB_TOKEN',
          'KWF_SLACK_BOT_TOKEN',
        ],
      },
      {
        workload: 'kwf-drain-webhook-audit',
        subject: '111202229543457259040',
        scopes: [],
        secrets: ['KWF_SLACK_BOT_TOKEN'],
      },
      {
        workload: 'kwf-drain-webhook-ingress',
        subject: '112444005342885231438',
        scopes: [],
        secrets: ['KWF_DRAIN_WEBHOOK_SECRET'],
      },
      {
        workload: 'kwf-drain-work',
        subject: '112512116637185710405',
        scopes: ['uts:bot-token.mint'],
        secrets: [
          'KWF_FORGE_BITBUCKET_TOKENS',
          'KWF_FORGE_GITHUB_APP',
          'KWF_FORGE_GITLAB_TOKEN',
          'KWF_FORGE_RELAY_GITLAB_PATH',
          'KWF_GITHUB_READER_APP',
          'KWF_GITHUB_TOKEN',
          'KWF_LANE_SECRET',
          'KWF_MCP_KEYS',
        ],
      },
      {
        workload: 'kwf-forge-relay',
        subject: '118267461364605171028',
        scopes: [],
        secrets: ['KWF_FORGE_GITHUB_APP', 'KWF_FORGE_RELAY_GITLAB_PATH'],
      },
      {
        workload: 'kwf-janitor',
        subject: '118171906541744520125',
        scopes: ['uts:bot-token.mint'],
        secrets: ['KWF_GITHUB_READER_APP'],
      },
      {
        workload: 'kwf-janitor-exploit',
        subject: '117323258777618861667',
        scopes: ['uts:bot-token.mint'],
        secrets: ['KWF_GITHUB_READER_APP', 'KWF_ORCA_KEY'],
      },
      {
        workload: 'kwf-janitor-parity',
        subject: '107793066714827163226',
        scopes: ['uts:bot-token.mint'],
        secrets: ['KWF_GITHUB_READER_APP'],
      },
      {
        workload: 'kwf-janitor-sentry',
        subject: '105409492385325761915',
        scopes: ['uts:bot-token.mint', 'internal-read-proxy:sentry.read'],
        secrets: ['KWF_GITHUB_READER_APP'],
      },
      {
        workload: 'kwf-planner-task',
        subject: '109085722379455860275',
        scopes: ['uts:bot-token.mint'],
        secrets: [
          'KWF_CLOUD_DEV_ENV',
          'KWF_FORGE_BITBUCKET_TOKENS',
          'KWF_FORGE_GITHUB_APP',
          'KWF_FORGE_GITLAB_TOKEN',
          'KWF_FORGE_RELAY_GITLAB_PATH',
          'KWF_GITHUB_READER_APP',
          'KWF_GITHUB_REPO_TOKEN',
          'KWF_LANE_SECRET',
        ],
      },
      {
        workload: 'kwf-review',
        subject: '113342175009839136284',
        scopes: ['uts:bot-token.mint'],
        secrets: ['KWF_GITHUB_READER_APP', 'KWF_GITHUB_TOKEN', 'KWF_REVIEW_OAUTH'],
      },
      {
        workload: 'kwf-review-work',
        subject: '115784385933761156953',
        scopes: ['uts:bot-token.mint'],
        secrets: ['KWF_GITHUB_READER_APP', 'KWF_GITHUB_TOKEN'],
      },
    ];
    const actualKwf = policies
      .all()
      .filter(policy => policy.workload.startsWith('kwf-'))
      .sort((a, b) => a.workload.localeCompare(b.workload));
    expect(actualKwf).toEqual(
      expectedKwf.map(({ workload, subject, scopes, secrets }) => ({
        workload,
        sharedFolder: '/workloads/kwf',
        environments: ['production'],
        identity: {
          kind: 'gcp-oidc',
          subject,
          serviceAccountEmail: `${workload}@kilocode.iam.gserviceaccount.com`,
        },
        audiences: [...new Set(scopes.map(scope => scope.slice(0, scope.indexOf(':'))))],
        scopes,
        secrets,
        dynamic: [],
        environmentGrants: {},
      }))
    );
    for (const { workload } of expectedKwf) {
      expect(policies.get('development', workload)).toBeNull();
    }
  });

  it('opts every shipped KWF workload into the shared folder and no other policy', () => {
    const policies = loadPolicies(shippedPolicySources());
    for (const policy of policies.all()) {
      if (policy.workload.startsWith('kwf-')) {
        expect(policy.sharedFolder).toBe('/workloads/kwf');
      } else {
        expect(policy.sharedFolder).toBeUndefined();
      }
    }
    expect(policies.all().filter(policy => policy.workload.startsWith('kwf-'))).toHaveLength(14);
  });

  it.each([
    ['numeric YAML', KWF_SUBJECT],
    ['leading zeroes', `"0${KWF_SUBJECT}"`],
    ['nondecimal text', `"${KWF_SUBJECT}z"`],
    ['overlong decimal text', `"${'1'.repeat(33)}"`],
  ])('refuses a Google subject with %s', (_, replacement) => {
    const source = KWF_SOURCE.replace(`'${KWF_SUBJECT}'`, replacement);
    expect(() => loadPolicies({ [KWF_FILE]: source })).toThrow(/does not match the policy schema/);
  });

  it.each([
    'not-an-email',
    'bot@fixture.invalid',
    'bot..job@fixture.iam.gserviceaccount.com',
    'BOT@fixture.iam.gserviceaccount.com',
    'bot@Fixture.iam.gserviceaccount.com',
  ])('refuses a malformed service-account email (%s)', email => {
    const source = KWF_SOURCE.replace(KWF_EMAIL, email);
    expect(() => loadPolicies({ [KWF_FILE]: source })).toThrow(/does not match the policy schema/);
  });

  it('refuses a Google identity field that would let policy override the key endpoint', () => {
    const source = KWF_SOURCE.replace(
      '  kind: gcp-oidc',
      '  kind: gcp-oidc\n  jwks: https://keys.invalid/jwks'
    );
    expect(() => loadPolicies({ [KWF_FILE]: source })).toThrow(/does not match the policy schema/);
  });
  it('rejects duplicate IAM subjects despite different email pins', () => {
    const other = KWF_SOURCE.replace(KWF_EMAIL, 'other-job@example-project.iam.gserviceaccount.com')
      .replace(`workload: ${KWF_WORKLOAD}`, 'workload: other-job')
      .replace('sharedFolder: /workloads/kwf\n', '');
    expect(() => loadPolicies({ [KWF_FILE]: KWF_SOURCE, 'other-job.yaml': other })).toThrow(
      /declare the same identity/
    );
  });

  it.each([
    ['subject', KWF_SUBJECT, '110554538817887462696'],
    ['email', KWF_EMAIL, 'other-job@example-project.iam.gserviceaccount.com'],
  ])(
    'includes the Google %s pin in the existing snapshot identity string and hash',
    async (_, original, replacement) => {
      const before = loadPolicies({ [KWF_FILE]: KWF_SOURCE });
      const after = loadPolicies({ [KWF_FILE]: KWF_SOURCE.replace(original, replacement) });
      expect(await after.hash('production')).not.toBe(await before.hash('production'));
      expect(PolicySnapshotSchema.parse(before.snapshot('production'))).toEqual([
        {
          workload: KWF_WORKLOAD,
          environments: ['production'],
          identity: `gcp-oidc|${KWF_EMAIL}|${KWF_SUBJECT}`,
          audiences: ['uts'],
          scopes: ['uts:bot-token.mint'],
          secrets: KWF_SECRETS,
        },
      ]);
    }
  );

  it('declares no NEXT_PUBLIC_* secret name or alias in any shipped policy', () => {
    for (const { file, document } of shippedPolicyDocuments()) {
      const parsed = PolicySchema.safeParse(document);
      if (!parsed.success) throw new Error(`${file}: ${z.prettifyError(parsed.error)}`);
      const offenders = publicSecretNamesInPolicy(parsed.data);
      expect(offenders, `${file} declares public browser names: ${offenders.join(', ')}`).toEqual(
        []
      );
    }
  });

  it('flags NEXT_PUBLIC_* names across every policy branch', () => {
    expect(
      publicSecretNamesInPolicy({
        secrets: ['NEXT_PUBLIC_TOP'],
        localOnlySecrets: ['next_public_local'],
        environmentGrants: {
          production: {
            secrets: ['NEXT_PUBLIC_ENV'],
            aliases: { NEXT_PUBLIC_ALIAS_KEY: 'NEXT_PUBLIC_ALIAS_VALUE', NORMAL_NAME: 'fine' },
          },
        },
      })
    ).toEqual([
      'NEXT_PUBLIC_TOP',
      'next_public_local',
      'NEXT_PUBLIC_ENV',
      'NEXT_PUBLIC_ALIAS_KEY',
      'NEXT_PUBLIC_ALIAS_VALUE',
    ]);
  });
});

describe('denied-probe exclusion', () => {
  it('appears in the README monitor query exactly as the shared constant states it', () => {
    const readme = readFileSync(join(serviceRoot, 'README.md'), 'utf8');
    // The exclusion line itself and the monitor query that uses it.
    expect(readme.split(STS_DENIED_PROBE_APL_EXCLUSION)).toHaveLength(3);
    expect(readFileSync(join(repoRoot, 'services/usage-ingest/README.md'), 'utf8')).toContain(
      'STS_DENIED_PROBE_APL_EXCLUSION'
    );
  });
});
