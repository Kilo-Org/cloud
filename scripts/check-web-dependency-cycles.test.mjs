import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { findDependencyCycles } from './check-web-dependency-cycles.mjs';

function fixture(files, { paths = { '@/*': ['./src/*'] }, tsconfig = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'web-dependency-cycles-'));
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(
    join(root, 'tsconfig.json'),
    tsconfig ??
      `{\n  // Generated fixture with a JSONC comment.\n  "compilerOptions": { "paths": ${JSON.stringify(paths)} }\n}\n`
  );
  for (const [name, source] of Object.entries(files)) {
    const path = join(root, 'src', name);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, source);
  }
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('detects a two-file value import cycle', async () => {
  const { root, cleanup } = fixture({
    'a.ts': "import { b } from './b';\nexport const a = b + 1;\n",
    'b.ts': "import { a } from './a';\nexport const b = a + 1;\n",
  });
  try {
    const result = await findDependencyCycles({ webDir: root });
    assert.equal(result.parseErrors.length, 0);
    assert.equal(result.cycles.length, 1);
    assert.deepEqual(result.cycles[0].sort(), ['src/a.ts', 'src/b.ts']);
  } finally {
    cleanup();
  }
});

test('detects a two-file CommonJS require cycle', async () => {
  const { root, cleanup } = fixture({
    'a.cjs': "const b = require('./b.cjs');\nmodule.exports = { a: b };\n",
    'b.cjs': "const a = require('./a.cjs');\nmodule.exports = { b: a };\n",
  });
  try {
    const result = await findDependencyCycles({ webDir: root });
    assert.equal(result.parseErrors.length, 0);
    assert.equal(result.cycles.length, 1);
    assert.deepEqual(result.cycles[0].sort(), ['src/a.cjs', 'src/b.cjs']);
  } finally {
    cleanup();
  }
});

test('detects a two-file TypeScript import-equals require cycle', async () => {
  const { root, cleanup } = fixture({
    'a.ts': "import b = require('./b');\nexport const a = b;\n",
    'b.ts': "import a = require('./a');\nexport const b = a;\n",
  });
  try {
    const result = await findDependencyCycles({ webDir: root });
    assert.equal(result.parseErrors.length, 0);
    assert.equal(result.cycles.length, 1);
    assert.deepEqual(result.cycles[0].sort(), ['src/a.ts', 'src/b.ts']);
  } finally {
    cleanup();
  }
});

test('detects a three-file value import cycle', async () => {
  const { root, cleanup } = fixture({
    'a.ts': "import { b } from './b';\nexport const a = b;\n",
    'b.ts': "import { c } from './c';\nexport const b = c;\n",
    'c.ts': "import { a } from './a';\nexport const c = a;\n",
  });
  try {
    const result = await findDependencyCycles({ webDir: root });
    assert.equal(result.cycles.length, 1);
    assert.deepEqual([...result.cycles[0]].sort(), ['src/a.ts', 'src/b.ts', 'src/c.ts']);
  } finally {
    cleanup();
  }
});

test('detects a cycle through a barrel re-export', async () => {
  const { root, cleanup } = fixture({
    'a.ts': "import { b } from './barrel';\nexport const a = b;\n",
    'barrel.ts': "export * from './b';\n",
    'b.ts': "import { a } from './a';\nexport const b = a;\n",
  });
  try {
    const result = await findDependencyCycles({ webDir: root });
    assert.equal(result.cycles.length, 1);
    assert.deepEqual([...result.cycles[0]].sort(), ['src/a.ts', 'src/b.ts', 'src/barrel.ts']);
  } finally {
    cleanup();
  }
});

test('detects a cycle through a dot barrel import of the current directory', async () => {
  const { root, cleanup } = fixture({
    'index.ts': "import { a } from './a';\nexport const root = a;\n",
    'a.ts': "import { root } from '.';\nexport const a = root;\n",
  });
  try {
    const result = await findDependencyCycles({ webDir: root });
    assert.equal(result.cycles.length, 1);
    assert.deepEqual([...result.cycles[0]].sort(), ['src/a.ts', 'src/index.ts']);
  } finally {
    cleanup();
  }
});

