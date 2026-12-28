import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadManifest, ManifestLoadError } from './load';

const tempDirs: string[] = [];

function createTempDir(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'env-config-load-'));
  tempDirs.push(dir);
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content, 'utf8');
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('loadManifest', () => {
  it('loads a single env.yaml file for small repositories', () => {
    const dir = createTempDir({
      'env.yaml': `
version: 1
visibility: private
targets:
  github:repo:
    kind: github-repo
    repository: Kilo-Org/bouncer
  worker:bouncer:
    kind: worker
    wranglerPath: wrangler.jsonc
vars:
  BOUNCER_MODE:
    description: Enforcement mode for bouncer.
    dev: shadow
    production: enforce
    targets:
      - worker:bouncer
  RUNNER_LABEL:
    description: Default CI runner.
    value: blacksmith-4vcpu-ubuntu-2404
    targets:
      - github:repo
`,
    });

    const manifest = loadManifest(path.join(dir, 'env.yaml'));
    expect(manifest.visibility).toBe('private');
    expect(manifest.targets.get('worker:bouncer')?.dev.get('BOUNCER_MODE')?.value).toBe('shadow');
    expect(manifest.targets.get('worker:bouncer')?.production.get('BOUNCER_MODE')?.value).toBe(
      'enforce'
    );
    expect(manifest.targets.get('github:repo')?.production.get('RUNNER_LABEL')?.value).toBe(
      'blacksmith-4vcpu-ubuntu-2404'
    );
  });

  it('loads a multi-file config/env directory with shared fan-out, renames, and defaultTarget', () => {
    const dir = createTempDir({
      'config/env/targets.yaml': `
version: 1
visibility: public
targets:
  vercel:app:
    kind: vercel
    projectName: kilocode-app
    projectId: prj_AAnAlIuYPrpU0aDbT1kdm0ymL7hR
    teamId: team_ItxRShuUkJaEd9GmXMEEgunb
  eas:mobile:
    kind: eas
    projectId: 2cf05e39-90b5-48a5-a8a5-e0b3423cf3f4
  github:repo:
    kind: github-repo
    repository: Kilo-Org/cloud
  worker:uts:
    kind: worker
    wranglerPath: services/uts/wrangler.jsonc
  worker:uts-local:
    kind: worker
    wranglerPath: services/uts/wrangler.jsonc
    wranglerEnv: local
  local:web:
    kind: local
    file: apps/web/.env.development.local
`,
      'config/env/shared.yaml': `
vars:
  POSTHOG_KEY:
    description: PostHog public project key.
    dev: phc_dev_key
    production: phc_prod_key
    allowPublicName: Public PostHog analytics project key bundled in client apps.
    targets:
      - target: vercel:app
        as: NEXT_PUBLIC_POSTHOG_KEY
        only: [production]
      - target: eas:mobile
        as: POSTHOG_API_KEY
  CLOUD_AGENT_NEXT_API_URL:
    description: Cloud Agent Next base URL.
    dev: http://localhost:8794
    production: https://cloud-agent.kiloapps.io
    targets:
      - vercel:app
      - target: local:web
        only: [dev]
        localDerivation:
          kind: url
          service: cloud-agent-next
  DEPLOY_RECONCILER_PAUSED:
    description: Emergency UI toggle to pause the 15-minute deploy reconciler.
    production: 'false'
    targets:
      - github:repo
`,
      'config/env/workers/uts.yaml': `
defaultTarget: worker:uts
vars:
  UTS_ENVIRONMENT:
    description: UTS runtime environment label.
    production: production
`,
    });

    const manifest = loadManifest(path.join(dir, 'config/env'));
    expect(manifest.visibility).toBe('public');
    expect(
      manifest.targets.get('vercel:app')?.production.get('NEXT_PUBLIC_POSTHOG_KEY')?.value
    ).toBe('phc_prod_key');
    expect(manifest.targets.get('vercel:app')?.dev.has('NEXT_PUBLIC_POSTHOG_KEY')).toBe(false);
    expect(manifest.targets.get('eas:mobile')?.production.get('POSTHOG_API_KEY')?.value).toBe(
      'phc_prod_key'
    );
    expect(manifest.targets.get('eas:mobile')?.definition).toMatchObject({
      scope: 'project',
      environments: ['production'],
    });
    expect(
      manifest.targets.get('local:web')?.dev.get('CLOUD_AGENT_NEXT_API_URL')?.localDerivation
    ).toEqual({
      kind: 'url',
      service: 'cloud-agent-next',
    });
    expect(
      manifest.targets.get('github:repo')?.production.get('DEPLOY_RECONCILER_PAUSED')?.value
    ).toBe('false');
    expect(manifest.targets.get('worker:uts')?.production.get('UTS_ENVIRONMENT')?.value).toBe(
      'production'
    );
  });

  it('rejects duplicate physical destinations across distinct target IDs', () => {
    const dupWrangler = createTempDir({
      'env.yaml': `
targets:
  worker:a:
    kind: worker
    wranglerPath: services/uts/wrangler.jsonc
  worker:b:
    kind: worker
    wranglerPath: ./services/uts/wrangler.jsonc
vars:
  FOO:
    description: Demo.
    production: one
    targets: [worker:a]
`,
    });
    expect(() => loadManifest(path.join(dupWrangler, 'env.yaml'))).toThrow(
      /shares physical destination/
    );

    const dupGithubCase = createTempDir({
      'env.yaml': `
targets:
  gh:a:
    kind: github-repo
    repository: Kilo-Org/Cloud
  gh:b:
    kind: github-repo
    repository: kilo-org/cloud
vars:
  FOO:
    description: Demo.
    production: one
    targets: [gh:a]
`,
    });
    expect(() => loadManifest(path.join(dupGithubCase, 'env.yaml'))).toThrow(
      /shares physical destination/
    );

    const dupGithubEnvCase = createTempDir({
      'env.yaml': `
targets:
  gh:a:
    kind: github-env
    repository: Kilo-Org/cloud
    environment: Production
  gh:b:
    kind: github-env
    repository: Kilo-Org/cloud
    environment: production
vars:
  FOO:
    description: Demo.
    production: one
    targets: [gh:a]
`,
    });
    expect(() => loadManifest(path.join(dupGithubEnvCase, 'env.yaml'))).toThrow(
      /shares physical destination/
    );
  });

  it('rejects path traversal, GITHUB_ prefix, empty EAS values, and redacts YAML source errors', () => {
    const escapeDir = createTempDir({
      'env.yaml': `
targets:
  worker:bad:
    kind: worker
    wranglerPath: ../outside/wrangler.jsonc
vars:
  FOO:
    description: Demo.
    production: one
    targets: [worker:bad]
`,
    });
    expect(() => loadManifest(path.join(escapeDir, 'env.yaml'))).toThrow(ManifestLoadError);

    const ghReservedDir = createTempDir({
      'env.yaml': `
targets:
  github:repo:
    kind: github-repo
    repository: Kilo-Org/cloud
vars:
  GITHUB_CUSTOM:
    description: Reserved GitHub prefix.
    production: nope
    targets: [github:repo]
`,
    });
    expect(() => loadManifest(path.join(ghReservedDir, 'env.yaml'))).toThrow(
      /cannot start with 'GITHUB_'/
    );

    const emptyEasDir = createTempDir({
      'env.yaml': `
targets:
  eas:mobile:
    kind: eas
    projectId: 2cf05e39-90b5-48a5-a8a5-e0b3423cf3f4
vars:
  EMPTY_EAS:
    description: Empty EAS value.
    production: ""
    targets: [eas:mobile]
`,
    });
    expect(() => loadManifest(path.join(emptyEasDir, 'env.yaml'))).toThrow(
      /cannot have an empty string value/
    );

    const badYamlDir = createTempDir({
      'env.yaml': 'vars:\n  SECRET_TEXT: [unclosed_super_sensitive_marker_xyz\n',
    });
    try {
      loadManifest(path.join(badYamlDir, 'env.yaml'));
      expect.unreachable('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(ManifestLoadError);
      expect((error as Error).message).not.toContain('unclosed_super_sensitive_marker_xyz');
    }

    const manualDir = createTempDir({
      'env.yaml': `
targets:
  github:repo:
    kind: github-repo
    repository: Kilo-Org/cloud
vars:
  LEGACY_MANUAL:
    description: Manual exemption field was removed from the schema.
    production: 'false'
    manual: true
    targets:
      - github:repo
`,
    });
    expect(() => loadManifest(path.join(manualDir, 'env.yaml'))).toThrow(ManifestLoadError);
  });

  it.each([
    ['scope: shared', /shared scope requires accountName/],
    ['environments: []', /environments/],
    ['environments: [staging]', /environments\.0/],
    ['environments: [production, production]', /environments must be unique/],
  ] as const)('rejects invalid EAS target metadata: %s', (metadata, error) => {
    const dir = createTempDir({
      'env.yaml': `
targets:
  eas:test:
    kind: eas
    projectId: 2cf05e39-90b5-48a5-a8a5-e0b3423cf3f4
    ${metadata}
`,
    });
    expect(() => loadManifest(path.join(dir, 'env.yaml'))).toThrow(error);
  });

  it('identifies EAS shared destinations by owner and unordered environment set, not project', () => {
    const dir = createTempDir({
      'env.yaml': `
targets:
  eas:shared:
    kind: eas
    projectId: 2cf05e39-90b5-48a5-a8a5-e0b3423cf3f4
    accountName: kilocode
    scope: shared
    environments: [production, preview]
  eas:duplicate:
    kind: eas
    projectId: 6aec83f4-4f82-45bb-9468-907356d2d65f
    accountName: kilocode
    scope: shared
    environments: [preview, production]
`,
    });
    expect(() => loadManifest(path.join(dir, 'env.yaml'))).toThrow(/shares physical destination/);
  });

  it.each([
    { environments: '[development, production, preview]', scope: 'project', overlaps: true },
    { environments: '[preview, development]', scope: 'project', overlaps: false },
    { environments: '[development, production, preview]', scope: 'shared', overlaps: false },
  ])('checks EAS aliases: $scope $environments', ({ environments, scope, overlaps }) => {
    const projectId = '2cf05e39-90b5-48a5-a8a5-e0b3423cf3f4';
    const dir = createTempDir({
      'env.yaml': `
targets:
  eas:mobile:
    kind: eas
    projectId: ${projectId}
  eas:other:
    kind: eas
    projectId: ${projectId}
    scope: ${scope}
    accountName: kilocode
    environments: ${environments}
vars:
  CI:
    description: Enables CI behavior.
    production: '1'
    targets: [eas:mobile]
  OTHER_CI:
    description: Sets CI behavior for another target.
    production: '0'
    targets:
      - target: eas:other
        as: CI
`,
    });
    const manifestPath = path.join(dir, 'env.yaml');
    if (overlaps) {
      expect(() => loadManifest(manifestPath)).toThrow(
        /EAS key 'CI' on 'eas:other' overlaps 'eas:mobile' in 'production'/
      );
    } else {
      const manifest = loadManifest(manifestPath);
      expect(manifest.targets.get('eas:mobile')?.production.get('CI')?.value).toBe('1');
      expect(manifest.targets.get('eas:other')?.production.get('CI')?.value).toBe('0');
    }
  });

  it('loads the checked-in EAS manifest with all 15 plaintext bindings split across their owners', () => {
    const manifest = loadManifest(path.join(import.meta.dirname, '../../../config/env'));
    const easTargets = [...manifest.targets.values()].filter(
      target => target.definition.kind === 'eas'
    );
    expect(
      Object.fromEntries(
        easTargets.map(target => [target.id, [...target.production.keys()].sort()])
      )
    ).toEqual({
      'eas:mobile': ['GOOGLE_PLAY_INTEGRITY_PROJECT_NUMBER'],
      'eas:mobile-all': ['CI', 'GOOGLE_IOS_CLIENT_ID', 'GOOGLE_WEB_CLIENT_ID'],
      'eas:shared': [
        'API_BASE_URL',
        'APPSFLYER_APP_ID',
        'APPSFLYER_DEV_KEY',
        'CLOUD_AGENT_WS_URL',
        'EVENT_SERVICE_URL',
        'KILO_CHAT_URL',
        'NOTIFICATIONS_URL',
        'POSTHOG_API_KEY',
        'SESSION_INGEST_WS_URL',
        'WEB_BASE_URL',
      ],
      'eas:shared-prod': ['EXPO_PUBLIC_SENTRY_ENVIRONMENT'],
    });
    const easAppsFlyer = manifest.targets.get('eas:shared')?.production.get('APPSFLYER_DEV_KEY');
    const localAppsFlyer = manifest.targets.get('local:mobile')?.dev.get('APPSFLYER_DEV_KEY');
    expect(easAppsFlyer?.canonicalKey).toBe('APPSFLYER_DEV_KEY');
    expect(localAppsFlyer?.canonicalKey).toBe(easAppsFlyer?.canonicalKey);
    expect(localAppsFlyer?.value).toBe(easAppsFlyer?.value);
  });

  it('loads json: true worker vars and rejects non-worker targets or invalid JSON values', () => {
    const validDir = createTempDir({
      'env.yaml': `
targets:
  worker:pages:
    kind: worker
    wranglerPath: services/pages/wrangler.jsonc
vars:
  PAGES_ACCOUNT_LINKS:
    description: Structured non-string Wrangler variable.
    production: '[{"label":"Profile","href":"https://app.kilo.ai/profile"}]'
    json: true
    targets:
      - worker:pages
`,
    });
    const manifest = loadManifest(path.join(validDir, 'env.yaml'));
    expect(manifest.targets.get('worker:pages')?.production.get('PAGES_ACCOUNT_LINKS')?.json).toBe(
      true
    );

    const nonWorkerDir = createTempDir({
      'env.yaml': `
targets:
  vercel:app:
    kind: vercel
    projectName: kilocode-app
    projectId: prj_AAnAlIuYPrpU0aDbT1kdm0ymL7hR
vars:
  JSON_ON_VERCEL:
    description: JSON mode is only valid on worker targets.
    production: '{}'
    json: true
    targets:
      - vercel:app
`,
    });
    expect(() => loadManifest(path.join(nonWorkerDir, 'env.yaml'))).toThrow(
      /json: true on non-worker target/
    );

    const invalidJsonDir = createTempDir({
      'env.yaml': `
targets:
  worker:pages:
    kind: worker
    wranglerPath: services/pages/wrangler.jsonc
vars:
  BROKEN_JSON:
    description: JSON mode requires parseable values.
    production: 'not json'
    json: true
    targets:
      - worker:pages
`,
    });
    expect(() => loadManifest(path.join(invalidJsonDir, 'env.yaml'))).toThrow(
      /must have valid JSON/
    );

    const nonFiniteDir = createTempDir({
      'env.yaml': `
targets:
  worker:pages:
    kind: worker
    wranglerPath: services/pages/wrangler.jsonc
vars:
  NON_FINITE:
    description: JSON mode rejects non-finite numbers such as 1e309.
    production: '1e309'
    json: true
    targets:
      - worker:pages
`,
    });
    expect(() => loadManifest(path.join(nonFiniteDir, 'env.yaml'))).toThrow(
      /must not contain non-finite JSON numbers or -0/
    );

    const negativeZeroDir = createTempDir({
      'env.yaml': `
targets:
  worker:pages:
    kind: worker
    wranglerPath: services/pages/wrangler.jsonc
vars:
  NEGATIVE_ZERO:
    description: JSON mode rejects negative zero.
    production: '{"nested":[-0]}'
    json: true
    targets:
      - worker:pages
`,
    });
    expect(() => loadManifest(path.join(negativeZeroDir, 'env.yaml'))).toThrow(
      /must not contain non-finite JSON numbers or -0/
    );
  });

  it('enforces GitHub variable name and quota limits at load time using the shared provider limits', () => {
    const maxName = `A${'B'.repeat(99)}`;
    const overLongName = `A${'B'.repeat(100)}`;

    const maxNameDir = createTempDir({
      'env.yaml': `
targets:
  github:repo:
    kind: github-repo
    repository: Kilo-Org/cloud
vars:
  ${maxName}:
    description: Boundary-length GitHub variable name.
    production: "1"
    targets: [github:repo]
`,
    });
    const maxNameManifest = loadManifest(path.join(maxNameDir, 'env.yaml'));
    expect(maxNameManifest.targets.get('github:repo')?.production.has(maxName)).toBe(true);

    for (const targetYaml of [
      '  github:repo:\n    kind: github-repo\n    repository: Kilo-Org/cloud',
      '  github:env:\n    kind: github-env\n    repository: Kilo-Org/cloud\n    environment: production',
    ]) {
      const overLongDir = createTempDir({
        'env.yaml': `
targets:
${targetYaml}
vars:
  ${overLongName}:
    description: Over-long GitHub variable name.
    production: "1"
    targets: [${targetYaml.includes('github-repo') ? 'github:repo' : 'github:env'}]
`,
      });
      expect(() => loadManifest(path.join(overLongDir, 'env.yaml'))).toThrow(
        /Invalid GitHub Actions variable name/
      );
    }

    const workerLongNameDir = createTempDir({
      'env.yaml': `
targets:
  worker:pages:
    kind: worker
    wranglerPath: services/pages/wrangler.jsonc
vars:
  ${overLongName}:
    description: Long key on non-GitHub target remains valid.
    production: "1"
    targets: [worker:pages]
`,
    });
    const workerLongNameManifest = loadManifest(path.join(workerLongNameDir, 'env.yaml'));
    expect(workerLongNameManifest.targets.get('worker:pages')?.production.has(overLongName)).toBe(
      true
    );

    const makeQuotaManifest = (count: number, kind: 'github-env' | 'github-repo'): string => {
      const targetYaml =
        kind === 'github-env'
          ? '  github:target:\n    kind: github-env\n    repository: Kilo-Org/cloud\n    environment: production'
          : '  github:target:\n    kind: github-repo\n    repository: Kilo-Org/cloud';
      const vars = Array.from(
        { length: count },
        (_, i) =>
          `  QUOTA_V_${String(i)}:\n    description: Quota var ${String(i)}.\n    production: "1"\n    targets: [github:target]`
      ).join('\n');
      return `targets:\n${targetYaml}\nvars:\n${vars}\n`;
    };

    const envAtLimitDir = createTempDir({ 'env.yaml': makeQuotaManifest(100, 'github-env') });
    const envAtLimit = loadManifest(path.join(envAtLimitDir, 'env.yaml'));
    expect(envAtLimit.targets.get('github:target')?.production.size).toBe(100);

    const envOverLimitDir = createTempDir({ 'env.yaml': makeQuotaManifest(101, 'github-env') });
    expect(() => loadManifest(path.join(envOverLimitDir, 'env.yaml'))).toThrow(
      /100-variable quota/
    );

    const repoAtLimitDir = createTempDir({ 'env.yaml': makeQuotaManifest(500, 'github-repo') });
    const repoAtLimit = loadManifest(path.join(repoAtLimitDir, 'env.yaml'));
    expect(repoAtLimit.targets.get('github:target')?.production.size).toBe(500);

    const repoOverLimitDir = createTempDir({ 'env.yaml': makeQuotaManifest(501, 'github-repo') });
    expect(() => loadManifest(path.join(repoOverLimitDir, 'env.yaml'))).toThrow(
      /500-variable quota/
    );
  });

  it('resolves productionFile from the repository root and strips one trailing newline', () => {
    const pem = 'ca-bundle-line-one\nca-bundle-line-two';
    const dir = createTempDir({
      'ca-bundle.pem': `${pem}\n`,
      'env.yaml': `
targets:
  github:repo:
    kind: github-repo
    repository: Kilo-Org/cloud
vars:
  DATABASE_CA:
    description: CA bundle from a repo-relative file.
    productionFile: ca-bundle.pem
    targets: [github:repo]
`,
    });
    const manifest = loadManifest(path.join(dir, 'env.yaml'), { repoRoot: dir });
    expect(manifest.targets.get('github:repo')?.production.get('DATABASE_CA')?.value).toBe(pem);
    expect(manifest.catalog[0]?.production).toBe(pem);

    const checkedIn = loadManifest(path.join(import.meta.dirname, '../../../config/env'));
    const expected = fs
      .readFileSync(
        path.join(import.meta.dirname, '../../../services/uts/scripts/ca-bundle.pem'),
        'utf8'
      )
      .replace(/\r?\n$/, '');
    for (const targetId of ['github:repo', 'vercel:kilocode-ai-gateway', 'vercel:kilocode-app']) {
      expect(checkedIn.targets.get(targetId)?.production.get('DATABASE_CA')?.value).toBe(expected);
    }
  });

  it('rejects mutually exclusive productionFile fields and unsafe or non-file references', () => {
    const bothProd = createTempDir({
      'env.yaml': `
targets:
  github:repo:
    kind: github-repo
    repository: Kilo-Org/cloud
vars:
  BAD:
    description: Both production and productionFile.
    production: inline
    productionFile: ca.pem
    targets: [github:repo]
`,
    });
    expect(() => loadManifest(path.join(bothProd, 'env.yaml'), { repoRoot: bothProd })).toThrow(
      ManifestLoadError
    );

    const bothValue = createTempDir({
      'env.yaml': `
targets:
  github:repo:
    kind: github-repo
    repository: Kilo-Org/cloud
vars:
  BAD:
    description: Both value and productionFile.
    value: inline
    productionFile: ca.pem
    targets: [github:repo]
`,
    });
    expect(() => loadManifest(path.join(bothValue, 'env.yaml'), { repoRoot: bothValue })).toThrow(
      ManifestLoadError
    );

    const traversal = createTempDir({
      'env.yaml': `
targets:
  github:repo:
    kind: github-repo
    repository: Kilo-Org/cloud
vars:
  BAD:
    description: Traversal path.
    productionFile: ../ca.pem
    targets: [github:repo]
`,
    });
    expect(() => loadManifest(path.join(traversal, 'env.yaml'), { repoRoot: traversal })).toThrow(
      ManifestLoadError
    );

    const outside = createTempDir({ 'outside.pem': 'outside-content\n' });
    const repo = createTempDir({
      'env.yaml': `
targets:
  github:repo:
    kind: github-repo
    repository: Kilo-Org/cloud
vars:
  BAD:
    description: Symlink escaping the repository.
    productionFile: link.pem
    targets: [github:repo]
`,
    });
    fs.symlinkSync(path.join(outside, 'outside.pem'), path.join(repo, 'link.pem'));
    expect(() => loadManifest(path.join(repo, 'env.yaml'), { repoRoot: repo })).toThrow(
      /outside repository root/
    );

    const nonFile = createTempDir({
      'dir/nested.pem': 'content\n',
      'env.yaml': `
targets:
  github:repo:
    kind: github-repo
    repository: Kilo-Org/cloud
vars:
  BAD:
    description: Directory reference.
    productionFile: dir
    targets: [github:repo]
`,
    });
    expect(() => loadManifest(path.join(nonFile, 'env.yaml'), { repoRoot: nonFile })).toThrow(
      /not a regular file/
    );

    const missing = createTempDir({
      'env.yaml': `
targets:
  github:repo:
    kind: github-repo
    repository: Kilo-Org/cloud
vars:
  BAD:
    description: Missing reference.
    productionFile: missing.pem
    targets: [github:repo]
`,
    });
    expect(() => loadManifest(path.join(missing, 'env.yaml'), { repoRoot: missing })).toThrow(
      /does not exist/
    );
  });
});
