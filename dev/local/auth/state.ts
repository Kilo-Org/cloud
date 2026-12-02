import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { authDir } from './paths';

export const nodeWorkloads = ['web', 'ai-gateway', 'dev-stack'] as const;

export function privateFile(name: string, create: () => string): string {
  mkdirSync(authDir, { recursive: true, mode: 0o700 });
  const path = join(authDir, name);
  if (!existsSync(path)) {
    try {
      writeFileSync(path, create(), { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'EEXIST') throw error;
    }
  }
  const stat = lstatSync(path);
  if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()) {
    throw new Error(`Local auth file is not private: ${name}`);
  }
  return path;
}

export function localIdentityFiles() {
  return Object.fromEntries(
    nodeWorkloads.map(workload => [
      workload,
      privateFile(`${workload}.identity`, () => randomBytes(32).toString('base64url')),
    ])
  );
}

const webJwkSchema = z.strictObject({
  crv: z.literal('Ed25519'), kty: z.literal('OKP'), x: z.string(), d: z.string(), kid: z.string(),
});

export function localWebJwk() {
  const file = privateFile('web.UTS_KILO_WEB_CLIENT_KEY', () => {
    const { privateKey } = generateKeyPairSync('ed25519');
    const { crv, kty, x, d } = privateKey.export({ format: 'jwk' });
    const hash = createHash('sha256').update(JSON.stringify({ crv, kty, x })).digest('base64url');
    return JSON.stringify(webJwkSchema.parse({ crv, kty, x, d, kid: `kilo-web-${hash}` }));
  });
  return webJwkSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
}

function syntheticValue(name: string): string {
  if (name === 'UTS_KILO_WEB_CLIENT_KEY') return JSON.stringify(localWebJwk());
  if (name.endsWith('_PRIVATE_KEY')) {
    return generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
      format: 'pem',
      type: 'pkcs8',
    });
  }
  if (name === 'BITBUCKET_CLIENT_ID') return 'local-bitbucket-client';
  return randomBytes(32).toString('base64url');
}

export function localFixtureValues(
  workloads: Record<string, { secrets: string[] }>
): Record<string, Record<string, string>> {
  return Object.fromEntries(
    Object.entries(workloads).map(([workload, { secrets }]) => [
      workload,
      Object.fromEntries(
        secrets.map(name => [
          name,
          readFileSync(privateFile(`${workload}.${name}`, () => syntheticValue(name)), 'utf8'),
        ])
      ),
    ])
  );
}
