// Pins the Babel rewrite that turns imports from the shared icon barrel into
// direct lucide-react-native/icons/* default imports. Without it, the barrel's
// eager re-exports pull every icon module into the mobile boot path.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const appRequire = createRequire(path.join(appDir, 'package.json'));
const iconsFile = path.join(appDir, 'src/components/ui/icons.ts');

type BabelConfig = { plugins: unknown[] };
const babelConfigModule = appRequire(path.join(appDir, 'babel.config.js')) as (api: {
  cache(value: boolean): void;
}) => BabelConfig;
const babelConfig = babelConfigModule({ cache() {} });

type BabelCore = {
  transformSync(source: string, options: Record<string, unknown>): { code?: string | null } | null;
};

function loadBabelCore(): BabelCore {
  const candidates: Array<ReturnType<typeof createRequire>> = [appRequire];
  try {
    candidates.push(createRequire(appRequire.resolve('babel-preset-expo')));
  } catch {}
  for (const candidate of candidates) {
    try {
      return candidate('@babel/core') as BabelCore;
    } catch {}
  }
  throw new Error('Cannot load @babel/core: neither it nor babel-preset-expo resolves.');
}

const babel = loadBabelCore();

function transform(source: string, filename: string): string {
  const result = babel.transformSync(source, {
    filename,
    cwd: appDir,
    babelrc: false,
    configFile: false,
    plugins: babelConfig.plugins,
    parserOpts: { sourceType: 'module', plugins: ['typescript', 'jsx'] },
  });
  return result?.code ?? '';
}

function sourceFile(...segments: string[]): string {
  return path.join(appDir, 'src', ...segments);
}

function stripTypeOnlyImports(code: string): string {
  return code.replace(/import\s+type\s*\{[\s\S]*?\}\s*from\s*['"][^'"]+['"];?/g, '');
}

function importFromPattern(name: string, modulePath: string): RegExp {
  return new RegExp(`import\\s+${name}\\s+from\\s+['"]${modulePath.replaceAll('/', '\\/')}['"]`);
}

const iconExports = [
  ...readFileSync(iconsFile, 'utf8').matchAll(
    /export\s*\{\s*default\s+as\s+([A-Za-z_$][\w$]*)\s*\}\s*from\s*['"]lucide-react-native\/icons\/([^'"]+)['"]/g
  ),
].map(match => ({ name: match[1]!, target: match[2]! }));

