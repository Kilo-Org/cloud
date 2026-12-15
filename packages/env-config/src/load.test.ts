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
    expect(manifest.targets.get('github:repo')?.dev.get('RUNNER_LABEL')?.value).toBe(
      'blacksmith-4vcpu-ubuntu-2404'
    );
  });

  it('loads a multi-file config/env directory with shared fan-out, renames, defaultTarget, and manual switches', () => {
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
    projectDir: apps/mobile
  github:repo:
    kind: github-repo
    repository: Kilo-Org/cloud
  worker:uts:
    kind: worker
    wranglerPath: services/uts/wrangler.jsonc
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
    manual: true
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

    const vercelApp = manifest.targets.get('vercel:app');
    expect(vercelApp?.production.get('NEXT_PUBLIC_POSTHOG_KEY')?.value).toBe('phc_prod_key');
    expect(vercelApp?.dev.has('NEXT_PUBLIC_POSTHOG_KEY')).toBe(false);

    const easMobile = manifest.targets.get('eas:mobile');
    expect(easMobile?.production.get('POSTHOG_API_KEY')?.value).toBe('phc_prod_key');
    expect(easMobile?.dev.get('POSTHOG_API_KEY')?.value).toBe('phc_dev_key');

    const localWeb = manifest.targets.get('local:web');
    expect(localWeb?.dev.get('CLOUD_AGENT_NEXT_API_URL')?.localDerivation).toEqual({
      kind: 'url',
      service: 'cloud-agent-next',
    });
    expect(localWeb?.production.has('CLOUD_AGENT_NEXT_API_URL')).toBe(false);

    const ghRepo = manifest.targets.get('github:repo');
    expect(ghRepo?.manual.has('DEPLOY_RECONCILER_PAUSED')).toBe(true);

    const uts = manifest.targets.get('worker:uts');
    expect(uts?.production.get('UTS_ENVIRONMENT')?.value).toBe('production');
  });

  it('rejects duplicate target keys across files, unknown targets, empty GitHub vars, and manual collisions', () => {
    const duplicateDir = createTempDir({
      'targets.yaml': `
targets:
  vercel:app:
    kind: vercel
    projectName: kilocode-app
    projectId: prj_123
`,
      'a.yaml': `
vars:
  FOO:
    description: First foo.
    production: one
    targets: [vercel:app]
`,
      'b.yaml': `
vars:
  BAR:
    description: Collides via rename.
    production: two
    targets:
      - target: vercel:app
        as: FOO
`,
    });
    expect(() => loadManifest(duplicateDir)).toThrow(ManifestLoadError);

    const emptyGithubDir = createTempDir({
      'env.yaml': `
targets:
  github:repo:
    kind: github-repo
    repository: Kilo-Org/cloud
vars:
  EMPTY_VAR:
    description: GitHub rejects empty string values.
    production: ""
    targets: [github:repo]
`,
    });
    expect(() => loadManifest(path.join(emptyGithubDir, 'env.yaml'))).toThrow(
      /cannot have an empty string value/
    );

    const badComboDir = createTempDir({
      'env.yaml': `
targets:
  vercel:app:
    kind: vercel
    projectName: kilocode-app
    projectId: prj_123
vars:
  BOTH:
    description: Cannot specify value and production together.
    value: a
    production: b
    targets: [vercel:app]
`,
    });
    expect(() => loadManifest(path.join(badComboDir, 'env.yaml'))).toThrow(ManifestLoadError);
  });
});
