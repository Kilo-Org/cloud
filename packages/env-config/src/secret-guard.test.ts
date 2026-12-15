import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadManifest } from './load';
import { loadStsSecretNames, runSecretGuard } from './secret-guard';

const tempDirs: string[] = [];

function writeFiles(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'env-config-guard-'));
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

describe('runSecretGuard', () => {
  it('blocks keys declared in STS policy files, including renamed target aliases', () => {
    const dir = writeFiles({
      'sts/web.yaml': `
workload: web
secrets:
  - TOP_LEVEL_SECRET
environmentGrants:
  production:
    secrets:
      - NEXTAUTH_SECRET
      - POSTGRES_URL
`,
      'env.yaml': `
targets:
  vercel:app:
    kind: vercel
    projectName: kilocode-app
    projectId: prj_123
vars:
  ALIASED:
    description: Attempt to sneak an STS secret via alias.
    production: benign-value
    targets:
      - target: vercel:app
        as: POSTGRES_URL
`,
    });

    const stsNames = loadStsSecretNames(path.join(dir, 'sts'));
    expect(stsNames.has('NEXTAUTH_SECRET')).toBe(true);
    expect(stsNames.has('TOP_LEVEL_SECRET')).toBe(true);

    const manifest = loadManifest(path.join(dir, 'env.yaml'));
    const violations = runSecretGuard(manifest, { stsSecretNames: stsNames });
    expect(violations).toHaveLength(1);
    expect(violations[0]?.kind).toBe('sts_policy_secret');
  });

  it('blocks hard-secret key suffixes and requires allowPublicName on ambiguous suffixes', () => {
    const dir = writeFiles({
      'env.yaml': `
targets:
  vercel:app:
    kind: vercel
    projectName: kilocode-app
    projectId: prj_123
vars:
  MY_WEBHOOK_SECRET:
    description: Secret suffix always blocked.
    production: not-a-secret-value
    allowPublicName: Even an explicit reason cannot override hard secret names.
    targets: [vercel:app]
  UNANNOTATED_API_KEY:
    description: Ambiguous without justification.
    production: public_id_123
    targets: [vercel:app]
  POSTHOG_API_KEY:
    description: Public analytics key with explicit justification.
    production: phc_public_123
    allowPublicName: Public PostHog project key shipped in the mobile binary.
    targets: [vercel:app]
  NEXT_PUBLIC_POSTHOG_KEY:
    description: Next.js public prefix passes automatically.
    production: phc_public_123
    targets: [vercel:app]
  SIGNIN_APPLE_KEY_ID:
    description: Key ID suffix is public metadata.
    production: H8XABLNQ68
    targets: [vercel:app]
`,
    });

    const manifest = loadManifest(path.join(dir, 'env.yaml'));
    const violations = runSecretGuard(manifest);
    expect(violations.map(v => `${v.key}:${v.kind}`)).toEqual([
      'MY_WEBHOOK_SECRET:forbidden_secret_key_name',
      'UNANNOTATED_API_KEY:ambiguous_secret_key_name',
    ]);
  });

  it('blocks ADMIN_ALLOWED_NETWORKS in public repos but allows it in private repos', () => {
    const publicDir = writeFiles({
      'env.yaml': `
visibility: public
targets:
  vercel:app:
    kind: vercel
    projectName: kilocode-app
    projectId: prj_123
vars:
  ADMIN_ALLOWED_NETWORKS:
    description: Staff IP CIDRs.
    production: 203.0.113.0/24
    targets: [vercel:app]
`,
    });
    expect(runSecretGuard(loadManifest(path.join(publicDir, 'env.yaml')))[0]?.kind).toBe(
      'forbidden_public_repo_key'
    );

    const privateDir = writeFiles({
      'env.yaml': `
visibility: private
targets:
  vercel:app:
    kind: vercel
    projectName: kilocode-app
    projectId: prj_123
vars:
  ADMIN_ALLOWED_NETWORKS:
    description: Staff IP CIDRs.
    production: 203.0.113.0/24
    targets: [vercel:app]
`,
    });
    expect(runSecretGuard(loadManifest(path.join(privateDir, 'env.yaml')))).toEqual([]);
  });

  it('blocks leaked credential value patterns while permitting public CA certs and localhost DB URLs', () => {
    const fakePemHeader = ['-----BEGIN ', 'PRIVATE KEY-----'].join('');
    const fakeStripeKey = ['sk', 'live', '00000000000000000000'].join('_');
    const dir = writeFiles({
      'env.yaml': `
targets:
  github:repo:
    kind: github-repo
    repository: Kilo-Org/cloud
  local:root:
    kind: local
    file: .env.local
vars:
  DATABASE_CA:
    description: Public PostgreSQL root CA certificate.
    production: "-----BEGIN CERTIFICATE-----\\nMIIB...\\n-----END CERTIFICATE-----"
    targets: [github:repo]
  LOCAL_DB:
    description: Local loopback Postgres URL for dev.
    dev: postgresql://postgres:postgres@localhost:5432/postgres
    targets: [local:root]
  LEAKED_PEM:
    description: Accidental private key.
    production: "${fakePemHeader}\\nMIIE..."
    targets: [github:repo]
  LEAKED_STRIPE:
    description: Accidental Stripe key.
    production: ${fakeStripeKey}
    targets: [github:repo]
  LEAKED_PROD_DB:
    description: Accidental remote DB URL with credentials.
    production: postgres://app:hunter2@db.prod.example.com:5432/app
    targets: [github:repo]
`,
    });

    const manifest = loadManifest(path.join(dir, 'env.yaml'));
    const violations = runSecretGuard(manifest);
    expect(violations.map(v => v.key)).toEqual(['LEAKED_PEM', 'LEAKED_STRIPE', 'LEAKED_PROD_DB']);
    expect(violations.every(v => v.kind === 'secret_value_pattern')).toBe(true);
  });
});