describe('babel-plugin-lucide-icons', () => {
  it('rewrites every exported icon barrel name to its declared target module', () => {
    expect(iconExports.length).toBeGreaterThan(0);
    const names = iconExports.map(entry => entry.name).join(', ');
    const source = `import { ${names} } from '@/components/ui/icons';`;
    const code = transform(source, sourceFile('components/icons-barrel-map.ts'));

    for (const { name, target } of iconExports) {
      expect(code).toMatch(importFromPattern(name, `lucide-react-native/icons/${target}`));
    }
    expect(stripTypeOnlyImports(code)).not.toContain('@/components/ui/icons');
  });

  it('rewrites the boot-path tab layout imports', () => {
    const filename = sourceFile('app/(app)/(tabs)/_layout.tsx');
    const code = transform(readFileSync(filename, 'utf8'), filename);

    for (const [name, target] of [
      ['Bot', 'bot'],
      ['House', 'house'],
      ['MessageCircle', 'message-circle'],
      ['UserRound', 'user-round'],
    ] as const) {
      expect(code).toMatch(importFromPattern(name, `lucide-react-native/icons/${target}`));
    }
    expect(stripTypeOnlyImports(code)).not.toContain('@/components/ui/icons');
  });

  it('rewrites mixed value and type imports without leaving a runtime barrel import', () => {
    const filename = sourceFile('components/query-error.tsx');
    const code = transform(readFileSync(filename, 'utf8'), filename);

    for (const [name, target] of [
      ['AlertCircle', 'circle-alert'],
      ['Lock', 'lock'],
      ['RotateCcw', 'rotate-ccw'],
      ['SearchX', 'search-x'],
      ['ServerCrash', 'server-crash'],
      ['WifiOff', 'wifi-off'],
    ] as const) {
      expect(code).toMatch(importFromPattern(name, `lucide-react-native/icons/${target}`));
    }
    expect(code).toMatch(
      /import\s+type\s*\{[^}]*LucideIcon[^}]*\}\s*from\s*['"]@\/components\/ui\/icons['"]/
    );
    expect(stripTypeOnlyImports(code)).not.toContain('@/components/ui/icons');
  });

  it('preserves local aliases', () => {
    const code = transform(
      `import { Bot as BotIcon, File as FileIcon, type LucideIcon } from '@/components/ui/icons';`,
      sourceFile('components/aliases.tsx')
    );

    expect(code).toMatch(importFromPattern('BotIcon', 'lucide-react-native/icons/bot'));
    expect(code).toMatch(importFromPattern('FileIcon', 'lucide-react-native/icons/file'));
    expect(code).toMatch(/import\s+type\s*\{[^}]*LucideIcon[^}]*\}/);
    expect(stripTypeOnlyImports(code)).not.toContain('@/components/ui/icons');
  });

  it('leaves unmapped value specifiers on the barrel without recursing', () => {
    const code = transform(
      `import { Bot, NotAnIcon } from '@/components/ui/icons';`,
      sourceFile('components/unmapped.tsx')
    );

    expect(code).toMatch(importFromPattern('Bot', 'lucide-react-native/icons/bot'));
    expect(code).toMatch(/import\s*\{\s*NotAnIcon\s*\}\s*from\s*['"]@\/components\/ui\/icons['"]/);
    expect(code).not.toMatch(/Bot[^;]*from\s*['"]@\/components\/ui\/icons['"]/);
  });

  it('rewrites relative imports that resolve to the icon barrel', () => {
    const fromSibling = transform(
      `import { Bot } from './ui/icons';`,
      sourceFile('components/feature.tsx')
    );
    const fromParent = transform(
      `import { House } from '../components/ui/icons';`,
      sourceFile('lib/feature.ts')
    );

    expect(fromSibling).toMatch(importFromPattern('Bot', 'lucide-react-native/icons/bot'));
    expect(stripTypeOnlyImports(fromSibling)).not.toContain('./ui/icons');
    expect(fromParent).toMatch(importFromPattern('House', 'lucide-react-native/icons/house'));
    expect(stripTypeOnlyImports(fromParent)).not.toContain('../components/ui/icons');
  });

  it('leaves type-only, namespace, and default imports untouched', () => {
    const typeOnly = transform(
      `import type { LucideIcon } from '@/components/ui/icons';`,
      sourceFile('components/type-only.ts')
    );
    const namespace = transform(
      `import * as Icons from '@/components/ui/icons';`,
      sourceFile('components/namespace.ts')
    );
    const defaultImport = transform(
      `import Icons from '@/components/ui/icons';`,
      sourceFile('components/default.ts')
    );

    expect(typeOnly).toContain('@/components/ui/icons');
    expect(typeOnly).not.toContain('lucide-react-native/icons/');
    expect(namespace).toContain('@/components/ui/icons');
    expect(namespace).not.toContain('lucide-react-native/icons/');
    expect(defaultImport).toContain('@/components/ui/icons');
    expect(defaultImport).not.toContain('lucide-react-native/icons/');
  });

  it('rewrites named barrel re-exports to direct icon modules', () => {
    const filename = sourceFile('components/kilo-pass/kilo-pass-icon.tsx');
    const code = transform(readFileSync(filename, 'utf8'), filename);

    expect(code).toMatch(
      /export\s*\{\s*default\s+as\s+KiloPassIcon\s*\}\s*from\s*['"]lucide-react-native\/icons\/crown['"]/
    );
    expect(code).not.toContain('@/components/ui/icons');
  });

  it('rewrites mixed re-exports without leaving a runtime barrel dependency', () => {
    const code = transform(
      `export { Bot as BotIcon, NotAnIcon, type LucideIcon } from '@/components/ui/icons';`,
      sourceFile('components/reexports.ts')
    );

    expect(code).toMatch(
      /export\s*\{\s*default\s+as\s+BotIcon\s*\}\s*from\s*['"]lucide-react-native\/icons\/bot['"]/
    );
    expect(code).toMatch(/export\s*\{\s*NotAnIcon\s*\}\s*from\s*['"]@\/components\/ui\/icons['"]/);
    expect(code).toMatch(
      /export\s*type\s*\{[^}]*LucideIcon[^}]*\}\s*from\s*['"]@\/components\/ui\/icons['"]/
    );
    expect(code).not.toMatch(/Bot[^;]*from\s*['"]@\/components\/ui\/icons['"]/);
  });

  it('leaves type-only and wildcard re-exports untouched', () => {
    const typeOnly = transform(
      `export type { LucideIcon } from '@/components/ui/icons';`,
      sourceFile('components/reexport-type.ts')
    );
    const wildcard = transform(
      `export * from '@/components/ui/icons';`,
      sourceFile('components/reexport-wildcard.ts')
    );

    expect(typeOnly).toContain('@/components/ui/icons');
    expect(typeOnly).not.toContain('lucide-react-native/icons/');
    expect(wildcard).toContain('@/components/ui/icons');
    expect(wildcard).not.toContain('lucide-react-native/icons/');
  });

  it('leaves imports outside the app source tree untouched', () => {
    const scriptFile = path.join(appDir, 'scripts/fixture.ts');
    const nodeModuleFile = path.join(appDir, 'node_modules/fixture/index.ts');
    const source = `import { Bot } from '@/components/ui/icons';`;

    expect(transform(source, scriptFile)).toContain('@/components/ui/icons');
    expect(transform(source, scriptFile)).not.toContain('lucide-react-native/icons/');
    expect(transform(source, nodeModuleFile)).toContain('@/components/ui/icons');
    expect(transform(source, nodeModuleFile)).not.toContain('lucide-react-native/icons/');
  });
});
