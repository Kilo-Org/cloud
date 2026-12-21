import { constants, readFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createHttpServiceTokens } from '@kilocode/service-token-client';
import { LOCAL_STS_ISSUER } from '@kilocode/sts-contracts';
import { z } from 'zod';
import { LOCAL_FAKE_CONTROL_SCOPE } from './fake-llm-local-auth';

const root = resolve(import.meta.dirname, '../../../..');
const authDir = join(root, '.wrangler', 'dev-auth');
const manifestSchema = z.object({
  services: z.array(z.object({ name: z.string(), port: z.number() })),
});
const tokens = createHttpServiceTokens({
  stsUrl: LOCAL_STS_ISSUER,
  async getIdentityToken() {
    const file = await open(
      join(authDir, 'dev-stack.identity'),
      constants.O_RDONLY | constants.O_NOFOLLOW
    );
    try {
      const stat = await file.stat();
      if (
        !stat.isFile() ||
        (stat.mode & 0o077) !== 0 ||
        stat.uid !== process.getuid?.() ||
        stat.size !== 43
      ) {
        throw new Error('The local workload identity file is not private');
      }
      const key = await file.readFile('utf8');
      if (!/^[A-Za-z0-9_-]{43}$/.test(key))
        throw new Error('The local workload identity is invalid');
      return `dev-stack.${key}`;
    } finally {
      await file.close();
    }
  },
});

export function usesLocalFixture(rawUrl: string, services: readonly string[]): boolean {
  const url = new URL(rawUrl);
  if (url.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    return false;
  try {
    const manifest = manifestSchema.parse(
      JSON.parse(readFileSync(join(root, 'dev/logs/manifest.json'), 'utf8'))
    );
    return manifest.services.some(
      service => services.includes(service.name) && Number(url.port) === service.port
    );
  } catch {
    return process.env.LOCAL_DEV_STS === 'true';
  }
}

export function localDriverToken(audience: string, scope: string): Promise<string> {
  return tokens.get(
    { audience, scope },
    { waitUntil: promise => void promise.catch(() => undefined) }
  );
}

export async function localFakeControlToken(url: string): Promise<string | null> {
  return usesLocalFixture(url, ['fake-llm', 'fake-llm-worker'])
    ? await localDriverToken('fake-llm', LOCAL_FAKE_CONTROL_SCOPE)
    : null;
}
