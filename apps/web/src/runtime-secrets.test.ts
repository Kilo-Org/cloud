import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { WEB_PRODUCTION_SECRET_NAMES as STS_WEB_PRODUCTION_SECRET_NAMES } from '@kilocode/sts-contracts';
import { readServerSecret, serverSecretFromSts } from '@kilocode/web-shared/lib/server-secret';
import type { StsSecretSnapshot } from '@kilocode/web-shared/lib/sts-secret-transport';
import { installWebRuntimeSecrets } from './runtime-secrets';
import {
  WEB_OPTIONAL_SECRET_NAMES,
  WEB_PRODUCTION_SECRET_ENROLLMENT,
  WEB_PRODUCTION_SECRET_NAMES,
} from './production-secret-names';

const mockReadSts = Object.assign(jest.fn<Promise<string>, [string]>(), {
  readMany: jest.fn<Promise<StsSecretSnapshot>, [readonly string[]]>(),
});
jest.mock('@kilocode/web-shared/lib/sts-secret-transport', () => ({
  createVercelStsSecretReader: () => mockReadSts,
}));

const originalRead = globalThis.__kilocodeServerSecretRead;

afterEach(() => {
  globalThis.__kilocodeServerSecretRead = originalRead;
  mockReadSts.mockReset();
  jest.restoreAllMocks();
});

it('keeps environment credential bytes on a plain preview target', async () => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    VERCEL_ENV: 'preview',
    VERCEL_TARGET_ENV: 'preview',
  });
  const bytes = '  fixture\r\nvalue  ';
  installWebRuntimeSecrets();

  await expect(readServerSecret('STRIPE_WEBHOOK_SECRET', bytes)).resolves.toBe(bytes);
  await expect(readServerSecret('DATA_EXPORT_POSTGRES_URL', bytes)).resolves.toBe(bytes);
  expect(mockReadSts).not.toHaveBeenCalled();
});

it('installs once per isolate', () => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    VERCEL_ENV: 'production',
    VERCEL_TARGET_ENV: 'production',
  });
  installWebRuntimeSecrets();
  const installed = globalThis.__kilocodeServerSecretRead;
  installWebRuntimeSecrets();

  expect(globalThis.__kilocodeServerSecretRead).toBe(installed);
});

it('re-exports the production secret names generated from the Web STS policy', () => {
  expect(WEB_PRODUCTION_SECRET_NAMES).toBe(STS_WEB_PRODUCTION_SECRET_NAMES);
});

it('marks the optional production secret names as optional on production', () => {
  const expectedOptionalNames = [
    'ADMIN_ACTIONS_FEED_SLACK_WEBHOOK_URL',
    'ANTHROPIC_USER_PROFILE_HASH_KEY',
    'CLOUD_AGENT_STREAM_TICKET_SECRET',
    'CONTRIBUTOR_CHAMPION_TEAM_EMAILS',
    'USER_DATA_EXPORT_DISPATCH_SECRET',
  ];
  jest.replaceProperty(process, 'env', {
    ...process.env,
    VERCEL_ENV: 'production',
    VERCEL_TARGET_ENV: 'production',
  });
  installWebRuntimeSecrets();

  expect([...WEB_PRODUCTION_SECRET_NAMES]).toEqual([...WEB_PRODUCTION_SECRET_NAMES].sort());
  expect([...WEB_OPTIONAL_SECRET_NAMES].sort()).toEqual([...expectedOptionalNames].sort());
  const expectedOptional = new Set<string>(expectedOptionalNames);
  expect(Object.keys(WEB_PRODUCTION_SECRET_ENROLLMENT)).toEqual([...WEB_PRODUCTION_SECRET_NAMES]);
  for (const name of WEB_PRODUCTION_SECRET_NAMES) {
    const optional = expectedOptional.has(name);
    expect(serverSecretFromSts(name)).toBe(true);
    expect(globalThis.__kilocodeServerSecretRead?.optional?.(name)).toBe(optional);
    expect(WEB_PRODUCTION_SECRET_ENROLLMENT[name]).toBe(optional ? 'optional' : 'required');
  }
  expect(serverSecretFromSts('NEXTAUTH_SECRET')).toBe(true);
  expect(globalThis.__kilocodeServerSecretRead?.optional?.('NEXTAUTH_SECRET')).toBe(false);
});

