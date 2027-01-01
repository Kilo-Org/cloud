import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export function manifest(overrides: Record<string, unknown> = {}) {
  return {
    format: 1,
    lane: 'local',
    sandboxRevision: 'isolated-test-1',
    releases: [
      {
        harness: 'kilo',
        descriptorSha256: 'a'.repeat(64),
        cliVersion: '1.2.3',
        observedCliVersion: '1.2.3',
        wrapperVersion: '4.5.6',
        wrapperSdkVersion: '7.8.9',
        protocol: 'v1',
        artifacts: [
          { role: 'cli', sha256: 'b'.repeat(64), transferBytes: 100 },
          { role: 'control', sha256: 'c'.repeat(64), transferBytes: 200 },
        ],
      },
    ],
    ...overrides,
  };
}

export async function tempBundle(root: string, name = 'bundle'): Promise<string> {
  const dir = join(root, name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest()));
  return dir;
}
