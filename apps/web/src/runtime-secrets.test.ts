import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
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

it.each(['NEXTAUTH_SECRET', 'DATA_EXPORT_POSTGRES_URL', 'WEB_SNOWFLAKE_PRIVATE_KEY_PEM'])(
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
    expect(serverSecretFromSts('SNOWFLAKE_PRIVATE_KEY_PEM')).toBe(false);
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
  const read = () => readServerSecret('WEB_SNOWFLAKE_PRIVATE_KEY_PEM', 'legacy-fixture');
  await expect(read()).resolves.toBe('legacy-fixture');
  expect(mockReadSts).not.toHaveBeenCalled();

  process.env.SECRETS_SOURCE = 'sts';
  const denied = new Error('credential unavailable');
  mockReadSts.mockResolvedValueOnce('selected-fixture').mockRejectedValueOnce(denied);
  await expect(read()).resolves.toBe('selected-fixture');
  await expect(read()).rejects.toBe(denied);
  expect(mockReadSts).toHaveBeenLastCalledWith('WEB_SNOWFLAKE_PRIVATE_KEY_PEM');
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

it.each(['lib/web-config.server.ts', '../../../packages/web-shared/src/lib/config.server.ts'])(
  'keeps enrolled names out of the eager server config module %s',
  relativePath => {
    const path = resolve(__dirname, relativePath);
    const text = readFileSync(path, 'utf8');
    const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest);
    const names = new Set<string>(WEB_PRODUCTION_SECRET_NAMES);
    const referenced = new Set<string>();
    function visit(node: ts.Node): void {
      if ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && names.has(node.text)) {
        referenced.add(node.text);
      }
      ts.forEachChild(node, visit);
    }
    visit(file);
    expect([...referenced].sort()).toEqual([]);
  }
);
