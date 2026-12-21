import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { CLOUDFLARE_DEPLOY_PINS } from '../../src/constants';
import { repoRoot } from './repo';

function dedicatedScriptNames(): string[] {
  return Object.values(CLOUDFLARE_DEPLOY_PINS.reservedScriptTags).map(reserved => reserved.script);
}

it('requires cloud code owners for dedicated STS deploy scripts and their trust boundaries', () => {
  const requiredPaths = [
    ...dedicatedScriptNames().map(script => `/services/${script}/`),
    '/services/audit-relay/',
    '/packages/worker-uts-auth/',
    '/packages/secrets-client/',
    '/packages/service-token-client/',
    '/packages/worker-utils/src/internal-service-receiver.ts',
  ];
  const ownersByPath = new Map<string, string[]>();
  for (const line of readFileSync(join(repoRoot, '.github/CODEOWNERS'), 'utf8').split('\n')) {
    const [pattern, ...owners] = line.split('#', 1)[0].trim().split(/\s+/);
    if (pattern !== '') ownersByPath.set(pattern, owners);
  }
  const missing = requiredPaths.filter(
    path => !ownersByPath.get(path)?.includes('@Kilo-Org/cloud-codeowners')
  );
  expect(missing).toEqual([]);
});
