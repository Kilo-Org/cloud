import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

interface PackageManifest {
  devDependencies?: Record<string, string>;
}

const manifest = JSON.parse(
  readFileSync(resolve(__dirname, '../package.json'), 'utf8')
) as PackageManifest;

describe('jest toolchain', () => {
  it('pins Jest 30 and its matching type definitions', () => {
    expect(manifest.devDependencies?.jest).toBe('30.5.2');
    expect(manifest.devDependencies?.['@types/jest']).toBe('30.0.0');
    const installed = JSON.parse(
      readFileSync(resolve(__dirname, '../node_modules/jest/package.json'), 'utf8')
    ) as { version: string };
    expect(installed.version).toBe(manifest.devDependencies?.jest);
  });
});