it.each([
  'NEXTAUTH_SECRET',
  'DATA_EXPORT_POSTGRES_URL',
  'STRIPE_WEBHOOK_SECRET',
  'R2_ACCESS_KEY_ID',
  'R2_AI_PROVIDER_METADATA_ACCESS_KEY_ID',
  'R2_API_REQUEST_LOG_ACCESS_KEY_ID',
])('selects %s on the exact production target', name => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    VERCEL_ENV: 'production',
    VERCEL_TARGET_ENV: 'production',
  });
  installWebRuntimeSecrets();

  expect(serverSecretFromSts(name)).toBe(true);
  expect(serverSecretFromSts('UNENROLLED_TEST_SECRET')).toBe(false);
});

it('leaves the catalog mint secret on the environment on the exact production target', () => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    VERCEL_ENV: 'production',
    VERCEL_TARGET_ENV: 'production',
  });
  installWebRuntimeSecrets();

  expect(serverSecretFromSts('MCP_CATALOG_TOKEN_SECRET')).toBe(false);
});

it('reads a selected Web secret without falling back when STS denies it', async () => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    VERCEL_ENV: 'production',
    VERCEL_TARGET_ENV: 'production',
  });
  installWebRuntimeSecrets();
  const read = () => readServerSecret('STRIPE_WEBHOOK_SECRET', 'legacy-fixture');
  const denied = new Error('credential unavailable');
  mockReadSts.mockResolvedValueOnce('selected-fixture').mockRejectedValueOnce(denied);
  await expect(read()).resolves.toBe('selected-fixture');
  await expect(read()).rejects.toBe(denied);
  expect(mockReadSts).toHaveBeenLastCalledWith('STRIPE_WEBHOOK_SECRET');
});

it('keeps every enrolled name on the environment in staging', async () => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    VERCEL_ENV: 'preview',
    VERCEL_TARGET_ENV: 'staging',
  });
  installWebRuntimeSecrets();

  expect(serverSecretFromSts('INTERNAL_API_SECRET')).toBe(false);
  expect(serverSecretFromSts('NEXTAUTH_SECRET')).toBe(false);
  expect(serverSecretFromSts('UTS_BROWSER_COHORT_KEY')).toBe(false);
  await expect(readServerSecret('NEXTAUTH_SECRET', 'staging-fixture')).resolves.toBe(
    'staging-fixture'
  );
  expect(mockReadSts).not.toHaveBeenCalled();
});

it('selects the cohort key on the exact production target', () => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    VERCEL_ENV: 'production',
    VERCEL_TARGET_ENV: 'production',
  });
  installWebRuntimeSecrets();

  expect(serverSecretFromSts('UTS_BROWSER_COHORT_KEY')).toBe(true);
});

it.each([
  ['a preview target', { VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'preview' }],
  ['a development target', { VERCEL_ENV: 'development', VERCEL_TARGET_ENV: 'development' }],
  ['a staging target under production', { VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'staging' }],
  ['no deployment labels', { VERCEL_ENV: undefined, VERCEL_TARGET_ENV: undefined }],
])('leaves the cohort key unselected on %s', async (_label, labels) => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    UTS_BROWSER_COHORT_KEY: 'legacy-fixture',
    ...labels,
  });
  installWebRuntimeSecrets();

  expect(serverSecretFromSts('UTS_BROWSER_COHORT_KEY')).toBe(false);
  await expect(readServerSecret('UTS_BROWSER_COHORT_KEY')).resolves.toBe('legacy-fixture');
  expect(mockReadSts).not.toHaveBeenCalled();
});

it('keeps the cohort key on the environment without STS I/O outside its targets', async () => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    UTS_BROWSER_COHORT_KEY: 'legacy-fixture',
    VERCEL_ENV: 'preview',
    VERCEL_TARGET_ENV: 'preview',
  });
  installWebRuntimeSecrets();

  await expect(readServerSecret('UTS_BROWSER_COHORT_KEY')).resolves.toBe('legacy-fixture');
  expect(mockReadSts).not.toHaveBeenCalled();
});

