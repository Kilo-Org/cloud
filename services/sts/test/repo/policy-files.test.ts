import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { STS_DENIED_PROBE_APL_EXCLUSION } from '@kilocode/sts-contracts';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { POLICY_FILES, policyIndex } from '../../src/policy';
import compiledPolicies from '../../src/policy/compiled.generated.json';
import { loadPolicies, parsePolicySources } from '../../src/policy/load';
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
const KWF_SOURCE = `workload: kwf-drain
environments:
  - production
sharedFolder: /workloads/kwf
identity:
  kind: gcp-oidc
  serviceAccountEmail: kwf-drain@kilocode.iam.gserviceaccount.com
  subject: '113771608034185910046'
secrets:
  - KWF_GITHUB_READER_APP
  - KWF_GITHUB_TOKEN
  - KWF_MCP_KEYS
  - KWF_SLACK_BOT_TOKEN
scopes:
  - uts:bot-token.mint
`;

describe('policy files', () => {
  it('lists every file in the policy directory and no other', () => {
    expect(policyFileNames()).toEqual([...POLICY_FILES].sort());
  });

  it('matches the compiled policies to the shipped YAML sources', () => {
    expect(compiledPolicies).toEqual(parsePolicySources(shippedPolicySources()));
  });

  it('hashes the compiled policies exactly as the YAML sources hash', async () => {
    const fromSources = loadPolicies(shippedPolicySources());
    const workloads = fromSources.all().map(policy => policy.workload);
    for (const environment of ['development', 'production'] as const) {
      expect(await policyIndex.hash(environment)).toBe(await fromSources.hash(environment));
      for (const workload of workloads) {
        expect(await policyIndex.workloadHash(environment, workload)).toBe(
          await fromSources.workloadHash(environment, workload)
        );
      }
    }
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
