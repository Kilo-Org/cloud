import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { STS_DENIED_PROBE_APL_EXCLUSION } from '@kilocode/sts-contracts';
import { describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { CLOUDFLARE_DEPLOY_PINS } from '../../src/constants';
import { resolveWorkloadSecrets, type FolderCopy } from '../../src/bundle/resolve';
import { IdentityVerifier, issuerForPolicyIdentity } from '../../src/identity/verify';
import { POLICY_FILES, policyIndex } from '../../src/policy';
import compiledPolicies from '../../src/policy/compiled.generated.json';
import grantPresets from '../../src/policy/grant-presets.json';
import {
  loadPolicies,
  loadPolicyDocuments,
  mintPolicyIdentityDigest,
  parsePolicySources,
  policyIdentityDigest,
} from '../../src/policy/load';
import {
  PolicySchema,
  PolicySnapshotSchema,
  VercelIdentitySchema,
  bundleFolder,
  githubAppTokenGrants,
  policyFileProblems,
} from '../../src/policy/schema';
import {
  checkLiteralWriteTarget,
  checkProductionWriteTarget,
  checkZeroPolicyRefs,
} from '../../src/secret-crud/gates';
import {
  findVercelIdentifiers,
  vercelIdentityProblems,
  type VercelIdentityValidationInput,
  type VercelPolicyIdentity,
} from '../../src/policy/vercel-identity';
import { policyFileNames, repoRoot, serviceRoot, shippedPolicySources } from './repo';
import { createProvider, providerFetch, signToken } from '../worker/support';
import { CLOUD_WORKFLOW_FILES } from '../worker/cloud-workflow-files';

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
  - uts:grants.live.read
`;

const CLOUD_WORKFLOW_PREFIX = 'Kilo-Org/cloud/.github/workflows/';

/**
 * Workflow files named by a shipped Kilo-Org/cloud policy. A policy can land before its workflow
 * file (or after it is removed), and the carve-out tests still present each listed file.
 */
function policyWorkflowFiles(): string[] {
  return policyIndex
    .all()
    .filter(
      policy =>
        policy.identity.kind === 'github-oidc' && policy.identity.repository === 'Kilo-Org/cloud'
    )
    .flatMap(policy => {
      if (policy.identity.kind !== 'github-oidc') return [];
      return [
        ...policy.identity.jobWorkflowRefs,
        ...(policy.identity.callerWorkflowRefs ?? []),
      ].flatMap(ref => {
        if (!ref.startsWith(CLOUD_WORKFLOW_PREFIX)) return [];
        const file = ref.slice(CLOUD_WORKFLOW_PREFIX.length).split('@')[0];
        return file === undefined || file.length === 0 ? [] : [file];
      });
    });
}

const derivedPlan = (target: string) =>
  `workload: plan\ndynamic:\n  - grant: cloudflare-deploy\n    scriptTagsFrom: ${target}\n`;

function createCompilerWorkspace(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sts-compile-policies-')));
  const serviceDir = join(root, 'services/sts');
  const policySrcDir = join(serviceDir, 'src/policy');
  const scriptsDir = join(serviceDir, 'scripts');
  const contractsDir = join(root, 'packages/sts-contracts/src');
  mkdirSync(policySrcDir, { recursive: true });
  mkdirSync(scriptsDir, { recursive: true });
  mkdirSync(contractsDir, { recursive: true });
  cpSync(join(serviceRoot, 'policy'), join(serviceDir, 'policy'), { recursive: true });
  copyFileSync(
    join(serviceRoot, 'scripts/compile-policies.mjs'),
    join(scriptsDir, 'compile-policies.mjs')
  );
  copyFileSync(
    join(serviceRoot, 'src/policy/resolve-cloudflare-catalog.mjs'),
    join(policySrcDir, 'resolve-cloudflare-catalog.mjs')
  );
  copyFileSync(
    join(serviceRoot, 'src/policy/cloudflare-catalog.json'),
    join(policySrcDir, 'cloudflare-catalog.json')
  );
  copyFileSync(
    join(serviceRoot, 'src/policy/grant-presets.json'),
    join(policySrcDir, 'grant-presets.json')
  );
  symlinkSync(join(serviceRoot, 'node_modules'), join(serviceDir, 'node_modules'), 'dir');
  return root;
}

function runPolicyCompiler(root: string) {
  const script = join(root, 'services/sts/scripts/compile-policies.mjs');
  return spawnSync(process.execPath, [script], { cwd: root, encoding: 'utf8' });
}

describe('policy files', () => {
  it('lists every file in the policy directory and no other', () => {
    expect(policyFileNames()).toEqual([...POLICY_FILES].sort());
  });

  it('keeps the workflow list used by carve-out tests in sync with the workflows and policies', () => {
    const directory = readdirSync(join(repoRoot, '.github/workflows')).filter(file =>
      /\.ya?ml$/.test(file)
    );
    expect([...CLOUD_WORKFLOW_FILES].sort()).toEqual(
      [...new Set([...directory, ...policyWorkflowFiles()])].sort()
    );
  });

  it('matches the compiled policies to the shipped YAML sources', () => {
    expect(compiledPolicies).toEqual(parsePolicySources(shippedPolicySources()));
  });

  it('reads the private drift keys without taking ownership of the bouncer folder', () => {
    const reader = policyIndex.get('production', 'ci-infra-private-drift');
    const owner = policyIndex.get('production', 'ci-infra-bouncer-drift');
    if (!reader || !owner) throw new Error('missing private drift policies');
    const path = '/ci/ci-infra-bouncer-drift';
    expect(bundleFolder(reader).path).toBe(path);
    expect(bundleFolder(owner).path).toBe(path);
    expect(owner.secrets).toEqual(['KWF_SLACK_ALERT_WEBHOOK_URL']);
    expect(owner.localOnlySecrets ?? []).toEqual([]);
    expect(reader.localOnlySecrets).toEqual([
      'BOUNCER_INFRA_AXIOM_TOKEN',
      'BOUNCER_INFRA_INFISICAL_TOKEN',
      'BOUNCER_INFRA_STRIPE_KEY',
      'BOUNCER_INFRA_SUPABASE_TOKEN',
    ]);
    const entries = reader.secrets.map(name => ({
      name,
      path,
      value: 'drift',
      id: `${path}/${name}`,
      version: 1,
    }));
    const shared = {
      entries: entries.map(entry => ({ ...entry, path: '/shared', value: 'shared' })),
      refused: [],
    };
    const resolve = (rows: FolderCopy['entries']) =>
      resolveWorkloadSecrets(
        bundleFolder(reader).path,
        reader.secrets,
        { entries: rows, refused: [] },
        shared,
        reader.aliases,
        reader.localOnlySecrets
      );
    expect(resolve([]).missing).toEqual(reader.localOnlySecrets);
    const { secrets, missing } = resolve(entries);
    expect(missing).toEqual([]);
    for (const name of reader.localOnlySecrets ?? []) {
      expect(secrets[name]).toMatchObject({ source: 'own', value: 'drift' });
      expect(checkProductionWriteTarget([reader], path, name).ok).toBe(false);
      expect(checkProductionWriteTarget([reader, owner], path, name).ok).toBe(true);
      expect(checkZeroPolicyRefs([reader], path, name).ok).toBe(false);
      expect(checkZeroPolicyRefs([reader, owner], path, name).ok).toBe(false);
    }
  });

  it('keeps the bouncer provider keys rotatable through Secret CRUD after the owner stopped declaring them', () => {
    const reader = policyIndex.get('production', 'ci-infra-private-drift');
    const owner = policyIndex.get('production', 'ci-infra-bouncer-drift');
    if (!reader || !owner) throw new Error('missing private drift policies');
    const path = '/ci/ci-infra-bouncer-drift';
    for (const name of [
      'BOUNCER_INFRA_AXIOM_TOKEN',
      'BOUNCER_INFRA_INFISICAL_TOKEN',
      'BOUNCER_INFRA_STRIPE_KEY',
      'BOUNCER_INFRA_SUPABASE_TOKEN',
    ]) {
      expect(reader.localOnlySecrets).toContain(name);
      expect(owner.secrets).not.toContain(name);
      expect(checkProductionWriteTarget([reader, owner], path, name)).toEqual({ ok: true });
      expect(
        checkProductionWriteTarget(policyIndex.forEnvironment('production'), path, name)
      ).toEqual({ ok: true });
      expect(checkProductionWriteTarget([reader], path, name).ok).toBe(false);
    }
  });

  it('refuses a literal overwrite of an overlap-reader local-only alias in the mapped folder', () => {
    const reader = policyIndex.get('production', 'ci-infra-private-drift');
    const owner = policyIndex.get('production', 'ci-infra-bouncer-drift');
    if (!reader || !owner) throw new Error('missing private drift policies');
    const path = '/ci/ci-infra-bouncer-drift';
    const key = 'BOUNCER_INFRA_AXIOM_TOKEN';
    // The reader legitimately rotates the plain local-only key: no alias, no refusal.
    expect(checkLiteralWriteTarget([reader, owner], path, key)).toEqual({ ok: true });
    // Once the reader serves the name from an approved alias reference, a plain literal
    // would silently change what the workload receives, so it must refuse even though the
    // canonical owner declares neither the local-only key nor the alias.
    const aliasedReader = {
      ...reader,
      aliases: { [key]: 'SHARED_AXIOM_KEY' },
    };
    expect(checkLiteralWriteTarget([aliasedReader, owner], path, key)).toEqual({
      ok: false,
      reason: 'invalid_reference_value',
    });
    expect(checkLiteralWriteTarget([owner], path, key)).toEqual({ ok: true });
  });

  it('refuses a write to an owner folder for keys declared only by a policy in another folder', () => {
    const ownerPath = '/workloads/owner-app';
    const otherPath = '/workloads/other-app';
    const policies = loadPolicies({
      'owner-app.yaml': `workload: owner-app
environments: [production]
identity:
  kind: worker-binding
secrets: []
`,
      'other-app.yaml': `workload: other-app
environments: [production]
identity:
  kind: worker-binding
secrets:
  - FOREIGN_KEY
  - FOREIGN_ALIAS
environmentGrants:
  production:
    aliases:
      FOREIGN_ALIAS: NEXTAUTH_SECRET
`,
    });
    const owner = policies.get('production', 'owner-app');
    const unrelated = policies.get('production', 'other-app');
    if (owner === null || unrelated === null) {
      throw new Error('missing synthetic production policies');
    }
    expect(bundleFolder(owner).path).toBe(ownerPath);
    expect(bundleFolder(unrelated).path).toBe(otherPath);
    for (const key of ['FOREIGN_KEY', 'FOREIGN_ALIAS']) {
      expect(checkProductionWriteTarget([owner, unrelated], ownerPath, key)).toEqual({
        ok: false,
        reason: 'undeclared_in_production_policy',
      });
      expect(checkProductionWriteTarget([owner, unrelated], otherPath, key)).toEqual({ ok: true });
    }
  });

  describe('grant presets', () => {
    const BOUNCER_FILES = ['ci-infra-bouncer-apply.yaml', 'ci-infra-private-drift.yaml'];

    it.each(BOUNCER_FILES)(
      '%s references the shared bouncer-infra-read preset without preset-owned fields',
      file => {
        const source = shippedPolicySources()[file];
        if (source === undefined) throw new Error(`missing ${file}`);
        const document = parseYaml(source) as {
          dynamic: Array<Record<string, unknown>>;
        };
        const presets = grantPresets as Record<string, Record<string, Record<string, unknown>>>;
        const presetGrants = presets['bouncer-infra-read'];
        if (presetGrants === undefined) throw new Error('missing bouncer-infra-read preset');
        expect(document.dynamic).toHaveLength(2);
        for (const entry of document.dynamic) {
          expect(entry.preset).toBe('bouncer-infra-read');
          const kind = entry.grant;
          if (typeof kind !== 'string') throw new Error(`${file}: missing grant kind`);
          const fields = presetGrants[kind];
          if (fields === undefined) throw new Error(`${file}: preset missing ${kind}`);
          for (const field of Object.keys(fields)) {
            expect(Object.hasOwn(entry, field), `${file}: ${kind} duplicates ${field}`).toBe(false);
          }
        }
        expect(document.dynamic.map(entry => entry.permissionSet)).toEqual([
          'bouncer-infra-read',
          undefined,
        ]);
      }
    );

    it('expands presets in declaration order to match the compiled policy output', () => {
      const parsed = parsePolicySources(shippedPolicySources());
      const compiled = compiledPolicies as Record<string, unknown>;
      for (const file of BOUNCER_FILES) {
        expect(JSON.stringify(parsed[file])).toBe(JSON.stringify(compiled[file]));
      }
    });

    it('expands preset fields as fresh clones', () => {
      const source = shippedPolicySources()['ci-infra-bouncer-apply.yaml'];
      if (source === undefined) throw new Error('missing ci-infra-bouncer-apply.yaml');
      const first = parsePolicySources({ 'plan.yaml': source })['plan.yaml'] as {
        dynamic: Array<Record<string, unknown>>;
      };
      const second = parsePolicySources({ 'plan.yaml': source })['plan.yaml'] as {
        dynamic: Array<Record<string, unknown>>;
      };
      expect(first.dynamic[0]?.permissionGroups).not.toBe(second.dynamic[0]?.permissionGroups);
      expect(first.dynamic[1]?.repositories).not.toBe(second.dynamic[1]?.repositories);
    });

    it.each([
      [
        'non-string preset name',
        'workload: plan\ndynamic:\n  - grant: cloudflare-deploy\n    preset: 7\n',
        /preset must be a non-empty string/,
      ],
      [
        'empty preset name',
        'workload: plan\ndynamic:\n  - grant: cloudflare-deploy\n    preset: ""\n',
        /preset must be a non-empty string/,
      ],
      [
        'missing grant kind',
        'workload: plan\ndynamic:\n  - preset: bouncer-infra-read\n',
        /requires a grant kind/,
      ],
      [
        'unknown preset',
        'workload: plan\ndynamic:\n  - grant: cloudflare-deploy\n    preset: missing-preset\n',
        /unknown grant preset missing-preset/,
      ],
      [
        'grant kind not defined by the preset',
        'workload: plan\ndynamic:\n  - grant: db-migration-lease\n    preset: bouncer-infra-read\n',
        /does not define db-migration-lease/,
      ],
      [
        'preset-owned field override',
        'workload: plan\ndynamic:\n  - grant: cloudflare-deploy\n    preset: bouncer-infra-read\n    maxActive: 1\n',
        /cannot be combined with maxActive/,
      ],
    ])('rejects a %s', (_, source, error) => {
      expect(() => parsePolicySources({ 'plan.yaml': source })).toThrow(error);
    });
  });

  it('runs the compiled policies script and resolves derived script tags into the generated outputs', () => {
    const root = createCompilerWorkspace();
    try {
      const result = runPolicyCompiler(root);
      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      const compiledPath = join(root, 'services/sts/src/policy/compiled.generated.json');
      expect(readFileSync(compiledPath, 'utf8')).toEqual(
        readFileSync(join(repoRoot, 'services/sts/src/policy/compiled.generated.json'), 'utf8')
      );
      const compiled = JSON.parse(readFileSync(compiledPath, 'utf8'));
      expect(compiled).toEqual(compiledPolicies);
      const plan = compiled['ci-deploy-bouncer-plan.yaml'] as {
        dynamic: Array<Record<string, unknown>>;
      };
      const deploy = compiled['ci-deploy-bouncer.yaml'] as {
        dynamic: Array<Record<string, unknown>>;
      };
      const grant = plan.dynamic[0];
      if (grant === undefined) throw new Error('missing bouncer plan grant');
      expect(grant.scriptTags).toEqual(deploy.dynamic[0]?.scriptTags);
      expect(Object.hasOwn(grant, 'scriptTagsFrom')).toBe(false);
      for (const generatedRelative of [
        'packages/sts-contracts/src/worker-secrets.generated.ts',
        'packages/sts-contracts/src/app-policy-grants.generated.ts',
      ]) {
        expect(readFileSync(join(root, generatedRelative), 'utf8')).toEqual(
          readFileSync(join(repoRoot, generatedRelative), 'utf8')
        );
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails without overwriting compiled output when scriptTagsFrom has an invalid owner', () => {
    const root = createCompilerWorkspace();
    try {
      const compiledPath = join(root, 'services/sts/src/policy/compiled.generated.json');
      const sentinel = '{"sentinel": true}\n';
      writeFileSync(compiledPath, sentinel);
      writeFileSync(
        join(root, 'services/sts/policy/invalid-derived.yaml'),
        'workload: invalid-derived\ndynamic:\n  - grant: cloudflare-deploy\n    scriptTagsFrom: missing-owner\n'
      );
      const result = runPolicyCompiler(root);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(
        'invalid-derived.yaml: scriptTagsFrom references missing owner workload missing-owner'
      );
      expect(readFileSync(compiledPath, 'utf8')).toBe(sentinel);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails without overwriting any generated output when app policy grants are invalid', () => {
    const root = createCompilerWorkspace();
    try {
      const compiledPath = join(root, 'services/sts/src/policy/compiled.generated.json');
      const workerSecretsPath = join(
        root,
        'packages/sts-contracts/src/worker-secrets.generated.ts'
      );
      const appPolicyGrantsPath = join(
        root,
        'packages/sts-contracts/src/app-policy-grants.generated.ts'
      );
      const sentinels = {
        [compiledPath]: '{"sentinel": true}\n',
        [workerSecretsPath]: '// worker secrets sentinel\n',
        [appPolicyGrantsPath]: '// app policy grants sentinel\n',
      };
      for (const [path, sentinel] of Object.entries(sentinels)) writeFileSync(path, sentinel);
      writeFileSync(
        join(root, 'services/sts/policy/invalid-bouncer.yaml'),
        'workload: invalid-bouncer\nscopes:\n  - bouncer:read\n'
      );
      const result = runPolicyCompiler(root);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(
        'invalid-bouncer.yaml: Bouncer scopes are only allowed in environmentGrants.production'
      );
      for (const [path, sentinel] of Object.entries(sentinels)) {
        expect(readFileSync(path, 'utf8')).toBe(sentinel);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('resolves reserved script tags only for their owning dedicated deploy workload', () => {
    const sources = shippedPolicySources();
    const documents = parsePolicySources(sources);
    for (const workload of [
      'ci-deploy-sts',
      'ci-deploy-uts',
      'ci-deploy-uts-feed',
      'ci-deploy-audit-relay',
      'ci-deploy-internal-read-proxy',
      'ci-deploy-cloud-agent-next',
    ]) {
      const source = sources[`${workload}.yaml`];
      if (source === undefined) throw new Error(`missing ${workload}.yaml`);
      expect(source).toContain('scriptTags: reserved');
      const document = documents[`${workload}.yaml`] as {
        dynamic: Array<Record<string, unknown>>;
      };
      const resolved = document.dynamic[0]?.scriptTags as Record<string, string> | undefined;
      const reserved = Object.entries(CLOUDFLARE_DEPLOY_PINS.reservedScriptTags).find(
        ([, entry]) => entry.ownerWorkload === workload
      );
      if (reserved === undefined) throw new Error(`missing reserved tag for ${workload}`);
      expect(resolved).toEqual({ [reserved[1].script]: reserved[0] });
    }
    const sts = documents['ci-deploy-sts.yaml'] as {
      dynamic: Array<Record<string, unknown>>;
    };
    expect(sts.dynamic[0]?.scriptTags).toEqual({
      sts: '1c85818c62ee49379f27b2592db9330a',
    });
    const rogueSource = sources['ci-deploy-sts.yaml']!.replace(
      'workload: ci-deploy-sts',
      'workload: rogue'
    );
    const rogue = parsePolicySources({ 'rogue.yaml': rogueSource });
    expect(
      (rogue['rogue.yaml'] as { dynamic: Array<Record<string, unknown>> }).dynamic[0]?.scriptTags
    ).toBe('reserved');
    expect(() => loadPolicies({ 'rogue.yaml': rogueSource })).toThrow();
  });

  it('derives the bouncer plan script tags from the deploy policy in place', () => {
    const documents = parsePolicySources(shippedPolicySources());
    const plan = documents['ci-deploy-bouncer-plan.yaml'] as {
      dynamic: Array<Record<string, unknown>>;
    };
    const deploy = documents['ci-deploy-bouncer.yaml'] as {
      dynamic: Array<Record<string, unknown>>;
    };
    const grant = plan.dynamic[0];
    if (grant === undefined) throw new Error('missing bouncer plan grant');
    expect(grant.scriptTags).toEqual(deploy.dynamic[0]?.scriptTags);
    expect(Object.hasOwn(grant, 'scriptTagsFrom')).toBe(false);
    expect(Object.keys(grant)).toEqual([
      'grant',
      'permissionSet',
      'permissionGroups',
      'scriptTags',
      'allowAllScripts',
      'ttlSeconds',
      'maxActive',
      'maxPerHour',
      'maxPerRun',
    ]);
  });

  it.each([
    [
      'missing owner',
      {
        'plan.yaml':
          'workload: plan\ndynamic:\n  - grant: cloudflare-deploy\n    scriptTagsFrom: owner\n',
      },
    ],
    [
      'mismatched owner workload',
      {
        'plan.yaml': derivedPlan('owner'),
        'owner.yaml': 'workload: other\ndynamic: []\n',
      },
    ],
    [
      'self-reference',
      {
        'plan.yaml': derivedPlan('plan'),
      },
    ],
    [
      'owner without a unique grant',
      {
        'plan.yaml': derivedPlan('owner'),
        'owner.yaml':
          'workload: owner\ndynamic:\n  - grant: cloudflare-deploy\n    scriptTags:\n      bouncer: a\n  - grant: cloudflare-deploy\n    scriptTags:\n      bouncer: a\n',
      },
    ],
    [
      'empty owner tags',
      {
        'plan.yaml': derivedPlan('owner'),
        'owner.yaml':
          'workload: owner\ndynamic:\n  - grant: cloudflare-deploy\n    scriptTags: {}\n',
      },
    ],
    [
      'non-string owner tag',
      {
        'plan.yaml': derivedPlan('owner'),
        'owner.yaml':
          'workload: owner\ndynamic:\n  - grant: cloudflare-deploy\n    scriptTags:\n      bouncer: 123\n',
      },
    ],
    [
      'array owner tags',
      {
        'plan.yaml': derivedPlan('owner'),
        'owner.yaml':
          'workload: owner\ndynamic:\n  - grant: cloudflare-deploy\n    scriptTags:\n      - a\n',
      },
    ],
    [
      'string owner tags',
      {
        'plan.yaml': derivedPlan('owner'),
        'owner.yaml':
          'workload: owner\ndynamic:\n  - grant: cloudflare-deploy\n    scriptTags: a\n',
      },
    ],
    [
      'combined scriptTags',
      {
        'plan.yaml': `${derivedPlan('owner')}    scriptTags:\n      bouncer: a\n`,
        'owner.yaml':
          'workload: owner\ndynamic:\n  - grant: cloudflare-deploy\n    scriptTags:\n      bouncer: a\n',
      },
    ],
    [
      'transitive chain',
      {
        'plan.yaml': derivedPlan('middle'),
        'middle.yaml': `workload: middle\ndynamic:\n  - grant: cloudflare-deploy\n    scriptTagsFrom: owner\n`,
        'owner.yaml':
          'workload: owner\ndynamic:\n  - grant: cloudflare-deploy\n    scriptTags:\n      bouncer: a\n',
      },
    ],
  ])('rejects invalid scriptTagsFrom: %s', (_, sources) => {
    expect(() => parsePolicySources(sources)).toThrow();
  });

  it.each([
    [
      'array',
      'workload: owner\ndynamic:\n  - grant: cloudflare-deploy\n    scriptTags:\n      - a\n',
    ],
    ['string', 'workload: owner\ndynamic:\n  - grant: cloudflare-deploy\n    scriptTags: a\n'],
  ])('rejects non-object owner scriptTags (%s) with a scriptTags error', (_, owner) => {
    expect(() =>
      parsePolicySources({ 'plan.yaml': derivedPlan('owner'), 'owner.yaml': owner })
    ).toThrow(/has no valid scriptTags/);
  });

  it('rejects a transitive scriptTagsFrom chain when the owner and intermediate policies precede the leaf', () => {
    const sources = {
      'owner.yaml': `workload: owner\ndynamic:\n  - grant: cloudflare-deploy\n    scriptTags:\n      bouncer: a\n`,
      'middle.yaml': `workload: middle\ndynamic:\n  - grant: cloudflare-deploy\n    scriptTagsFrom: owner\n`,
      'plan.yaml': derivedPlan('middle'),
    };
    expect(() => parsePolicySources(sources)).toThrow(
      /scriptTagsFrom cannot chain through derived workload middle/
    );
  });

  it('keeps the identity digest of a policy that requires a protected ref', async () => {
    const sources = shippedPolicySources();
    const source = sources['ci-deploy-sts.yaml'];
    if (source === undefined) throw new Error('missing ci-deploy-sts.yaml');
    const unpinned = source.replace('  requireRefProtected: true\n', '');
    expect(unpinned).not.toBe(source);
    const digest = async (text: string) => {
      const policy = loadPolicies({ ...sources, 'ci-deploy-sts.yaml': text }).get(
        'production',
        'ci-deploy-sts'
      );
      if (policy === null) throw new Error('missing ci-deploy-sts');
      return policyIdentityDigest(policy);
    };
    // A digest change would revoke every live deploy token minted under the policy.
    expect(await digest(source)).toBe(await digest(unpinned));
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
    for (const [file, document] of Object.entries(parsePolicySources(shippedPolicySources()))) {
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

  it('grants no bundle secrets to the KiloClaw sender Workers, which mint STS tokens only', () => {
    const policies = loadPolicies(shippedPolicySources());
    for (const workload of [
      'kiloclaw-billing',
      'cloudflare-gmail-push',
      'kiloclaw-inbound-email',
    ]) {
      const policy = policies.get('production', workload);
      if (policy === null) throw new Error(`${workload}: missing production policy`);
      expect(policy.secrets, workload).toEqual([]);
    }
  });

  it('keeps user-data-export R2 credentials local to its own folder', () => {
    const policies = loadPolicies(shippedPolicySources());
    const policy = policies.get('production', 'user-data-export');
    if (policy === null) throw new Error('user-data-export: missing production policy');
    const r2Secrets = ['R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY'];
    expect(policy.localOnlySecrets).toEqual(r2Secrets);
    expect(policyFileProblems(policy)).toEqual([]);
    const path = bundleFolder(policy).path;
    expect(path).toBe('/workloads/user-data-export');
    const entry = (folder: string, name: string) => ({
      path: folder,
      name,
      value: `${folder}:${name}`,
      id: `${folder}/${name}`,
      version: 1,
    });
    const shared: FolderCopy = {
      entries: policy.secrets.map(name => entry('/shared', name)),
      refused: [],
    };
    const resolve = (entries: FolderCopy['entries']) =>
      resolveWorkloadSecrets(
        path,
        policy.secrets,
        { entries, refused: [] },
        shared,
        policy.aliases,
        policy.localOnlySecrets
      );
    const served = resolve(r2Secrets.map(name => entry(path, name)));
    expect(served.missing).toEqual([]);
    for (const name of r2Secrets) {
      expect(served.secrets[name]).toMatchObject({ value: `${path}:${name}`, source: 'own' });
    }
    expect(served.secrets.NEXTAUTH_SECRET).toMatchObject({
      value: '/shared:NEXTAUTH_SECRET',
      source: 'shared',
    });
    expect(served.secrets.USER_DATA_EXPORT_DISPATCH_SECRET).toMatchObject({
      value: '/shared:USER_DATA_EXPORT_DISPATCH_SECRET',
      source: 'shared',
    });
    const withoutOwn = resolve([]);
    expect(withoutOwn.missing).toEqual(r2Secrets);
    for (const name of r2Secrets) {
      expect(withoutOwn.secrets).not.toHaveProperty(name);
      expect(checkProductionWriteTarget([policy], '/shared', name)).toEqual({
        ok: false,
        reason: 'undeclared_in_production_policy',
      });
      expect(checkProductionWriteTarget([policy], path, name)).toEqual({ ok: true });
    }
    expect(checkProductionWriteTarget([policy], '/shared', 'NEXTAUTH_SECRET')).toEqual({
      ok: true,
    });
  });

  it('grants only the assigned bundle secrets to each KWF workload', () => {
    const policies = loadPolicies(shippedPolicySources());
    const slackOnly = ['KWF_SLACK_ALERT_WEBHOOK_URL'];
    const scannerOnly = [
      'KWF_ORCAROUTER_API_KEY',
      'KWF_SLACK_ALERT_WEBHOOK_URL',
      'KWF_SLACK_FEED_WEBHOOK_URL',
    ];
    const secretsOf = (workload: string) => {
      const policy = policies.get('production', workload);
      if (policy === null) throw new Error(`${workload}: missing production policy`);
      return policy.secrets;
    };
    for (const workload of [
      'kwf-e2e-runner',
      'kwf-publisher',
      'kwf-fixer-launcher',
      'kwf-scanner',
      'kwf-fixer',
      'kwf-webhook',
      'kwf-incident-tick',
      'ci-kwf-infra-drift',
    ]) {
      expect(secretsOf(workload), workload).toBeDefined();
    }
    expect(secretsOf('kwf-e2e-runner')).toEqual([
      'KWF_E2E_WEB_PASSKEY_JSON',
      'KWF_E2E_EXT_PASSKEY_JSON',
      'KWF_E2E_MOBILE_ATTESTATION_PRIVATE_KEY_PEM',
    ]);
    const e2ePolicy = policies.get('production', 'kwf-e2e-runner');
    if (e2ePolicy === null) throw new Error('kwf-e2e-runner: missing production policy');
    expect(e2ePolicy.localOnlySecrets).toEqual([
      'KWF_E2E_WEB_PASSKEY_JSON',
      'KWF_E2E_EXT_PASSKEY_JSON',
      'KWF_E2E_MOBILE_ATTESTATION_PRIVATE_KEY_PEM',
    ]);
    const e2ePath = bundleFolder(e2ePolicy).path;
    expect(e2ePath).toBe('/workloads/kwf-e2e-runner');
    const sharedOnly: FolderCopy = {
      entries: e2ePolicy.secrets.map(name => ({
        path: '/shared',
        name,
        value: `/shared:${name}`,
        id: `/shared/${name}`,
        version: 1,
      })),
      refused: [],
    };
    const e2eResolved = resolveWorkloadSecrets(
      e2ePath,
      e2ePolicy.secrets,
      { entries: [], refused: [] },
      sharedOnly,
      e2ePolicy.aliases,
      e2ePolicy.localOnlySecrets
    );
    expect(e2eResolved.secrets).toEqual({});
    expect(e2eResolved.missing).toEqual([
      'KWF_E2E_WEB_PASSKEY_JSON',
      'KWF_E2E_EXT_PASSKEY_JSON',
      'KWF_E2E_MOBILE_ATTESTATION_PRIVATE_KEY_PEM',
    ]);
    for (const forbidden of [
      'KWF_GITHUB_PAT',
      'KWF_GPG_SIGNING_KEY',
      'KWF_GITHUB_WEBHOOK_SECRET',
      'KWF_EVGENY_REVIEW_SECRET',
      'KWF_SLACK_ALERT_WEBHOOK_URL',
    ]) {
      expect(
        secretsOf('kwf-e2e-runner'),
        `kwf-e2e-runner must not hold ${forbidden}`
      ).not.toContain(forbidden);
    }
    expect(secretsOf('kwf-webhook')).toEqual([
      'KWF_GITHUB_WEBHOOK_SECRET',
      'KWF_AXIOM_INTAKE_TOKEN',
      'KWF_O11Y_INTAKE_TOKEN',
      'KWF_SENTRY_INTAKE_SECRET',
    ]);
    expect(secretsOf('kwf-incident-tick')).toEqual([
      'KWF_SLACK_ALERT_WEBHOOK_URL',
      'KWF_AXIOM_ANNOTATIONS_READ_TOKEN',
      'KWF_AXIOM_PLATFORM_AUDIT_TOKEN',
    ]);
    expect(secretsOf('kwf-publisher')).toEqual([
      'KWF_GPG_SIGNING_KEY',
      'KWF_SLACK_ALERT_WEBHOOK_URL',
    ]);
    expect(secretsOf('kwf-publisher')).not.toContain('KWF_GITHUB_PAT');
    expect(secretsOf('kwf-fixer-launcher')).toEqual([
      'KWF_EVGENY_REVIEW_SECRET',
      'KWF_SLACK_ALERT_WEBHOOK_URL',
      'KWF_SLACK_FEED_WEBHOOK_URL',
    ]);
    expect(secretsOf('kwf-scanner')).toEqual(scannerOnly);

    for (const workload of ['kwf-fixer', 'ci-kwf-infra-drift']) {
      expect(secretsOf(workload)).toEqual(slackOnly);
      for (const forbidden of [
        'KWF_GITHUB_PAT',
        'KWF_GPG_SIGNING_KEY',
        'KWF_GITHUB_WEBHOOK_SECRET',
      ]) {
        expect(secretsOf(workload), `${workload} must not hold ${forbidden}`).not.toContain(
          forbidden
        );
      }
    }
    for (const workload of ['kwf-fixer-launcher', 'kwf-incident-tick']) {
      for (const forbidden of [
        'KWF_GITHUB_PAT',
        'KWF_GPG_SIGNING_KEY',
        'KWF_GITHUB_WEBHOOK_SECRET',
      ]) {
        expect(secretsOf(workload), `${workload} must not hold ${forbidden}`).not.toContain(
          forbidden
        );
      }
    }
  });

  it('grants kwf-readonly read-only tokens to the KWF workloads on the three installed repositories', () => {
    const policies = loadPolicies(shippedPolicySources());
    const repositories = ['Kilo-Org/cloud', 'Kilo-Org/bouncer', 'Kilo-Org/kilocode'];
    const ciRepos: Record<string, true> = {
      'Kilo-Org/cloud': true,
      'Kilo-Org/bouncer': true,
    };
    const readPermissions: Record<string, string> = {
      contents: 'read',
      pull_requests: 'read',
    };
    const fixerPermissions: Record<string, string> = {
      ...readPermissions,
      checks: 'read',
      statuses: 'read',
    };
    const expected: Record<string, { maxPerHour: number; permissions: Record<string, string> }> = {
      'kwf-scanner': { maxPerHour: 60, permissions: readPermissions },
      'kwf-fixer-launcher': { maxPerHour: 120, permissions: fixerPermissions },
      'kwf-fixer': { maxPerHour: 240, permissions: fixerPermissions },
    };
    for (const [workload, { maxPerHour, permissions }] of Object.entries(expected)) {
      const policy = policies.get('production', workload);
      if (policy === null) throw new Error(`${workload}: missing production policy`);
      expect(githubAppTokenGrants(policy), workload).toEqual(
        repositories.map(repository => ({
          grant: 'github-app-token',
          installation: 'kwf-readonly',
          repositories: [repository],
          permissions: ciRepos[repository] ? { actions: 'read', ...permissions } : permissions,
          maxPerHour,
        }))
      );
    }
  });

  it('limits incident tick to deployment reads and separates webhook runner and PR tokens on cloud', () => {
    const policies = loadPolicies(shippedPolicySources());
    const tick = policies.get('production', 'kwf-incident-tick');
    const webhook = policies.get('production', 'kwf-webhook');
    if (tick === null || webhook === null) throw new Error('missing production KWF policy');
    const tickGrants = githubAppTokenGrants(tick);
    expect(tickGrants).toEqual([
      {
        grant: 'github-app-token',
        installation: 'kwf-readonly',
        repositories: ['Kilo-Org/cloud'],
        permissions: { contents: 'read', deployments: 'read' },
        maxPerHour: 60,
      },
    ]);
    for (const grant of tickGrants) {
      expect(Object.values(grant.permissions).every(level => level === 'read')).toBe(true);
    }
    expect(webhook.secrets).not.toContain('KILO_KWF_GH_RUNNER_APP_PRIVATE_KEY');
    expect(githubAppTokenGrants(webhook)).toEqual([
      {
        grant: 'github-app-token',
        installation: 'kilo-kwf-gh-runner',
        repositories: ['Kilo-Org/cloud'],
        permissions: {
          actions: 'write',
          organization_self_hosted_runners: 'write',
        },
        maxPerHour: 120,
      },
      {
        grant: 'github-app-token',
        installation: 'kwf-readonly',
        repositories: ['Kilo-Org/cloud'],
        permissions: { contents: 'read', pull_requests: 'read' },
        maxPerHour: 60,
      },
    ]);
  });

  it('rejects duplicate cloud grants outside the pinned webhook pair', () => {
    const webhook = loadPolicies(shippedPolicySources()).get('production', 'kwf-webhook');
    if (webhook === null) throw new Error('missing production webhook policy');
    const [runner, read] = githubAppTokenGrants(webhook);
    if (!runner || !read) throw new Error('missing webhook grants');
    const duplicate =
      'dynamic github-app-token: repository Kilo-Org/cloud appears in more than one grant';
    expect(policyFileProblems({ ...webhook, workload: 'another-workload' })).toContain(duplicate);
    expect(policyFileProblems({ ...webhook, dynamic: [read, read] })).toContain(duplicate);
    expect(
      policyFileProblems({
        ...webhook,
        dynamic: [runner, { ...read, permissions: { ...read.permissions, actions: 'read' } }],
      })
    ).toContain(duplicate);
  });

  it('grants kwf-e2e-runner read-only actions, contents, deployments, and pull_requests tokens on cloud', () => {
    const policies = loadPolicies(shippedPolicySources());
    const e2e = policies.get('production', 'kwf-e2e-runner');
    if (e2e === null) throw new Error('kwf-e2e-runner: missing production policy');
    const e2eGrants = githubAppTokenGrants(e2e);
    expect(e2eGrants).toEqual([
      {
        grant: 'github-app-token',
        installation: 'kwf-readonly',
        repositories: ['Kilo-Org/cloud'],
        permissions: {
          actions: 'read',
          contents: 'read',
          deployments: 'read',
          pull_requests: 'read',
        },
        maxPerHour: 30,
      },
    ]);
    for (const grant of e2eGrants) {
      expect(Object.values(grant.permissions).every(level => level === 'read')).toBe(true);
    }
  });

  it('keeps the publisher cloud checks token separate from the three PR grants', () => {
    const policies = loadPolicies(shippedPolicySources());
    const policy = policies.get('production', 'kwf-publisher');
    if (policy === null) throw new Error('kwf-publisher: missing production policy');
    expect(policy.secrets).toEqual(['KWF_GPG_SIGNING_KEY', 'KWF_SLACK_ALERT_WEBHOOK_URL']);
    expect(policy.secrets).not.toContain('KWF_GITHUB_PAT');
    expect(policy.secrets).not.toContain('KWF_PUBLISHER_APP_PRIVATE_KEY');
    const basePermissions: Record<string, string> = {
      contents: 'write',
      pull_requests: 'write',
      issues: 'write',
      checks: 'read',
      statuses: 'read',
    };
    const ciRepos: Record<string, true> = {
      'Kilo-Org/cloud': true,
      'Kilo-Org/bouncer': true,
    };
    expect(githubAppTokenGrants(policy)).toEqual([
      ...['Kilo-Org/cloud', 'Kilo-Org/bouncer', 'Kilo-Org/kilocode'].map(repository => ({
        grant: 'github-app-token',
        installation: 'kwf-publisher',
        repositories: [repository],
        permissions: ciRepos[repository]
          ? { ...basePermissions, workflows: 'write' }
          : basePermissions,
        maxPerHour: 240,
      })),
      {
        grant: 'github-app-token',
        installation: 'kwf-publisher',
        repositories: ['Kilo-Org/cloud'],
        permissions: { checks: 'write' },
        maxPerHour: 240,
      },
    ]);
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
          scopes: ['uts:grants.live.read'],
          secrets: KWF_SECRETS,
        },
      ]);
    }
  );

  it('declares no NEXT_PUBLIC_* secret name or alias in any shipped policy', () => {
    for (const [file, document] of Object.entries(parsePolicySources(shippedPolicySources()))) {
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

describe('vercel target registry cross-validation', () => {
  function vercelIdentitySources(): VercelIdentityValidationInput {
    const targetsDocument = parseYaml(
      readFileSync(join(repoRoot, 'config/env/targets.yaml'), 'utf8')
    ) as { targets?: Record<string, Record<string, unknown>> };
    const targets = Object.entries(targetsDocument.targets ?? {})
      .filter(([, target]) => target.kind === 'vercel')
      .map(([id, target]) => ({
        id,
        projectName: typeof target.projectName === 'string' ? target.projectName : '',
        projectId: typeof target.projectId === 'string' ? target.projectId : '',
        teamId: typeof target.teamId === 'string' ? target.teamId : '',
      }));

    const policies: VercelPolicyIdentity[] = Object.entries(
      parsePolicySources(shippedPolicySources())
    ).flatMap(([file, document]) => {
      const parsed = PolicySchema.safeParse(document);
      if (!parsed.success) throw new Error(`${file}: ${z.prettifyError(parsed.error)}`);
      const identity = parsed.data.identity;
      return identity.kind === 'vercel-oidc'
        ? [
            {
              file,
              teamId: identity.teamId,
              projectId: identity.projectId,
              projectName: identity.projectName,
            },
          ]
        : [];
    });

    const githubDocument = parseYaml(
      readFileSync(join(repoRoot, 'config/env/github.yaml'), 'utf8')
    ) as { vars?: Record<string, { production?: unknown } | undefined> };
    const githubEnvProduction = Object.fromEntries(
      Object.entries(githubDocument.vars ?? {}).map(([name, entry]) => [
        name,
        typeof entry?.production === 'string' ? entry.production : undefined,
      ])
    );

    const actionDocument = parseYaml(
      readFileSync(join(repoRoot, '.github/actions/vercel-oidc-token/action.yml'), 'utf8')
    ) as { inputs?: Record<string, { default?: unknown } | undefined> };
    const actionDefaultInput = actionDocument.inputs?.['team-id']?.default;
    const actionDefaultTeamId =
      typeof actionDefaultInput === 'string' ? actionDefaultInput : undefined;

    const workflowDir = join(repoRoot, '.github/workflows');
    const workflowIdentifiers = readdirSync(workflowDir)
      .filter(file => /\.ya?ml$/.test(file))
      .sort()
      .flatMap(file => {
        const source = readFileSync(join(workflowDir, file), 'utf8');
        return findVercelIdentifiers(source).map(identifier => ({ file, identifier }));
      });

    return {
      targets,
      policies,
      githubEnvProduction,
      actionDefaultTeamId,
      workflowIdentifiers,
    };
  }

  it('keeps every Vercel team and project identifier consistent with config/env/targets.yaml', () => {
    expect(vercelIdentityProblems(vercelIdentitySources())).toEqual([]);
  });

  it('scans workflow identifiers with the shared 4-64 character suffix bounds', () => {
    const source = [
      'team_id=ignored',
      'team_abc ignored',
      'prj_abc ignored',
      'team_' + 'a'.repeat(65) + ' ignored',
      'prj_' + 'a'.repeat(65) + ' ignored',
      'team_' + 'a'.repeat(4),
      'prj_' + 'a'.repeat(64),
    ].join('\n');
    expect(findVercelIdentifiers(source)).toEqual([
      'team_' + 'a'.repeat(4),
      'prj_' + 'a'.repeat(64),
    ]);
  });

  it('rejects target and policy identities outside the shared 4-64 character suffix bounds', () => {
    const base = vercelIdentitySources();
    for (const target of [
      { field: 'teamId', value: 'team_abc' },
      { field: 'projectId', value: 'prj_abc' },
      { field: 'teamId', value: 'team_' + 'a'.repeat(65) },
      { field: 'projectId', value: 'prj_' + 'a'.repeat(65) },
    ]) {
      const problems = vercelIdentityProblems({
        ...base,
        targets: base.targets.map(item => ({ ...item, [target.field]: target.value })),
      });
      expect(problems).toEqual(
        expect.arrayContaining([expect.stringContaining(`invalid ${target.field}`)])
      );
    }

    const policyIdentity = {
      kind: 'vercel-oidc',
      teamSlug: 'example-team',
      teamId: 'team_' + 'a'.repeat(4),
      projectId: 'prj_' + 'a'.repeat(4),
      projectName: 'example-project',
      environments: ['production'],
    };
    expect(VercelIdentitySchema.safeParse(policyIdentity).success).toBe(true);
    expect(
      VercelIdentitySchema.safeParse({
        ...policyIdentity,
        teamId: 'team_' + 'a'.repeat(64),
        projectId: 'prj_' + 'a'.repeat(64),
      }).success
    ).toBe(true);
    for (const field of ['teamId', 'projectId'] as const) {
      const prefix = field === 'teamId' ? 'team_' : 'prj_';
      for (const length of [3, 65]) {
        const result = VercelIdentitySchema.safeParse({
          ...policyIdentity,
          [field]: prefix + 'a'.repeat(length),
        });
        expect(result.success).toBe(false);
      }
    }
  });

  it('reports registry, policy, env, action and workflow drift', () => {
    const base = vercelIdentitySources();
    const gateway = base.targets.find(target => target.projectName === 'kilocode-ai-gateway');
    if (gateway === undefined) throw new Error('missing kilocode-ai-gateway target');

    const driftedTargets = base.targets.map(target =>
      target.projectName === gateway.projectName
        ? { ...target, projectId: 'prj_DriftedGatewayProjectId000000' }
        : target
    );
    const targetDrift = vercelIdentityProblems({ ...base, targets: driftedTargets });
    expect(targetDrift).toEqual(
      expect.arrayContaining([
        expect.stringContaining('ai-gateway.yaml'),
        expect.stringContaining('VERCEL_PROJECT_ID_AI_GATEWAY'),
      ])
    );

    const policy = base.policies[0];
    if (policy === undefined) throw new Error('missing vercel policy');
    const policyTeamDrift = vercelIdentityProblems({
      ...base,
      policies: base.policies.map(item =>
        item === policy ? { ...item, teamId: 'team_DriftedPolicyTeamId000000' } : item
      ),
    });
    expect(policyTeamDrift).toEqual(
      expect.arrayContaining([expect.stringContaining(`${policy.file}: vercel policy teamId`)])
    );

    const orgDrift = vercelIdentityProblems({
      ...base,
      githubEnvProduction: {
        ...base.githubEnvProduction,
        VERCEL_ORG_ID: 'team_DriftedOrgId00000000000000',
      },
    });
    expect(orgDrift).toEqual(
      expect.arrayContaining([expect.stringContaining('VERCEL_ORG_ID production')])
    );

    const actionDrift = vercelIdentityProblems({
      ...base,
      actionDefaultTeamId: 'team_DriftedActionTeamId00000000',
    });
    expect(actionDrift).toEqual(
      expect.arrayContaining([
        expect.stringContaining('.github/actions/vercel-oidc-token/action.yml team-id default'),
      ])
    );

    const legacyProjectDrift = vercelIdentityProblems({
      ...base,
      githubEnvProduction: {
        ...base.githubEnvProduction,
        VERCEL_PROJECT_ID: 'prj_DriftedLegacyProjectId000000',
      },
    });
    expect(legacyProjectDrift).toEqual(
      expect.arrayContaining([expect.stringContaining('VERCEL_PROJECT_ID production')])
    );

    const uncoveredProjectVar = vercelIdentityProblems({
      ...base,
      githubEnvProduction: {
        ...base.githubEnvProduction,
        VERCEL_PROJECT_ID_UNREGISTERED: 'prj_Unregistered000000000',
      },
    });
    expect(uncoveredProjectVar).toEqual(
      expect.arrayContaining([expect.stringContaining('VERCEL_PROJECT_ID_UNREGISTERED')])
    );

    const duplicateRegistry = vercelIdentityProblems({
      ...base,
      targets: [
        ...base.targets,
        {
          id: 'vercel:duplicate-gateway',
          projectName: 'duplicate-gateway',
          projectId: gateway.projectId,
          teamId: gateway.teamId,
        },
      ],
    });
    expect(duplicateRegistry).toEqual(
      expect.arrayContaining([expect.stringContaining('duplicates projectId')])
    );

    const workflowDrift = vercelIdentityProblems({
      ...base,
      workflowIdentifiers: [
        ...base.workflowIdentifiers,
        { file: 'drift.yml', identifier: 'prj_Unregistered000000000' },
      ],
    });
    expect(workflowDrift).toEqual(expect.arrayContaining([expect.stringContaining('drift.yml')]));

    const landing = base.policies.find(item => item.projectName === 'kilocode-landing');
    if (landing === undefined) throw new Error('missing kilocode-landing policy');
    const unregisteredPolicyIdentifierDrift = vercelIdentityProblems({
      ...base,
      workflowIdentifiers: [
        ...base.workflowIdentifiers,
        { file: 'drift.yml', identifier: landing.projectId },
      ],
    });
    expect(unregisteredPolicyIdentifierDrift).toEqual(
      expect.arrayContaining([expect.stringContaining('drift.yml')])
    );
  });
});

describe('lazy policy index', () => {
  it('isolates overlapping policy identity digests from failed reads', async () => {
    const policy = loadPolicyDocuments(compiledPolicies, { lazy: true }).get('production', 'web');
    if (policy === null) throw new Error('missing fixture policy');
    const failed = Promise.withResolvers<ArrayBuffer>();
    const digest = vi.spyOn(crypto.subtle, 'digest').mockImplementationOnce(() => failed.promise);
    try {
      const first = policyIdentityDigest(policy);
      const second = policyIdentityDigest(policy);
      const rejected = expect(first).rejects.toThrow('digest failed');
      const resolvedDigest = expect(second).resolves.toMatch(/^[A-Za-z0-9_-]{43}$/);
      failed.reject(new Error('digest failed'));
      await Promise.all([rejected, resolvedDigest]);
      const resolved = await second;
      await expect(policyIdentityDigest(policy)).resolves.toBe(resolved);
      expect(digest).toHaveBeenCalledTimes(2);
    } finally {
      digest.mockRestore();
    }
  });

  it('includes requireRefProtected in mintPolicyIdentityDigest without changing policyIdentityDigest', async () => {
    const base = loadPolicyDocuments(compiledPolicies, { lazy: true })
      .all()
      .find(policy => policy.identity.kind === 'github-oidc');
    if (base === undefined || base.identity.kind !== 'github-oidc') {
      throw new Error('missing github-oidc fixture policy');
    }
    const unprotected = {
      ...base,
      identity: { ...base.identity, requireRefProtected: undefined },
    };
    const protectedPolicy = {
      ...base,
      identity: { ...base.identity, requireRefProtected: true as const },
    };
    expect(await policyIdentityDigest(unprotected)).toBe(
      await policyIdentityDigest(protectedPolicy)
    );
    expect(await mintPolicyIdentityDigest(unprotected)).not.toBe(
      await mintPolicyIdentityDigest(protectedPolicy)
    );
  });

  it('pins runnerEnvironments in mintPolicyIdentityDigest without changing policyIdentityDigest', async () => {
    const base = loadPolicyDocuments(compiledPolicies, { lazy: true })
      .all()
      .find(policy => policy.identity.kind === 'github-oidc');
    if (base === undefined || base.identity.kind !== 'github-oidc') {
      throw new Error('missing github-oidc fixture policy');
    }
    const withRunners = (
      runnerEnvironments: Array<'github-hosted' | 'self-hosted'> | undefined
    ) => ({
      ...base,
      identity: { ...base.identity, runnerEnvironments },
    });
    const absent = withRunners(undefined);
    const githubHosted = withRunners(['github-hosted']);
    const selfHosted = withRunners(['self-hosted']);
    const both = withRunners(['github-hosted', 'self-hosted']);

    const stable = await Promise.all(
      [absent, githubHosted, selfHosted, both].map(policyIdentityDigest)
    );
    expect(new Set(stable)).toEqual(new Set([stable[0]]));

    const minted = await Promise.all(
      [absent, githubHosted, selfHosted, both].map(mintPolicyIdentityDigest)
    );
    expect(new Set(minted).size).toBe(4);

    const reversedInput: Array<'github-hosted' | 'self-hosted'> = ['self-hosted', 'github-hosted'];
    const reversedPolicy = withRunners(reversedInput);
    expect(await mintPolicyIdentityDigest(reversedPolicy)).toBe(minted[3]);
    expect(reversedInput).toEqual(['self-hosted', 'github-hosted']);
  });

  it('matches the eager index for every workload, environment and issuer', async () => {
    const eager = loadPolicies(shippedPolicySources());
    const lazy = loadPolicyDocuments(compiledPolicies as Record<string, unknown>, {
      lazy: true,
    });
    const workloads = eager.all().map(policy => policy.workload);
    for (const workload of workloads) {
      expect(lazy.has(workload)).toBe(true);
      for (const environment of ['development', 'production'] as const) {
        expect(lazy.get(environment, workload)).toEqual(eager.get(environment, workload));
        expect(await lazy.workloadHash(environment, workload)).toBe(
          await eager.workloadHash(environment, workload)
        );
      }
    }
    expect(lazy.has('no-such-workload')).toBe(false);
    expect(lazy.get('production', 'no-such-workload')).toBeNull();

    // Fast raw-issuer lookup deep-equals filtering the fully validated policies.
    const issuers = new Set<string>([
      'https://unknown.example/tenant',
      'https://oidc.vercel.com/no-such-team',
      'https://token.actions.githubusercontent.com',
      'https://accounts.google.com',
    ]);
    for (const policy of eager.all()) {
      const issuer = issuerForPolicyIdentity(policy.identity);
      if (issuer !== null) issuers.add(issuer);
    }
    for (const issuer of issuers) {
      expect(lazy.byIssuer(issuer)).toEqual(
        eager.all().filter(policy => issuerForPolicyIdentity(policy.identity) === issuer)
      );
    }

    expect(lazy.all()).toEqual(eager.all());
    for (const environment of ['development', 'production'] as const) {
      expect(lazy.forEnvironment(environment)).toEqual(eager.forEnvironment(environment));
      expect(lazy.snapshot(environment)).toEqual(eager.snapshot(environment));
      expect(await lazy.hash(environment)).toBe(await eager.hash(environment));
    }
  });

  it('validates only the files a lookup reads on a cold lazy index', () => {
    const documents = compiledPolicies as Record<string, unknown>;
    const files = Object.keys(documents).sort();
    const poisonedFile = files[0] as string;
    const otherWorkload = (files[1] as string).replace(/\.yaml$/, '');
    const poisoned: Record<string, unknown> = {
      ...documents,
      [poisonedFile]: { ...(documents[poisonedFile] as Record<string, unknown>), secrets: 42 },
    };
    const lazy = loadPolicyDocuments(poisoned, { lazy: true });

    // An unrelated workload still serves, and an unknown issuer matches nothing,
    // without the poisoned file ever being parsed.
    expect(lazy.has(otherWorkload)).toBe(true);
    expect(() => lazy.get('production', otherWorkload)).not.toThrow();
    expect(lazy.byIssuer('https://unknown.example/tenant')).toEqual([]);

    const poisonedWorkload = poisonedFile.replace(/\.yaml$/, '');
    expect(() => lazy.has(poisonedWorkload)).toThrow(/does not match the policy schema/);
    expect(() => lazy.all()).toThrow(/does not match the policy schema/);
  });

  it('serves a cold verifier from the lazy issuer lookup without parsing other files', async () => {
    const documents = compiledPolicies as Record<string, unknown>;
    const files = Object.keys(documents).sort();
    const poisonedFile = files[0] as string;
    const poisoned: Record<string, unknown> = {
      ...documents,
      [poisonedFile]: { ...(documents[poisonedFile] as Record<string, unknown>), secrets: 42 },
    };
    const lazy = loadPolicyDocuments(poisoned, { lazy: true });
    const verifier = new IdentityVerifier({
      environment: 'production',
      audience: 'https://sts.example',
      fetch: async () => {
        throw new Error('must not fetch for an unknown issuer');
      },
      policiesForIssuer: issuer => lazy.byIssuer(issuer),
    });
    const segment = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const token = `${segment({ alg: 'RS256', typ: 'JWT' })}.${segment({
      iss: 'https://unknown.example/tenant',
      sub: 'someone',
    })}.signature`;
    await expect(verifier.verify(token)).resolves.toEqual({
      status: 'denied',
      reason: 'identity_rejected',
    });
  });

  it('parses only the matching policy for a verified GitHub token', async () => {
    const documents = compiledPolicies as Record<string, unknown>;
    const targetFile = 'ci-kilocode-release.yaml';
    const poisonedFile = 'ci-kilocode-release-macos.yaml';
    const sibling = documents[poisonedFile];
    if (documents[targetFile] === undefined || sibling === undefined) {
      throw new Error('missing GitHub release policy fixture');
    }
    const lazy = loadPolicyDocuments(
      {
        ...documents,
        [poisonedFile]: { ...(sibling as Record<string, unknown>), secrets: 42 },
      },
      { lazy: true }
    );
    const githubIssuer = 'https://token.actions.githubusercontent.com';
    const provider = await createProvider(githubIssuer, 'https://sts.example');
    const local = providerFetch([provider]);
    const verifier = new IdentityVerifier({
      environment: 'production',
      audience: 'https://sts.example',
      fetch: local.fetch,
      policyIndex: lazy,
    });
    const token = await signToken(provider, {
      sub: 'repo:Kilo-Org/kilocode:environment:release-keys',
      repository_id: '946087422',
      repository_owner_id: '201822503',
      repository: 'Kilo-Org/kilocode',
      environment: 'release-keys',
      ref: 'refs/heads/main',
      ref_protected: 'true',
      event_name: 'workflow_dispatch',
      job_workflow_ref: 'Kilo-Org/kilocode/.github/workflows/publish.yml@refs/heads/main',
      workflow_ref: 'Kilo-Org/kilocode/.github/workflows/publish.yml@refs/heads/main',
      run_id: '9001',
    });
    const parseSpy = vi.spyOn(PolicySchema, 'safeParse');
    try {
      await expect(verifier.verify(token)).resolves.toMatchObject({
        status: 'verified',
        workload: 'ci-kilocode-release',
      });
      expect(parseSpy).toHaveBeenCalledTimes(1);
    } finally {
      parseSpy.mockRestore();
    }
  });

  it('enforces cross-file invariants eagerly at construction even in lazy mode', () => {
    const documents = compiledPolicies as Record<string, Record<string, unknown>>;
    // 1. Duplicate identity binding
    const webDoc = documents['web.yaml'];
    expect(webDoc).toBeDefined();
    expect(() =>
      loadPolicyDocuments(
        {
          ...documents,
          'dup-web.yaml': { ...webDoc, workload: 'dup-web' },
        },
        { lazy: true }
      )
    ).toThrow(/declare the same identity/);

    // 2. Non-dedicated workload claiming a dedicated script tag (sts)
    const deployDoc = documents['ci-deploy-sts.yaml'];
    expect(deployDoc).toBeDefined();
    expect(() =>
      loadPolicyDocuments(
        {
          'rogue-deploy.yaml': {
            ...deployDoc,
            workload: 'rogue-deploy',
            identity: { kind: 'worker-binding' },
          },
        },
        { lazy: true }
      )
    ).toThrow(/maps the sts script tag; only ci-deploy-sts may/);

    // 2b. Non-dedicated workload claiming audit-relay under another tag, or its tag under
    // another script name: both directions stay exclusive to ci-deploy-audit-relay.
    const auditRelayDoc = documents['ci-deploy-audit-relay.yaml'];
    expect(auditRelayDoc).toBeDefined();
    expect(() =>
      loadPolicyDocuments(
        {
          'rogue-audit-relay.yaml': {
            ...auditRelayDoc,
            workload: 'rogue-audit-relay',
            identity: { kind: 'worker-binding' },
          },
        },
        { lazy: true }
      )
    ).toThrow(/maps the audit-relay script tag; only ci-deploy-audit-relay may/);
    expect(() =>
      loadPolicyDocuments(
        {
          'ci-deploy-rogue.yaml': {
            ...auditRelayDoc,
            workload: 'ci-deploy-rogue',
            identity: { kind: 'worker-binding' },
            dynamic: [
              {
                grant: 'cloudflare-deploy',
                maxActive: 1,
                scriptTags: { 'innocent-worker': '154c59e51d944e0bbd17e07a3eb5e334' },
              },
            ],
          },
        },
        { lazy: true }
      )
    ).toThrow(/reserved for ci-deploy-audit-relay/);

    // 2c. Non-dedicated workload claiming internal-read-proxy under another tag, or its tag
    // under another script name: both directions stay exclusive to
    // ci-deploy-internal-read-proxy.
    const internalReadProxyDoc = documents['ci-deploy-internal-read-proxy.yaml'];
    expect(internalReadProxyDoc).toBeDefined();
    expect(() =>
      loadPolicyDocuments(
        {
          'rogue-internal-read-proxy.yaml': {
            ...internalReadProxyDoc,
            workload: 'rogue-internal-read-proxy',
            identity: { kind: 'worker-binding' },
          },
        },
        { lazy: true }
      )
    ).toThrow(/maps the internal-read-proxy script tag; only ci-deploy-internal-read-proxy may/);
    expect(() =>
      loadPolicyDocuments(
        {
          'ci-deploy-rogue.yaml': {
            ...internalReadProxyDoc,
            workload: 'ci-deploy-rogue',
            identity: { kind: 'worker-binding' },
            dynamic: [
              {
                grant: 'cloudflare-deploy',
                maxActive: 1,
                scriptTags: { 'innocent-worker': 'cec5847b0e364a1389272729d561a5cf' },
              },
            ],
          },
        },
        { lazy: true }
      )
    ).toThrow(/reserved for ci-deploy-internal-read-proxy/);

    // 2d. Non-dedicated workload claiming cloud-agent-next under another tag, or its tag
    // under another script name: both directions stay exclusive to
    // ci-deploy-cloud-agent-next.
    const cloudAgentNextDoc = documents['ci-deploy-cloud-agent-next.yaml'];
    expect(cloudAgentNextDoc).toBeDefined();
    expect(() =>
      loadPolicyDocuments(
        {
          'rogue-cloud-agent-next.yaml': {
            ...cloudAgentNextDoc,
            workload: 'rogue-cloud-agent-next',
            identity: { kind: 'worker-binding' },
          },
        },
        { lazy: true }
      )
    ).toThrow(/maps the cloud-agent-next script tag; only ci-deploy-cloud-agent-next may/);
    expect(() =>
      loadPolicyDocuments(
        {
          'ci-deploy-rogue.yaml': {
            ...cloudAgentNextDoc,
            workload: 'ci-deploy-rogue',
            identity: { kind: 'worker-binding' },
            dynamic: [
              {
                grant: 'cloudflare-deploy',
                maxActive: 1,
                scriptTags: { 'innocent-worker': 'c9d11be997b14c28934f5ba5161bfa96' },
              },
            ],
          },
        },
        { lazy: true }
      )
    ).toThrow(/reserved for ci-deploy-cloud-agent-next/);

    // 3. Duplicate Cloudflare script tag across two policies
    const o11yDoc = documents['o11y.yaml'];
    expect(o11yDoc).toBeDefined();
    expect(() =>
      loadPolicyDocuments(
        {
          'dup-tag-a.yaml': {
            ...o11yDoc,
            workload: 'dup-tag-a',
            dynamic: [
              {
                grant: 'cloudflare-deploy',
                maxActive: 1,
                scriptTags: { 'fake-worker': 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
              },
            ],
          },
          'dup-tag-b.yaml': {
            ...o11yDoc,
            workload: 'dup-tag-b',
            dynamic: [
              {
                grant: 'cloudflare-deploy',
                maxActive: 1,
                scriptTags: { 'fake-worker-2': 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
              },
            ],
          },
        },
        { lazy: true }
      )
    ).toThrow(/map the same Cloudflare script tag/);

    // 4. Deploy-token account cap overflow
    expect(() =>
      loadPolicyDocuments(
        {
          ...documents,
          'cap-overflow.yaml': {
            ...o11yDoc,
            workload: 'cap-overflow',
            dynamic: [{ grant: 'cloudflare-deploy', maxActive: 1000 }],
          },
        },
        { lazy: true }
      )
    ).toThrow(/above the environment's share/);

    // 5. Negative maxActive/maxPerRun falls back to full schema validation and fails closed
    expect(() =>
      loadPolicyDocuments(
        {
          ...documents,
          'neg-cap.yaml': {
            ...o11yDoc,
            workload: 'neg-cap',
            dynamic: [{ grant: 'cloudflare-deploy', maxActive: -10 }],
          },
        },
        { lazy: true }
      )
    ).toThrow(/does not match the policy schema/);

    // 6. maxPerRun above the ceiling falls back to full schema validation and fails closed
    expect(() =>
      loadPolicyDocuments(
        {
          ...documents,
          'over-per-run.yaml': {
            ...o11yDoc,
            workload: 'over-per-run',
            dynamic: [{ grant: 'cloudflare-deploy', maxActive: 1, maxPerRun: 65 }],
          },
        },
        { lazy: true }
      )
    ).toThrow(/does not match the policy schema/);

    // 7. Malformed scriptTags falls back to full schema validation and fails closed
    expect(() =>
      loadPolicyDocuments(
        {
          ...documents,
          'bad-script-tags.yaml': {
            ...o11yDoc,
            workload: 'bad-script-tags',
            dynamic: [
              { grant: 'cloudflare-deploy', maxActive: 1, scriptTags: { worker: 'not-an-id' } },
            ],
          },
        },
        { lazy: true }
      )
    ).toThrow(/does not match the policy schema/);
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
