import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { decodeModuleRecord, SBOM_MODULES_DIR_ENV } from './sbom-module-record.mjs';
import { sbomModulesPlugin } from './sbom-modules-plugin';

const previousDir = process.env[SBOM_MODULES_DIR_ENV];

afterEach(() => {
  if (previousDir === undefined) {
    delete process.env[SBOM_MODULES_DIR_ENV];
  } else {
    process.env[SBOM_MODULES_DIR_ENV] = previousDir;
  }
});

type BundleHook = {
  generateBundle: (
    options: unknown,
    bundle: Record<
      string,
      | { type: 'chunk'; fileName: string; modules: Record<string, { renderedLength: number }> }
      | { type: 'asset'; fileName: string; source: string; originalFileNames: string[] }
    >
  ) => void;
};

describe('sbomModulesPlugin', () => {
  it('is disabled when KILO_EXTENSION_SBOM_MODULES_DIR is unset or empty', () => {
    delete process.env[SBOM_MODULES_DIR_ENV];
    expect(sbomModulesPlugin()).toBe(false);

    process.env[SBOM_MODULES_DIR_ENV] = '';
    expect(sbomModulesPlugin()).toBe(false);
  });

  it('writes a deterministically ordered record that the shared decoder accepts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sbom-plugin-'));
    process.env[SBOM_MODULES_DIR_ENV] = dir;

    const plugin = sbomModulesPlugin();
    expect(plugin).not.toBe(false);
    const hook = (plugin as unknown as BundleHook).generateBundle;

    hook(
      {},
      {
        'b.js': {
          type: 'chunk',
          fileName: 'b.js',
          modules: {
            '/repo/z.ts': { renderedLength: 5 },
            '/repo/a.ts': { renderedLength: 10 },
            '/repo/zero.ts': { renderedLength: 0 },
          },
        },
        'a.png': {
          type: 'asset',
          fileName: 'a.png',
          source: 'png',
          originalFileNames: ['/repo/public/z.png', '/repo/public/a.png'],
        },
      }
    );

    const files = readdirSync(dir);
    expect(files).toHaveLength(1);
    const [file] = files;
    if (file === undefined) {
      throw new Error('expected a module record file');
    }
    const raw = readFileSync(join(dir, file), 'utf8');
    expect(raw.endsWith('\n')).toBe(true);

    const decoded = decodeModuleRecord(file, JSON.parse(raw));
    expect(decoded).toEqual({
      modules: [
        { id: '/repo/a.ts', bytes: 10 },
        { id: '/repo/z.ts', bytes: 5 },
      ],
      assets: [
        { file: '/repo/public/a.png', bytes: 3 },
        { file: '/repo/public/z.png', bytes: 3 },
      ],
    });
  });
});
