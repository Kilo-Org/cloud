import { readFileSync } from 'fs';
import { join } from 'path';

import { load as loadYaml } from 'js-yaml';

const repoRoot = join(__dirname, '../../../..');

type EnvVarManifestEntry = {
  targets?: string[];
};

type EnvManifest = {
  vars?: Record<string, EnvVarManifestEntry>;
};

function readWebEnvKeys(): string[] {
  return readFileSync(join(repoRoot, 'apps/web/.env'), 'utf8')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.length > 0 && !line.startsWith('#'))
    .map(
      line =>
        line
          .replace(/^export\s+/, '')
          .split('=')[0]
          ?.trim() ?? ''
    )
    .filter(key => key.length > 0);
}

describe('apps/web/.env single source of truth', () => {
  it('does not define variables managed for vercel:kilocode-app in config/env/vercel.yaml', () => {
    const manifest = loadYaml(
      readFileSync(join(repoRoot, 'config/env/vercel.yaml'), 'utf8')
    ) as EnvManifest;
    const managedForWeb = new Set(
      Object.entries(manifest.vars ?? {})
        .filter(([, entry]) => entry.targets?.includes('vercel:kilocode-app'))
        .map(([key]) => key)
    );

    const duplicated = readWebEnvKeys().filter(key => managedForWeb.has(key));

    expect(duplicated).toEqual([]);
  });
});
