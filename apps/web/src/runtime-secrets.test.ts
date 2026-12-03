import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { readServerSecret, serverSecretFromSts } from '@kilocode/web-shared/lib/server-secret';
import { installWebRuntimeSecrets } from './runtime-secrets';
import { WEB_PRODUCTION_SECRET_NAMES } from './production-secret-names';

const mockReadSts = jest.fn<Promise<string>, [string]>();
jest.mock('@kilocode/web-shared/lib/sts-secret-transport', () => ({
  createVercelStsSecretReader: () => mockReadSts,
}));

const originalRead = globalThis.__kilocodeServerSecretRead;

afterEach(() => {
  globalThis.__kilocodeServerSecretRead = originalRead;
  mockReadSts.mockReset();
  jest.restoreAllMocks();
});

it.each([undefined, 'env'])('keeps environment credential bytes with selector %s', async source => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    SECRETS_SOURCE: source,
    VERCEL_ENV: 'production',
    VERCEL_TARGET_ENV: 'production',
  });
  const bytes = '  fixture\r\nvalue  ';
  installWebRuntimeSecrets();

  await expect(readServerSecret('MODELS_HEALTH_SECRET', bytes)).resolves.toBe(bytes);
  await expect(readServerSecret('DATA_EXPORT_POSTGRES_URL', bytes)).resolves.toBe(bytes);
});

it('installs once per isolate', () => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    SECRETS_SOURCE: 'env',
    VERCEL_ENV: 'production',
    VERCEL_TARGET_ENV: 'production',
  });
  installWebRuntimeSecrets();
  const installed = globalThis.__kilocodeServerSecretRead;
  installWebRuntimeSecrets();

  expect(globalThis.__kilocodeServerSecretRead).toBe(installed);
});

it.each(['NEXTAUTH_SECRET', 'DATA_EXPORT_POSTGRES_URL', 'MODELS_HEALTH_SECRET'])(
  'selects %s on a production selector flip',
  name => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      SECRETS_SOURCE: 'env',
      VERCEL_ENV: 'production',
      VERCEL_TARGET_ENV: 'production',
    });
    installWebRuntimeSecrets();

    expect(serverSecretFromSts(name)).toBe(false);
    process.env.SECRETS_SOURCE = 'sts';
    expect(serverSecretFromSts(name)).toBe(true);
    expect(serverSecretFromSts('UNENROLLED_TEST_SECRET')).toBe(false);
  }
);

it('reads a selected Web secret without falling back when STS denies it', async () => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    SECRETS_SOURCE: 'env',
    VERCEL_ENV: 'production',
    VERCEL_TARGET_ENV: 'production',
  });
  installWebRuntimeSecrets();
  const read = () => readServerSecret('MODELS_HEALTH_SECRET', 'legacy-fixture');
  await expect(read()).resolves.toBe('legacy-fixture');
  expect(mockReadSts).not.toHaveBeenCalled();

  process.env.SECRETS_SOURCE = 'sts';
  const denied = new Error('credential unavailable');
  mockReadSts.mockResolvedValueOnce('selected-fixture').mockRejectedValueOnce(denied);
  await expect(read()).resolves.toBe('selected-fixture');
  await expect(read()).rejects.toBe(denied);
  expect(mockReadSts).toHaveBeenLastCalledWith('MODELS_HEALTH_SECRET');
});

it('keeps production-only runtime names on the environment in staging', async () => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    SECRETS_SOURCE: 'sts',
    VERCEL_ENV: 'preview',
    VERCEL_TARGET_ENV: 'staging',
  });
  installWebRuntimeSecrets();

  expect(serverSecretFromSts('INTERNAL_API_SECRET')).toBe(true);
  expect(serverSecretFromSts('NEXTAUTH_SECRET')).toBe(false);
  await expect(readServerSecret('NEXTAUTH_SECRET', 'staging-fixture')).resolves.toBe(
    'staging-fixture'
  );
});

it('selects the cohort key on the exact production target', () => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    SECRETS_SOURCE: 'env',
    VERCEL_ENV: 'production',
    VERCEL_TARGET_ENV: 'production',
  });
  installWebRuntimeSecrets();

  expect(serverSecretFromSts('UTS_BROWSER_COHORT_KEY')).toBe(false);
  process.env.SECRETS_SOURCE = 'sts';
  expect(serverSecretFromSts('UTS_BROWSER_COHORT_KEY')).toBe(true);
});

it('selects the cohort key only in the staging custom environment', async () => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    SECRETS_SOURCE: 'sts',
    VERCEL_ENV: 'preview',
    VERCEL_TARGET_ENV: 'staging',
  });
  installWebRuntimeSecrets();

  expect(serverSecretFromSts('UTS_BROWSER_COHORT_KEY')).toBe(true);
  mockReadSts.mockResolvedValueOnce('custom-staging-fixture');
  await expect(readServerSecret('UTS_BROWSER_COHORT_KEY', 'env-fallback')).resolves.toBe(
    'custom-staging-fixture'
  );
  expect(mockReadSts).toHaveBeenCalledWith('UTS_BROWSER_COHORT_KEY');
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
    SECRETS_SOURCE: 'sts',
    ...labels,
  });
  installWebRuntimeSecrets();

  expect(serverSecretFromSts('UTS_BROWSER_COHORT_KEY')).toBe(false);
  await expect(readServerSecret('UTS_BROWSER_COHORT_KEY')).resolves.toBe('legacy-fixture');
  expect(mockReadSts).not.toHaveBeenCalled();
});

it('keeps the cohort key on the environment without STS I/O when the selector is off', async () => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    UTS_BROWSER_COHORT_KEY: 'legacy-fixture',
    SECRETS_SOURCE: undefined,
    VERCEL_ENV: 'production',
    VERCEL_TARGET_ENV: 'production',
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
    // Unselected mode chooses the in-memory or Redis backend during construction.
    'apps/web/src/lib/bot/state.ts: REDIS_URL': true,
    // Environment-only availability checks; selected arms check enrollment instead.
    'apps/web/src/lib/coding-plans/inventory-validation.ts: BYTEPLUS_CODING_PLAN_SECRET_ACCESS_KEY': true,
    'apps/web/src/lib/coding-plans/usage.ts: BYTEPLUS_CODING_PLAN_SECRET_ACCESS_KEY': true,
    'apps/web/src/lib/impact/advocate.ts: IMPACT_ADVOCATE_AUTH_TOKEN': true,
    'apps/web/src/lib/impact/index.ts: IMPACT_AUTH_TOKEN': true,
    'apps/web/src/lib/model-stats/enkrypt-status.ts: ENKRYPT_API_KEY': true,
    'apps/web/src/lib/providers/metadata-cache/refresh-metadata-cache.ts: OPENAI_CHATGPT_API_KEY': true,
    'packages/web-shared/src/lib/ai-gateway/o11y/api-metrics.server.ts: O11Y_KILO_GATEWAY_CLIENT_SECRET': true,
    'packages/web-shared/src/lib/r2/ai-provider-metadata-bucket.ts: R2_AI_PROVIDER_METADATA_SECRET_ACCESS_KEY': true,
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
