import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const workspace = readFileSync(new URL('../../../pnpm-workspace.yaml', import.meta.url), 'utf8');

const catalogVersion = (name: string) =>
  new RegExp(`^\\s+'?(?<name>${name})'?:\\s+(?<version>\\S+)$`, 'mu').exec(workspace)?.groups?.[
    'version'
  ];

const manifest = (name: string) =>
  readFileSync(new URL('../package.json', import.meta.resolve(name)), 'utf8');

const versionOf = (text: string) =>
  /"version":\s*"(?<version>[^"]+)"/u.exec(text)?.groups?.['version'];

const peerRangeOf = (text: string) =>
  /"ttsc":\s*"(?<range>\^[^"]+)"/u.exec(text)?.groups?.['range'];

/**
 * The transform plugin peers the compiler at its own release line. A partial
 * catalog update leaves the test transform and typecheck on different compiler
 * releases, so the workspace catalog, installed packages, and peer range must
 * all name the same coupled version.
 */
it('resolves one coupled ttsc compiler and @ttsc/unplugin transform release', () => {
  const compiler = manifest('ttsc');
  const unplugin = manifest('@ttsc/unplugin');
  const compilerVersion = versionOf(compiler);
  const compilerCatalogVersion = catalogVersion('ttsc');

  expect(compilerCatalogVersion).toBeDefined();
  expect(catalogVersion('@ttsc/unplugin')).toBe(compilerCatalogVersion);
  expect(compilerVersion).toBe(compilerCatalogVersion);
  expect(versionOf(unplugin)).toBe(compilerVersion);
  expect(peerRangeOf(unplugin)).toBe(`^${compilerVersion ?? ''}`);
});