test('detects a cycle through a parent barrel import', async () => {
  const { root, cleanup } = fixture({
    'index.ts': "import { a } from './pkg/a';\nexport const root = a;\n",
    'pkg/a.ts': "import { root } from '..';\nexport const a = root;\n",
  });
  try {
    const result = await findDependencyCycles({ webDir: root });
    assert.equal(result.cycles.length, 1);
    assert.deepEqual([...result.cycles[0]].sort(), ['src/index.ts', 'src/pkg/a.ts']);
  } finally {
    cleanup();
  }
});

test('fails closed when the source directory is missing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'web-dependency-cycles-missing-src-'));
  try {
    writeFileSync(
      join(root, 'tsconfig.json'),
      '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}\n'
    );
    await assert.rejects(findDependencyCycles({ webDir: root }), /ENOENT/);
    const script = fileURLToPath(new URL('./check-web-dependency-cycles.mjs', import.meta.url));
    const run = spawnSync(process.execPath, [script, root], { encoding: 'utf8' });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /check-web-dependency-cycles:.*ENOENT/);
    assert.doesNotMatch(run.stdout, /0 cycles/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('keeps JSONC string literals containing ,} and ,] intact', async () => {
  const { root, cleanup } = fixture(
    {
      'a.ts': "import { b } from '@/b';\nexport const a = b;\n",
      'b.ts': "import { a } from '@/a';\nexport const b = a;\n",
    },
    {
      tsconfig: `{
  // JSONC comment mentioning ,}
  "compilerOptions": {
    "note": "literal ,} and ,] stay intact",
    "paths": {
      "@/*": ["./src/*",],
    },
  },
}
`,
    }
  );
  try {
    const result = await findDependencyCycles({ webDir: root });
    assert.equal(result.parseErrors.length, 0);
    assert.equal(result.cycles.length, 1);
    assert.deepEqual([...result.cycles[0]].sort(), ['src/a.ts', 'src/b.ts']);
  } finally {
    cleanup();
  }
});

test('inherits path aliases through a relative tsconfig extends chain', async () => {
  const root = mkdtempSync(join(tmpdir(), 'web-dependency-cycles-extends-'));
  try {
    mkdirSync(join(root, 'web/src'), { recursive: true });
    mkdirSync(join(root, 'shared'), { recursive: true });
    writeFileSync(
      join(root, 'tsconfig.base.json'),
      JSON.stringify({ compilerOptions: { paths: { '@/*': ['./shared/*'] } } })
    );
    writeFileSync(
      join(root, 'web/tsconfig.json'),
      JSON.stringify({ extends: '../tsconfig.base.json' })
    );
    writeFileSync(
      join(root, 'web/src/a.ts'),
      "import { v } from '@/value';\nexport const a = v;\n"
    );
    writeFileSync(
      join(root, 'shared/value.ts'),
      "import { a } from '../web/src/a';\nexport const v = a;\n"
    );
    const result = await findDependencyCycles({ webDir: join(root, 'web') });
    assert.equal(result.cycles.length, 1);
    assert.deepEqual([...result.cycles[0]].sort(), ['../shared/value.ts', 'src/a.ts']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('child paths replace inherited paths entirely while child-only aliases resolve', async () => {
  const root = mkdtempSync(join(tmpdir(), 'web-dependency-cycles-extends-replace-'));
  try {
    mkdirSync(join(root, 'web/src'), { recursive: true });
    mkdirSync(join(root, 'shared'), { recursive: true });
    writeFileSync(
      join(root, 'tsconfig.base.json'),
      JSON.stringify({ compilerOptions: { paths: { '@base/*': ['./shared/*'] } } })
    );
    writeFileSync(
      join(root, 'web/tsconfig.json'),
      JSON.stringify({
        extends: '../tsconfig.base.json',
        compilerOptions: { paths: { '@/*': ['./src/*'] } },
      })
    );
    writeFileSync(
      join(root, 'web/src/a.ts'),
      "import { v } from '@base/value';\nexport const a = v;\n"
    );
    writeFileSync(
      join(root, 'shared/value.ts'),
      "import { a } from '../web/src/a';\nexport const v = a;\n"
    );
    writeFileSync(join(root, 'web/src/c.ts'), "import { d } from '@/d';\nexport const c = d;\n");
    writeFileSync(join(root, 'web/src/d.ts'), "import { c } from '@/c';\nexport const d = c;\n");
    const result = await findDependencyCycles({ webDir: join(root, 'web') });
    assert.equal(result.cycles.length, 1);
    assert.deepEqual([...result.cycles[0]].sort(), ['src/c.ts', 'src/d.ts']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('array extends use the later paths replacement in order', async () => {
  const root = mkdtempSync(join(tmpdir(), 'web-dependency-cycles-extends-array-'));
  try {
    mkdirSync(join(root, 'web/src'), { recursive: true });
    mkdirSync(join(root, 'one'), { recursive: true });
    mkdirSync(join(root, 'two'), { recursive: true });
    writeFileSync(
      join(root, 'base1.json'),
      JSON.stringify({
        compilerOptions: { paths: { '@shared/*': ['./one/*'], '@onlyone/*': ['./one/*'] } },
      })
    );
    writeFileSync(
      join(root, 'base2.json'),
      JSON.stringify({ compilerOptions: { paths: { '@shared/*': ['./two/*'] } } })
    );
    writeFileSync(
      join(root, 'web/tsconfig.json'),
      JSON.stringify({ extends: ['../base1.json', '../base2.json'] })
    );
    writeFileSync(
      join(root, 'web/src/a.ts'),
      "import { v } from '@shared/value';\nexport const a = v;\n"
    );
    writeFileSync(
      join(root, 'one/value.ts'),
      "import { a } from '../web/src/a';\nexport const v = a;\n"
    );
    writeFileSync(
      join(root, 'two/value.ts'),
      "import { a } from '../web/src/a';\nexport const v = a;\n"
    );
    const result = await findDependencyCycles({ webDir: join(root, 'web') });
    assert.equal(result.cycles.length, 1);
    assert.deepEqual([...result.cycles[0]].sort(), ['../two/value.ts', 'src/a.ts']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('preserves declared target order for multi-target path fallbacks', async () => {
  const { root, cleanup } = fixture(
    {
      'a.ts': "import { b } from '@lib/b';\nexport const a = b;\n",
      'one/b.ts': "import { a } from '@/a';\nexport const b = a;\n",
      'two/b.ts': 'export const b = 1;\n',
    },
    { paths: { '@/*': ['./src/*'], '@lib/*': ['./src/one/*', './src/two/*'] } }
  );
  try {
    const result = await findDependencyCycles({ webDir: root });
    assert.equal(result.cycles.length, 1);
    assert.deepEqual([...result.cycles[0]].sort(), ['src/a.ts', 'src/one/b.ts']);
  } finally {
    cleanup();
  }
});

test('fails closed for unsupported bare-package tsconfig extends', async () => {
  const root = mkdtempSync(join(tmpdir(), 'web-dependency-cycles-extends-package-'));
  try {
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(
      join(root, 'tsconfig.json'),
      JSON.stringify({ extends: 'some-package/tsconfig.json' })
    );
    await assert.rejects(
      findDependencyCycles({ webDir: root }),
      /unsupported tsconfig extends package some-package\/tsconfig\.json/
    );
    const script = fileURLToPath(new URL('./check-web-dependency-cycles.mjs', import.meta.url));
    const run = spawnSync(process.execPath, [script, root], { encoding: 'utf8' });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /unsupported tsconfig extends package/);
    assert.doesNotMatch(run.stdout, /0 cycles/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('resolves tsconfig path aliases such as @/', async () => {
  const { root, cleanup } = fixture({
    'a.ts': "import { b } from '@/lib/b';\nexport const a = b;\n",
    'lib/b.ts': "import { a } from '@/a';\nexport const b = a;\n",
  });
  try {
    const result = await findDependencyCycles({ webDir: root });
    assert.equal(result.cycles.length, 1);
    assert.deepEqual([...result.cycles[0]].sort(), ['src/a.ts', 'src/lib/b.ts']);
  } finally {
    cleanup();
  }
});

test('ignores type-only imports and exports because they are erased at runtime', async () => {
  const { root, cleanup } = fixture({
    'a.ts': "import type { B } from './b';\nexport type { C } from './c';\nexport const a = 1;\n",
    'b.ts': "import { type A } from './a';\nexport type B = A;\n",
    'c.ts': "export { type A } from './a';\nexport type C = number;\n",
  });
  try {
    const result = await findDependencyCycles({ webDir: root });
    assert.equal(result.parseErrors.length, 0);
    assert.deepEqual(result.cycles, []);
  } finally {
    cleanup();
  }
});

test('detects a dynamic import cycle', async () => {
  const { root, cleanup } = fixture({
    'a.ts': "export async function load() {\n  return import('./b');\n}\n",
    'b.ts': "export async function load() {\n  return import('./a');\n}\n",
  });
  try {
    const result = await findDependencyCycles({ webDir: root });
    assert.equal(result.cycles.length, 1);
    assert.deepEqual([...result.cycles[0]].sort(), ['src/a.ts', 'src/b.ts']);
  } finally {
    cleanup();
  }
});

test('allows a mixed type and value import when the value edge is acyclic', async () => {
  const { root, cleanup } = fixture({
    'a.ts': "import { type Shape, helper } from './b';\nexport const value = helper;\n",
    'b.ts': 'export type Shape = { id: string };\nexport const helper = 1;\n',
  });
  try {
    const result = await findDependencyCycles({ webDir: root });
    assert.equal(result.parseErrors.length, 0);
    assert.deepEqual(result.cycles, []);
  } finally {
    cleanup();
  }
});

test('fails closed when a source file has a syntax error', async () => {
  const { root, cleanup } = fixture({
    'broken.ts': 'export const broken = ;\n',
    'a.ts': 'export const a = 1;\n',
  });
  try {
    const result = await findDependencyCycles({ webDir: root });
    assert.ok(result.parseErrors.length > 0);
    assert.ok(result.parseErrors.some(error => error.includes('src/broken.ts')));
    assert.deepEqual(result.cycles, []);
    const script = fileURLToPath(new URL('./check-web-dependency-cycles.mjs', import.meta.url));
    const run = spawnSync(process.execPath, [script, root], { encoding: 'utf8' });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /src\/broken\.ts/);
    assert.doesNotMatch(run.stdout, /0 cycles/);
  } finally {
    cleanup();
  }
});

test('resolves exact tsconfig path aliases without prefix-matching longer specifiers', async () => {
  const { root, cleanup } = fixture(
    {
      'a.ts': "import { v } from '@exact';\nexport const a = v;\n",
      'exact-target.ts':
        "import { a } from './a';\nimport { c } from './c';\nexport const v = a + c;\n",
      'c.ts': "import { v } from '@exact/sub';\nexport const c = v;\n",
    },
    { paths: { '@exact': ['./src/exact-target.ts'] } }
  );
  try {
    const result = await findDependencyCycles({ webDir: root });
    assert.equal(result.parseErrors.length, 0);
    assert.equal(result.cycles.length, 1);
    assert.deepEqual([...result.cycles[0]].sort(), ['src/a.ts', 'src/exact-target.ts']);
  } finally {
    cleanup();
  }
});

test('falls through to later path-alias targets when the first target file is missing', async () => {
  const { root, cleanup } = fixture(
    {
      'a.ts': "import { b } from '@lib/b';\nexport const a = b;\n",
      'two/b.ts': "import { a } from '@/a';\nexport const b = a;\n",
    },
    { paths: { '@/*': ['./src/*'], '@lib/*': ['./src/one/*', './src/two/*'] } }
  );
  try {
    const result = await findDependencyCycles({ webDir: root });
    assert.equal(result.parseErrors.length, 0);
    assert.equal(result.cycles.length, 1);
    assert.deepEqual([...result.cycles[0]].sort(), ['src/a.ts', 'src/two/b.ts']);
  } finally {
    cleanup();
  }
});

test('detects cycles across all supported non-.ts source extensions', async () => {
  const { root, cleanup } = fixture({
    'a.tsx': "import { b } from './b';\nexport const A = () => <div>{b}</div>;\n",
    'b.jsx': "import { c } from './c';\nexport const B = () => <span>{c}</span>;\n",
    'c.js': "import { d } from './d';\nexport const c = d;\n",
    'd.mjs': "import { e } from './e';\nexport const d = e;\n",
    'e.cjs': "const { f } = require('./f');\nmodule.exports = { e: f };\n",
    'f.mts': "import { g } from './g';\nexport const f: number = g;\n",
    'g.cts': "const { A } = require('./a');\nmodule.exports = { g: A };\n",
  });
  try {
    const result = await findDependencyCycles({ webDir: root });
    assert.equal(result.parseErrors.length, 0);
    assert.equal(result.cycles.length, 1);
    assert.deepEqual([...result.cycles[0]].sort(), [
      'src/a.tsx',
      'src/b.jsx',
      'src/c.js',
      'src/d.mjs',
      'src/e.cjs',
      'src/f.mts',
      'src/g.cts',
    ]);
  } finally {
    cleanup();
  }
});

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BASE_CONFIG = resolve(REPO_ROOT, 'tsconfig.base.json');
const TSCONFIG_PATHS = [
  'apps/ai-gateway/tsconfig.json',
  'apps/web/tsconfig.json',
  'packages/web-shared/tsconfig.json',
];
const EXPECTED_ALIASES = {
  '@kilocode/db': 'packages/db/src/index.ts',
  '@kilocode/db/*': 'packages/db/src/*',
  '@kilocode/encryption': 'packages/encryption/src/index.ts',
  '@kilocode/web-shared/*': 'packages/web-shared/src/*',
  '@kilocode/worker-utils': 'packages/worker-utils/src/index.ts',
  '@kilocode/worker-utils/*': 'packages/worker-utils/src/*',
};

function parseJsonc(source) {
  let stripped = '';
  let inString = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    const next = source[i + 1];
    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false;
        stripped += ch;
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inString) {
      stripped += ch;
      if (ch === '\\') {
        stripped += source[++i];
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      stripped += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i++;
      continue;
    }
    stripped += ch;
  }
  return JSON.parse(stripped.replace(/,\s*([}\]])/g, '$1'));
}

function loadTsconfig(relativePath) {
  const absolutePath = resolve(REPO_ROOT, relativePath);
  return { absolutePath, config: parseJsonc(readFileSync(absolutePath, 'utf8')) };
}

function canonicalTarget(absoluteConfigPath, target) {
  return relative(REPO_ROOT, resolve(dirname(absoluteConfigPath), target))
    .split('\\')
    .join('/');
}

test('shared compiler options live in the repo-root base tsconfig', () => {
  const base = parseJsonc(readFileSync(BASE_CONFIG, 'utf8'));
  assert.equal(base.compilerOptions.strict, true);
  assert.equal(base.compilerOptions.target, 'es2017');
  assert.equal(base.compilerOptions.jsx, 'react-jsx');
});

test('consumer tsconfigs extend the base without re-declaring its options', () => {
  const base = parseJsonc(readFileSync(BASE_CONFIG, 'utf8'));
  for (const configPath of TSCONFIG_PATHS) {
    const { absolutePath, config } = loadTsconfig(configPath);
    assert.equal(typeof config.extends, 'string', `${configPath} must extend the shared base`);
    assert.equal(
      resolve(dirname(absolutePath), config.extends),
      BASE_CONFIG,
      `${configPath} must extend repo-root tsconfig.base.json`
    );
    const options = config.compilerOptions ?? {};
    for (const key of Object.keys(base.compilerOptions)) {
      assert.ok(
        !(key in options),
        `${configPath} redundantly declares shared compiler option ${key}`
      );
    }
    assert.notEqual(options.strict, false, `${configPath} must not disable strict mode`);
  }
});

test('shared workspace aliases resolve to identical canonical targets', () => {
  for (const configPath of TSCONFIG_PATHS) {
    const { absolutePath, config } = loadTsconfig(configPath);
    const paths = config.compilerOptions?.paths ?? {};
    for (const [alias, expectedTarget] of Object.entries(EXPECTED_ALIASES)) {
      const targets = paths[alias];
      assert.ok(Array.isArray(targets) && targets.length > 0, `${configPath} is missing ${alias}`);
      assert.equal(
        canonicalTarget(absolutePath, targets[0]),
        expectedTarget,
        `${configPath} maps ${alias} to a drifted target`
      );
    }
  }
});

test('app-local @/* aliases stay scoped to the owning package', () => {
  for (const configPath of ['apps/ai-gateway/tsconfig.json', 'apps/web/tsconfig.json']) {
    const { absolutePath, config } = loadTsconfig(configPath);
    const targets = config.compilerOptions?.paths?.['@/*'];
    assert.ok(Array.isArray(targets) && targets.length > 0, `${configPath} is missing @/*`);
    assert.equal(
      canonicalTarget(absolutePath, targets[0]),
      `${configPath.slice(0, configPath.lastIndexOf('/'))}/src/*`,
      `${configPath} @/* must stay app-local`
    );
  }

  const webShared = loadTsconfig('packages/web-shared/tsconfig.json').config;
  assert.equal(webShared.compilerOptions?.paths?.['@/*'], undefined);
});
