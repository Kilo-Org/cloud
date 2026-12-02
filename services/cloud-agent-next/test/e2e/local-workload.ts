import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createHttpServiceTokens } from '@kilocode/service-token-client';
import { authDir, stsOrigin } from '../../../../dev/local/auth/paths';
import { readManifest } from '../../../../dev/local/manifest';
import { LOCAL_FAKE_CONTROL_SCOPE } from './fake-llm-local-auth';

const root = resolve(import.meta.dirname, '../../../..');
const tokens = createHttpServiceTokens({
  stsUrl: stsOrigin,
  async getIdentityToken() {
    const file = await open(join(authDir, 'dev-stack.identity'), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.() || stat.size !== 43) {
        throw new Error('The local workload identity file is not private');
      }
      const key = await file.readFile('utf8');
      if (!/^[A-Za-z0-9_-]{43}$/.test(key)) throw new Error('The local workload identity is invalid');
      return `dev-stack.${key}`;
    } finally {
      await file.close();
    }
  },
});

export async function localFakeControlToken(rawUrl: string): Promise<string | null> {
  const url = new URL(rawUrl);
  if (url.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return null;
  const manifest = readManifest(root);
  const selected = manifest?.services.some(service =>
    (service.name === 'fake-llm' || service.name === 'fake-llm-worker') && Number(url.port) === service.port
  );
  if (!selected && process.env.LOCAL_DEV_STS !== 'true') return null;
  return await tokens.get({ audience: 'fake-llm', scope: LOCAL_FAKE_CONTROL_SCOPE }, { waitUntil() {} });
}
