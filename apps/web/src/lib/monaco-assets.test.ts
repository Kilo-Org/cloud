import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

jest.mock('@monaco-editor/react', () => {
  const loader = { config: jest.fn() };
  return {
    loader,
    Editor: () => null,
    DiffEditor: () => null,
  };
});

import { loader } from '@monaco-editor/react';
import { Editor } from '@/components/monaco-editor';
import { MONACO_EDITOR_VERSION, MONACO_VS_PATH } from '@/lib/monaco-assets';

const SRC_ROOT = join(__dirname, '..');
const WRAPPER = 'components/monaco-editor.tsx';
// The claw file editor path is an excluded EOL product path that cannot be edited.
// Providers imports the configured wrapper globally so its direct lazy import is
// still configured before mount.
const EOL_DIRECT_IMPORTER = 'app/(app)/claw/components/FileEditorPane.tsx';
const DIRECT_MONACO_IMPORT =
  /(?:from\s+|import\s*\(\s*|require\s*\(\s*|import\s+)['"]@monaco-editor\/react['"]/;

function productionFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return productionFiles(path);
    if (!/\.(?:ts|tsx)$/.test(entry.name) || /\.(?:test|spec)\.(?:ts|tsx)$/.test(entry.name)) {
      return [];
    }
    return [relative(SRC_ROOT, path)];
  });
}

describe('monaco assets', () => {
  it('pins the installed monaco-editor package version', () => {
    const packageJsonPath = require.resolve('monaco-editor/package.json');
    const installed = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as { version: string };
    expect(MONACO_EDITOR_VERSION).toBe(installed.version);
  });

  it('serves Monaco from a same-origin versioned path', () => {
    expect(MONACO_VS_PATH).toBe(`/monaco/${MONACO_EDITOR_VERSION}/vs`);
    expect(MONACO_VS_PATH).not.toMatch(/^https?:\/\//);
  });

  it('configures the Monaco loader with the self-hosted path before editors mount', () => {
    expect(Editor).toBeDefined();
    expect(loader.config).toHaveBeenCalledWith({ paths: { vs: MONACO_VS_PATH } });
  });

  it('configures the loader globally for the excluded claw file editor', () => {
    const providers = readFileSync(join(SRC_ROOT, 'components/Providers.tsx'), 'utf8');
    expect(providers).toMatch(/import ['"]@\/components\/monaco-editor['"]/);
  });

  it('routes every other Monaco consumer through the configured wrapper', () => {
    const directImporters = productionFiles(SRC_ROOT)
      .filter(file => DIRECT_MONACO_IMPORT.test(readFileSync(join(SRC_ROOT, file), 'utf8')))
      .sort();

    expect(directImporters).toEqual([EOL_DIRECT_IMPORTER, WRAPPER].sort());
  });
});
