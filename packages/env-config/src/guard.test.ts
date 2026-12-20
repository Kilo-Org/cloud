import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadManifest } from './load';
import { loadStsPolicyMetadata, loadStsSecretNames, runSecretGuard } from './guard';
import { loadAndValidateManifest } from './reconcile';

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
  it('blocks STS secrets including localOnlySecrets, aliases, and renamed target aliases', () => {
    const dir = writeFiles({
      'sts/web.yaml': `
workload: web
secrets:
  - TOP_LEVEL_SECRET
localOnlySecrets:
  - LOCAL_WEBHOOK_URL
environmentGrants:
  production:
    secrets:
      - POSTGRES_URL
    aliases:
      UTS_MAILGUN_SENDING_KEY: MAILGUN_API_KEY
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
  UTS_MAILGUN_SENDING_KEY:
    description: STS alias name.
    production: benign-value
    targets: [vercel:app]
  LOCAL_WEBHOOK_URL:
    description: STS localOnlySecrets name.
    production: https://example.com
    targets: [vercel:app]
`,
    });

    const stsNames = loadStsSecretNames(path.join(dir, 'sts'), { requireDirectory: true });
    expect(stsNames.has('TOP_LEVEL_SECRET')).toBe(true);
    expect(stsNames.has('LOCAL_WEBHOOK_URL')).toBe(true);
    expect(stsNames.has('UTS_MAILGUN_SENDING_KEY')).toBe(true);
    expect(stsNames.has('MAILGUN_API_KEY')).toBe(true);

    const manifest = loadManifest(path.join(dir, 'env.yaml'));
    const violations = runSecretGuard(manifest, { stsSecretNames: stsNames });
    expect(violations.map(v => `${v.key}:${v.kind}`).sort()).toEqual([
      'ALIASED:sts_policy_secret',
      'LOCAL_WEBHOOK_URL:sts_policy_secret',
      'POSTGRES_URL:sts_policy_secret',
      'UTS_MAILGUN_SENDING_KEY:sts_policy_secret',
    ]);

    expect(() =>
      loadStsSecretNames(path.join(dir, 'missing-dir'), { requireDirectory: true })
    ).toThrow(/does not exist/);

    const emptyStsDir = path.join(dir, 'empty-sts');
    fs.mkdirSync(emptyStsDir, { recursive: true });
    expect(() => loadStsSecretNames(emptyStsDir, { requireDirectory: true })).toThrow(
      /No STS policy YAML files found/
    );
  });

  it('blocks hard-secret suffixes even with NEXT_PUBLIC_ prefix and requires allowPublicName on ambiguous suffixes', () => {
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
  NEXT_PUBLIC_APP_SECRET:
    description: Public prefix must not bypass hard secret suffix.
    production: opaque-value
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
      'NEXT_PUBLIC_APP_SECRET:forbidden_secret_key_name',
      'UNANNOTATED_API_KEY:ambiguous_secret_key_name',
    ]);
  });

  it('enforces caller visibility ceiling so a public repo cannot relax to private in its manifest', () => {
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
    const manifest = loadManifest(path.join(privateDir, 'env.yaml'));
    // Defaults to public fail-closed unless caller explicitly opts into private.
    expect(runSecretGuard(manifest)[0]?.kind).toBe('forbidden_public_repo_key');
    expect(runSecretGuard(manifest, { enforcedVisibility: 'public' })[0]?.kind).toBe(
      'forbidden_public_repo_key'
    );
    expect(runSecretGuard(manifest, { enforcedVisibility: 'private' })).toEqual([]);
  });

  it('screens values excluded by only:, descriptions, nonlocal localhost.* hosts, and prod loopback DB URLs', () => {
    const fakePemHeader = ['-----BEGIN ', 'PRIVATE KEY-----'].join('');
    const fakeStripeKey = ['sk', 'live', '00000000000000000000'].join('_');
    const fakeRemoteDb = [
      'postgres',
      '://',
      'app',
      ':',
      'pw',
      '@',
      'db.prod.example',
      ':5432/app',
    ].join('');
    const fakeQuotedPassDb = [
      'postgres',
      '://',
      'app',
      ':',
      "1234'ss",
      '@',
      'db.prod.example',
      ':5432/app',
    ].join('');
    const fakeQuotedUserDb = [
      'postgres',
      '://',
      'user',
      "'name",
      '@',
      'db.prod.example',
      ':5432/app',
    ].join('');
    const fakeNewlineSplitDb = [
      'postgres',
      '://',
      'app',
      ':',
      '1234',
      '\\n@',
      'db.prod.example',
      ':5432/app',
    ].join('');
    const fakeTabSplitDb = [
      'postgres',
      '://',
      'app',
      ':',
      '1234',
      '\\tpass@',
      'db.prod.example',
      ':5432/app',
    ].join('');
    const fakeSpaceSplitDb = [
      'postgres',
      '://',
      'app',
      ':',
      '1234',
      ' pa ss@',
      'db.prod.example',
      ':5432/app',
    ].join('');
    const fakeQueryPassDb = [
      'postgresql',
      '://',
      'db.prod.example:5432/app',
      "?app=it's`tick&%70ass",
      'word=secret123',
    ].join('');
    const fakeDescQuotedSpaceDb = [
      'postgres',
      '://',
      'app',
      ':',
      '1234',
      "' pa ss@",
      'db.prod.example',
      ':5432/app',
    ].join('');
    const fakeDescQuotedTabDb = [
      'postgres',
      '://',
      'app',
      ':',
      '1234',
      "'\\tpass@",
      'db.prod.example',
      ':5432/app',
    ].join('');
    const fakeDescSameQuoteDb = [
      'postgres',
      '://',
      'user',
      "'name@",
      'db.prod.example',
      ':5432/app',
    ].join('');
    const fakeDescBacktickSpanDb = [
      'postgres',
      '://',
      'app',
      ':',
      '1234',
      '` pa ss@',
      'db.prod.example',
      ':5432/app',
    ].join('');
    const fakePrefixBypassDb = [
      'postgres',
      '://',
      'app',
      ':',
      'pw',
      '@',
      'localhost.evil.example',
      ':5432/app',
    ].join('');
    const fakeLocalDb = [
      'postgresql',
      '://',
      'postgres',
      ':',
      'postgres',
      '@',
      'localhost',
      ':5432/postgres',
    ].join('');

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
    description: Local loopback Postgres URL for dev only.
    dev: ${fakeLocalDb}
    targets:
      - target: local:root
        only: [dev]
  EXCLUDED_PROD_VALUE:
    description: Prod value excluded by only:[dev] still enters docs catalog and must be caught.
    dev: ok
    production: ${fakeStripeKey}
    targets:
      - target: local:root
        only: [dev]
  LEAKED_DESCRIPTION:
    description: "Do not leak ${fakeStripeKey} inside descriptions."
    production: benign
    targets: [github:repo]
  LEAKED_PEM:
    description: Accidental private key.
    production: "${fakePemHeader}\\nMIIE..."
    targets: [github:repo]
  LEAKED_PROD_DB:
    description: Accidental remote DB URL with credentials.
    production: ${fakeRemoteDb}
    targets: [github:repo]
  LEAKED_QUOTED_PASS_DB:
    description: Password containing single quote truncating match before @ must still fail closed.
    production: "${fakeQuotedPassDb}"
    targets: [github:repo]
  BENIGN_URI_WITH_EMAIL:
    description: "Connect to \`redis://localhost:6379/\` then contact ops@kilo.ai.\\nEmail support@kilo.ai if down."
    production: benign
    targets: [github:repo]
  LEAKED_DESC_UNQUOTED_SPACE_DB:
    description: "Avoid leaking ${fakeSpaceSplitDb} in docs."
    production: benign
    targets: [github:repo]
  LEAKED_SPACE_SPLIT_DB:
    description: "Split DB credentials across spaces."
    production: "${fakeSpaceSplitDb}"
    targets: [github:repo]
  LEAKED_QUERY_PASS_DB:
    description: "DB URI with password query parameter."
    production: "${fakeQueryPassDb}"
    targets: [github:repo]
  LEAKED_DESC_CODE_SPAN_QUERY_PASS_DB:
    description: "Avoid leaking \`\`prefix \`${fakeQueryPassDb}\`\` in docs."
    production: benign
    targets: [github:repo]
  LEAKED_DESC_QUOTED_SPACE_DB:
    description: "Avoid leaking \\"${fakeDescQuotedSpaceDb}\\" in docs."
    production: benign
    targets: [github:repo]
  LEAKED_DESC_QUOTED_TAB_DB:
    description: "Avoid leaking ${fakeDescQuotedTabDb} in docs."
    production: benign
    targets: [github:repo]
  LEAKED_DESC_SAME_QUOTE_DB:
    description: "Avoid leaking '${fakeDescSameQuoteDb}' in docs."
    production: benign
    targets: [github:repo]
  LEAKED_DESC_BACKTICK_SPAN_DB:
    description: "Avoid leaking \`\`${fakeDescBacktickSpanDb}\`\` in docs."
    production: benign
    targets: [github:repo]
  LEAKED_QUOTED_USER_DB:
    description: "Quoted username before @."
    production: "${fakeQuotedUserDb}"
    targets: [github:repo]
  LEAKED_NEWLINE_SPLIT_DB:
    description: "Split DB credentials across newline."
    production: "${fakeNewlineSplitDb}"
    targets: [github:repo]
  LEAKED_TAB_SPLIT_DB:
    description: "Split DB credentials across tab."
    production: "${fakeTabSplitDb}"
    targets: [github:repo]
  LEAKED_SECOND_URI_ON_LINE:
    description: "Benign postgres://db.local/app followed by ${fakeRemoteDb} on the same line."
    production: benign
    targets: [github:repo]
  MANUAL_SECRET_KEY:
    description: Catalog entries must still pass key-name guard checks.
    production: benign
    targets: [github:repo]
  LEAKED_PREFIX_BYPASS_DB:
    description: Hostname starting with localhost. must not match dev loopback exemption.
    dev: ${fakePrefixBypassDb}
    targets: [local:root]
  LEAKED_PROD_LOOPBACK_DB:
    description: Credential-bearing DB URLs are never exempted in production.
    production: ${fakeLocalDb}
    targets: [github:repo]
`,
    });

    const manifest = loadManifest(path.join(dir, 'env.yaml'));
    const violations = runSecretGuard(manifest);
    expect(violations.map(v => `${v.key}:${v.kind}`).sort()).toEqual([
      'EXCLUDED_PROD_VALUE:secret_value_pattern',
      'LEAKED_DESCRIPTION:secret_value_pattern',
      'LEAKED_DESC_BACKTICK_SPAN_DB:secret_value_pattern',
      'LEAKED_DESC_CODE_SPAN_QUERY_PASS_DB:secret_value_pattern',
      'LEAKED_DESC_QUOTED_SPACE_DB:secret_value_pattern',
      'LEAKED_DESC_QUOTED_TAB_DB:secret_value_pattern',
      'LEAKED_DESC_SAME_QUOTE_DB:secret_value_pattern',
      'LEAKED_DESC_UNQUOTED_SPACE_DB:secret_value_pattern',
      'LEAKED_NEWLINE_SPLIT_DB:secret_value_pattern',
      'LEAKED_PEM:secret_value_pattern',
      'LEAKED_PREFIX_BYPASS_DB:secret_value_pattern',
      'LEAKED_PROD_DB:secret_value_pattern',
      'LEAKED_PROD_LOOPBACK_DB:secret_value_pattern',
      'LEAKED_QUERY_PASS_DB:secret_value_pattern',
      'LEAKED_QUOTED_PASS_DB:secret_value_pattern',
      'LEAKED_QUOTED_USER_DB:secret_value_pattern',
      'LEAKED_SECOND_URI_ON_LINE:secret_value_pattern',
      'LEAKED_SPACE_SPLIT_DB:secret_value_pattern',
      'LEAKED_TAB_SPLIT_DB:secret_value_pattern',
      'MANUAL_SECRET_KEY:forbidden_secret_key_name',
    ]);
  });

  it('rejects secrets hidden behind JSON escapes in json: true worker values', () => {
    const dir = writeFiles({
      'env.yaml': `
targets:
  worker:demo:
    kind: worker
    wranglerPath: services/demo/wrangler.jsonc
vars:
  JSON_NESTED_CONFIG:
    description: Encoded token inside nested JSON must be caught.
    production: '{"nested":["\\u0067hp_AAAAAAAAAAAAAAAAAAAA"]}'
    json: true
    targets:
      - worker:demo
`,
    });
    const manifest = loadManifest(path.join(dir, 'env.yaml'));
    const violations = runSecretGuard(manifest);
    expect(violations.map(v => `${v.target}:${v.key}:${v.kind}`)).toEqual([
      'catalog:JSON_NESTED_CONFIG:secret_value_pattern',
    ]);
    expect(violations[0]?.message).toContain('GitHub token');
  });

  it('rejects escaped secrets in catalog-only json: true values excluded by only:', () => {
    const dir = writeFiles({
      'env.yaml': `
targets:
  worker:demo:
    kind: worker
    wranglerPath: services/demo/wrangler.jsonc
vars:
  JSON_CATALOG_ONLY_CONFIG:
    description: Encoded token in dev-only value excluded by only:[production] must still be caught.
    dev: '{"nested":["\\u0067hp_BBBBBBBBBBBBBBBBBBBB"]}'
    production: '{"nested":["ok"]}'
    json: true
    targets:
      - target: worker:demo
        only: [production]
`,
    });
    const manifest = loadManifest(path.join(dir, 'env.yaml'));
    const violations = runSecretGuard(manifest);
    expect(violations.map(v => `${v.target}:${v.key}:${v.kind}`)).toEqual([
      'catalog:JSON_CATALOG_ONLY_CONFIG:secret_value_pattern',
    ]);
  });
});

describe('Vercel identity cross-validation', () => {
  const targetsYaml = `
visibility: public
targets:
  github:repo:
    kind: github-repo
    repository: Kilo-Org/cloud
  vercel:kilocode-app:
    kind: vercel
    projectName: kilocode-app
    projectId: prj_app0001
    teamId: team_canonical1
`;
  const githubYaml = `
vars:
  VERCEL_ORG_ID:
    description: Vercel team ID.
    production: team_canonical1
    targets: [github:repo]
  VERCEL_PROJECT_ID_APP:
    description: Vercel project ID for kilocode-app.
    production: prj_app0001
    targets: [github:repo]
`;
  const stsPolicyYaml = `
workload: web
environments: [production]
identity:
  kind: vercel-oidc
  teamSlug: kilocode
  teamId: team_canonical1
  projectId: prj_app0001
  projectName: kilocode-app
secrets: []
`;

  function writeVercelRepo(
    overrides: {
      targets?: string;
      github?: string;
      stsPolicy?: string;
    } = {}
  ): string {
    return writeFiles({
      'env/targets.yaml': overrides.targets ?? targetsYaml,
      'env/github.yaml': overrides.github ?? githubYaml,
      'sts/web.yaml': overrides.stsPolicy ?? stsPolicyYaml,
    });
  }

  function validate(dir: string) {
    return loadAndValidateManifest({
      manifestPath: path.join(dir, 'env'),
      stsPolicyDir: path.join(dir, 'sts'),
      requireStsPolicyDir: true,
      enforcedVisibility: 'public',
    });
  }

  it('accepts matching Vercel targets, GitHub variables, and STS vercel-oidc policies', () => {
    const dir = writeVercelRepo();
    const metadata = loadStsPolicyMetadata(path.join(dir, 'sts'), { requireDirectory: true });
    expect(metadata.vercelIdentities).toEqual([
      {
        workload: 'web',
        sourceFile: 'web.yaml',
        teamSlug: 'kilocode',
        teamId: 'team_canonical1',
        projectId: 'prj_app0001',
        projectName: 'kilocode-app',
      },
    ]);
    expect(validate(dir).ok).toBe(true);
  });

  it('flags a drifted VERCEL_ORG_ID in GitHub variables', () => {
    const dir = writeVercelRepo({
      github: githubYaml.replace('production: team_canonical1', 'production: team_drifted1'),
    });
    const result = validate(dir);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.violations).toContainEqual(
      expect.objectContaining({
        kind: 'vercel_identity_mismatch',
        key: 'VERCEL_ORG_ID',
        sourceFile: 'github.yaml',
      })
    );
  });

  it('flags a drifted VERCEL_PROJECT_ID_* variable in GitHub variables', () => {
    const dir = writeVercelRepo({
      github: githubYaml.replace('production: prj_app0001', 'production: prj_drifted1'),
    });
    const result = validate(dir);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.violations).toContainEqual(
      expect.objectContaining({
        kind: 'vercel_identity_mismatch',
        key: 'VERCEL_PROJECT_ID_APP',
        sourceFile: 'github.yaml',
      })
    );
  });

  it.each([
    [
      'VERCEL_ORG_ID',
      `  VERCEL_ORG_ID:
    description: Vercel team ID.
    production: team_canonical1
    targets: [github:repo]
`,
    ],
    [
      'VERCEL_PROJECT_ID_APP',
      `  VERCEL_PROJECT_ID_APP:
    description: Vercel project ID for kilocode-app.
    production: prj_app0001
    targets: [github:repo]
`,
    ],
  ])('flags missing GitHub variable %s', (key, block) => {
    const dir = writeVercelRepo({ github: githubYaml.replace(block, '') });
    const result = validate(dir);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.violations).toContainEqual(
      expect.objectContaining({
        kind: 'vercel_identity_mismatch',
        key,
        sourceFile: 'github.yaml',
      })
    );
  });

  it.each([
    ['projectId', 'projectId: prj_app0001', 'projectId: prj_drifted1'],
    ['projectName', 'projectName: kilocode-app', 'projectName: kilocode-other'],
    ['teamId', 'teamId: team_canonical1', 'teamId: team_drifted1'],
  ])('flags a drifted STS policy %s', (field, original, drifted) => {
    const dir = writeVercelRepo({
      stsPolicy: stsPolicyYaml.replace(original, drifted),
    });
    const result = validate(dir);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.violations).toContainEqual(
      expect.objectContaining({
        kind: 'vercel_identity_mismatch',
        key: field,
        sourceFile: 'web.yaml',
      })
    );
  });

  it('flags an STS policy whose projectName and projectId both drift for a managed workload', () => {
    const dir = writeVercelRepo({
      stsPolicy: stsPolicyYaml
        .replace('projectId: prj_app0001', 'projectId: prj_drifted1')
        .replace('projectName: kilocode-app', 'projectName: kilocode-other'),
    });
    const result = validate(dir);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.violations).toContainEqual(
      expect.objectContaining({
        kind: 'vercel_identity_mismatch',
        key: 'projectName',
        sourceFile: 'web.yaml',
      })
    );
    expect(result.violations).toContainEqual(
      expect.objectContaining({
        kind: 'vercel_identity_mismatch',
        key: 'projectId',
        sourceFile: 'web.yaml',
      })
    );
  });

  it('flags an STS policy whose teamSlug drifts from kilocode', () => {
    const dir = writeVercelRepo({
      stsPolicy: stsPolicyYaml.replace('teamSlug: kilocode', 'teamSlug: other-team'),
    });
    const result = validate(dir);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.violations).toContainEqual(
      expect.objectContaining({
        kind: 'vercel_identity_mismatch',
        key: 'teamSlug',
        sourceFile: 'web.yaml',
      })
    );
  });

  it('keeps manifests without Vercel targets backward-compatible', () => {
    const dir = writeFiles({
      'env/targets.yaml': `
visibility: public
targets:
  github:repo:
    kind: github-repo
    repository: Kilo-Org/cloud
vars:
  VERCEL_ORG_ID:
    description: Unvalidated without Vercel targets.
    production: team_unrelated
    targets: [github:repo]
`,
      'sts/landing.yaml': stsPolicyYaml.replace(
        'projectName: kilocode-app',
        'projectName: kilocode-landing'
      ),
    });
    expect(validate(dir).ok).toBe(true);
  });
});
