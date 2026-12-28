import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCAL_STS_ISSUER, STS_ISSUERS } from '@kilocode/sts-contracts';
import { localStsIdentity } from './sts-local-identity';

// The guard of the loopback workload identity: a development run keeps it, a production-mode
// local run gets it only by opting in, and neither a Vercel function nor another issuer ever does.

const KEY = 'A'.repeat(43);
const ENV_NAMES = [
  'NODE_ENV',
  'VERCEL',
  'STS_LOCAL_IDENTITY_ENABLED',
  'STS_LOCAL_IDENTITY_FILE',
  'STS_LOCAL_WORKLOAD',
] as const;
const originalEnv = process.env;
let directory: string;
let identityPath: string;

async function setEnvironment(values: Partial<Record<(typeof ENV_NAMES)[number], string>>) {
  for (const name of ENV_NAMES) {
    const value = values[name];
    if (value === undefined) delete process.env[name];
    else Object.assign(process.env, { [name]: value });
  }
}

beforeEach(async () => {
  process.env = { ...originalEnv };
  directory = await mkdtemp(join(tmpdir(), 'sts-local-identity-'));
  identityPath = join(directory, 'web.identity');
  await writeFile(identityPath, KEY, { mode: 0o600 });
});

afterEach(async () => {
  process.env = originalEnv;
  await rm(directory, { recursive: true, force: true });
});

async function readIdentity(issuer: string): Promise<string | null> {
  const source = localStsIdentity(issuer);
  return source === null ? null : await source();
}

test('is available to a local development run', async () => {
  await setEnvironment({
    NODE_ENV: 'development',
    STS_LOCAL_IDENTITY_FILE: identityPath,
    STS_LOCAL_WORKLOAD: 'web',
  });
  expect(await readIdentity(LOCAL_STS_ISSUER)).toBe(`web.${KEY}`);
});

test('is unavailable to a production-mode run that did not opt in', async () => {
  await setEnvironment({
    NODE_ENV: 'production',
    STS_LOCAL_IDENTITY_FILE: identityPath,
    STS_LOCAL_WORKLOAD: 'web',
  });
  expect(localStsIdentity(LOCAL_STS_ISSUER)).toBeNull();
});

test('is available to a production-mode local run that opted in', async () => {
  await setEnvironment({
    NODE_ENV: 'production',
    STS_LOCAL_IDENTITY_ENABLED: 'true',
    STS_LOCAL_IDENTITY_FILE: identityPath,
    STS_LOCAL_WORKLOAD: 'web',
  });
  expect(await readIdentity(LOCAL_STS_ISSUER)).toBe(`web.${KEY}`);
});

test('never applies with VERCEL set, even with the opt-in', async () => {
  await setEnvironment({
    NODE_ENV: 'development',
    VERCEL: '1',
    STS_LOCAL_IDENTITY_ENABLED: 'true',
    STS_LOCAL_IDENTITY_FILE: identityPath,
    STS_LOCAL_WORKLOAD: 'web',
  });
  expect(localStsIdentity(LOCAL_STS_ISSUER)).toBeNull();
});

test('never applies to another issuer, even in development', async () => {
  await setEnvironment({
    NODE_ENV: 'development',
    STS_LOCAL_IDENTITY_FILE: identityPath,
    STS_LOCAL_WORKLOAD: 'web',
  });
  expect(localStsIdentity(STS_ISSUERS.production)).toBeNull();
});

test('an opt-in without the local stack configuration refuses the read', async () => {
  await setEnvironment({ NODE_ENV: 'production', STS_LOCAL_IDENTITY_ENABLED: 'true' });
  const source = localStsIdentity(LOCAL_STS_ISSUER);
  expect(source).not.toBeNull();
  await expect(source?.()).rejects.toThrow(
    'Local STS workload identity is not configured; start the local stack'
  );
});

test('refuses an identity file other users can read', async () => {
  await chmod(identityPath, 0o644);
  await setEnvironment({
    NODE_ENV: 'development',
    STS_LOCAL_IDENTITY_FILE: identityPath,
    STS_LOCAL_WORKLOAD: 'web',
  });
  await expect(readIdentity(LOCAL_STS_ISSUER)).rejects.toThrow(
    'Local STS workload identity is not private'
  );
});