it.each(['lib/web-config.server.ts', '../../../packages/web-shared/src/lib/config.server.ts'])(
  'keeps enrolled names out of the eager server config module %s',
  relativePath => {
    const path = resolve(__dirname, relativePath);
    const text = readFileSync(path, 'utf8');
    const identifiers = new Set(text.match(/\b[A-Z][A-Z0-9_]*\b/g) ?? []);
    const productionCredentialNames = [
      ...WEB_PRODUCTION_SECRET_NAMES,
      'GOOGLE_PLAY_INTEGRITY_SERVICE_ACCOUNT_KEY',
      'GOOGLE_PLAY_PUBLISHER_SERVICE_ACCOUNT_JSON',
    ];
    expect(productionCredentialNames.filter(name => identifiers.has(name))).toEqual([]);
  }
);

function directEnvironmentNames(text: string): Set<string> {
  const names = new Set<string>();
  const constants = [...text.matchAll(/\bconst\s+([\w$]+)\s*=\s*['"`]([A-Z][A-Z0-9_]*)['"`]/g)];
  for (const [, literal, alias] of text.matchAll(
    /(?:\bgetEnvVariable\s*\(|\bprocess\s*\.\s*env\s*\[)\s*(?:['"`]([A-Z][A-Z0-9_]*)['"`]|([\w$]+)\s*(?=[)\]]))/g
  )) {
    if (literal) names.add(literal);
    else {
      for (const [, variable, value] of constants) {
        if (variable === alias) names.add(value);
      }
    }
  }
  for (const [, name] of text.matchAll(/\bprocess\s*\.\s*env\s*\.\s*([A-Z][A-Z0-9_]*)\b/g)) {
    names.add(name);
  }
  for (const [, fields] of text.matchAll(/\{([^{}]+)\}\s*=\s*process\s*\.\s*env\b/g)) {
    for (const field of fields.split(',')) {
      const name = field.trim().match(/^([A-Z][A-Z0-9_]*)\b/)?.[1];
      if (name) names.add(name);
    }
  }
  return names;
}

it('recognizes literal, named, and destructured direct environment reads', () => {
  const fixture = `
    const localName = 'CRON_SECRET';
    const cron = process.env[localName];
    const auth = process.env.NEXTAUTH_SECRET;
    const url = getEnvVariable('POSTGRES_URL');
    const token = process.env['UPSTASH_REDIS_REST_TOKEN'];
    const { StripeConfig, STRIPE_SECRET_KEY: key } = process.env;
    const selected = readServerSecret('ENKRYPT_API_KEY');
  `;
  expect([...directEnvironmentNames(fixture)].sort()).toEqual([
    'CRON_SECRET',
    'NEXTAUTH_SECRET',
    'POSTGRES_URL',
    'STRIPE_SECRET_KEY',
    'UPSTASH_REDIS_REST_TOKEN',
  ]);
  expect(unapprovedEnvironmentReads('fixture.ts', fixture, {})).toHaveLength(5);
});

it.each([
  [
    'an aliased reader import',
    "import { getEnvVariable as g } from './dotenvx'; g('CRON_SECRET');",
    'aliased getEnvVariable import',
  ],
  ['a process.env alias', 'const env = process.env; env.CRON_SECRET;', 'aliased process.env'],
  ['destructuring', 'const { CRON_SECRET } = process.env;', 'CRON_SECRET'],
])('flags credential reads via %s', (_, fixture, violation) => {
  expect(unapprovedEnvironmentReads('fixture.ts', fixture, {})).toEqual([
    `fixture.ts: ${violation}`,
  ]);
});

it('allows process.env captured as an object property for identity comparison', () => {
  expect(
    unapprovedEnvironmentReads(
      'fixture.ts',
      'const dependencies = { env: process.env, secretRead: undefined };',
      {}
    )
  ).toEqual([]);
});

const enrolled = new Set<string>(WEB_PRODUCTION_SECRET_NAMES);

function unapprovedEnvironmentReads(file: string, text: string, exceptions: Record<string, true>) {
  const violations: string[] = [];
  if (
    /\bimport\s+(?:[\w$]+\s*,\s*)?\{[^{}]*\bgetEnvVariable\s+as\s+[\w$]+[^{}]*\}\s*from\b/.test(
      text
    )
  ) {
    violations.push(`${file}: aliased getEnvVariable import`);
  }
  if (/\b(?:const|let|var)\s+[\w$]+\s*=\s*process\s*\.\s*env\b(?!\s*(?:[.?]|\[))/.test(text)) {
    violations.push(`${file}: aliased process.env`);
  }
  for (const name of directEnvironmentNames(text)) {
    const credentialRead = `${file}: ${name}`;
    if (enrolled.has(name) && !Object.hasOwn(exceptions, credentialRead)) {
      violations.push(credentialRead);
    }
  }
  return violations;
}

it('keeps enrolled credentials behind a runtime reader outside explicitly approved env paths', () => {
  const repo = resolve(__dirname, '../../..');
  const readers: Record<string, true> = {
    'apps/web/src/runtime-secrets.ts': true,
    'packages/web-shared/src/lib/dotenvx.ts': true,
    'packages/web-shared/src/lib/server-secret.ts': true,
    'packages/web-shared/src/lib/sts-secret-reader.ts': true,
  };
  const exceptions: Record<string, true> = {
    // The local DB reset command must validate its explicitly supplied target.
    'apps/web/src/db/require-reset-target.ts: POSTGRES_URL': true,
    // Environment-only availability check; selected arms check enrollment instead.
    'apps/web/src/lib/coding-plans/byteplus-control-plane.ts: BYTEPLUS_CODING_PLAN_ACCESS_KEY_ID': true,
    'apps/web/src/lib/coding-plans/byteplus-control-plane.ts: BYTEPLUS_CODING_PLAN_SECRET_ACCESS_KEY': true,
    'apps/web/src/lib/impact/advocate.ts: IMPACT_ADVOCATE_ACCOUNT_SID': true,
    'apps/web/src/lib/impact/advocate.ts: IMPACT_ADVOCATE_AUTH_TOKEN': true,
    'apps/web/src/lib/impact/index.ts: IMPACT_ACCOUNT_SID': true,
    'apps/web/src/lib/impact/index.ts: IMPACT_AUTH_TOKEN': true,
    'apps/web/src/lib/model-stats/enkrypt-status.ts: ENKRYPT_API_KEY': true,
    'apps/web/src/lib/providers/metadata-cache/refresh-metadata-cache.ts: OPENAI_CHATGPT_API_KEY': true,
    'packages/web-shared/src/lib/r2/ai-provider-metadata-bucket.ts: R2_AI_PROVIDER_METADATA_SECRET_ACCESS_KEY': true,
    'packages/web-shared/src/lib/r2/ai-provider-metadata-bucket.ts: R2_AI_PROVIDER_METADATA_ACCESS_KEY_ID': true,
    // The database bootstrap parses the rollback URL only in env and local script modes.
    'apps/web/src/lib/data-export/db.ts: DATA_EXPORT_POSTGRES_URL': true,
    // The rollback arm supports the existing alternate environment names.
    'apps/web/src/middleware/withAuthenticatedAdminApiRoutes.ts: NEXTAUTH_SECRET': true,
    'packages/web-shared/src/lib/redis.ts: UPSTASH_REDIS_REST_TOKEN': true,
  };
  const unexpected: string[] = [];
  for (const sourceRoot of ['apps/web/src', 'packages/web-shared/src']) {
    for (const entry of readdirSync(resolve(repo, sourceRoot), {
      recursive: true,
      withFileTypes: true,
    })) {
      if (!entry.isFile() || !/\.[cm]?[jt]sx?$/.test(entry.name)) continue;
      const path = join(entry.parentPath, entry.name);
      const file = relative(repo, path).split(sep).join('/');
      if (
        Object.hasOwn(readers, file) ||
        /\/(?:scripts|tests|__tests__|fixtures|__fixtures__|__mocks__)\//.test(file) ||
        /\.(?:test|spec)\.[^/]+$|-test-env\.[^/]+$/.test(file)
      ) {
        continue;
      }
      unexpected.push(...unapprovedEnvironmentReads(file, readFileSync(path, 'utf8'), exceptions));
    }
  }
  expect(unexpected.sort()).toEqual([]);
});
