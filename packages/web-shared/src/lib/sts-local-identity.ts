import 'server-only';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { LOCAL_STS_ISSUER } from '@kilocode/sts-contracts';
import type { IdentityTokenSource } from '@kilocode/service-token-client';

/**
 * Whether this process may present the loopback workload identity: a development run, or a local
 * run that opted in with `STS_LOCAL_IDENTITY_ENABLED=true`. A production-mode local build
 * (`next build` and `next start` set `NODE_ENV=production`) needs the opt-in to serve the same
 * local stack, for example to exercise the server Sentry pipeline that `next dev` never starts.
 * The opt-in is never enough on its own: the issuer must be the loopback one `sts-local` serves,
 * and a Vercel function never presents it.
 */
function localIdentityEnabled(): boolean {
  return (
    process.env.NODE_ENV === 'development' || process.env.STS_LOCAL_IDENTITY_ENABLED === 'true'
  );
}

export function localStsIdentity(issuer: string): IdentityTokenSource | null {
  if (issuer !== LOCAL_STS_ISSUER || process.env.VERCEL === '1' || !localIdentityEnabled()) {
    return null;
  }
  return async () => {
    const path = process.env.STS_LOCAL_IDENTITY_FILE;
    const name = process.env.STS_LOCAL_WORKLOAD;
    if (!path || (name !== 'web' && name !== 'ai-gateway')) {
      throw new Error('Local STS workload identity is not configured; start the local stack');
    }
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await file.stat();
      if (
        !stat.isFile() ||
        (stat.mode & 0o077) !== 0 ||
        stat.uid !== process.getuid?.() ||
        stat.size !== 43
      ) {
        throw new Error('Local STS workload identity is not private');
      }
      const key = await file.readFile('utf8');
      if (!/^[A-Za-z0-9_-]{43}$/.test(key))
        throw new Error('Local STS workload identity is invalid');
      return `${name}.${key}`;
    } finally {
      await file.close();
    }
  };
}
