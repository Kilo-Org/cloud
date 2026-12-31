import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const BASE_CONFIG = resolve(ROOT, 'tsconfig.base.json');
const CONFIG_PATHS = [
  'apps/ai-gateway/tsconfig.json',
  'apps/web/tsconfig.json',
  'packages/web-shared/tsconfig.json',
];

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

function loadConfig(relativePath) {
  const absolutePath = resolve(ROOT, relativePath);
  const config = parseJsonc(readFileSync(absolutePath, 'utf8'));
  return { absolutePath, config };
}

function canonicalTarget(absoluteConfigPath, target) {
  return relative(ROOT, resolve(dirname(absoluteConfigPath), target))
    .split('\\')
    .join('/');
}

const base = parseJsonc(readFileSync(BASE_CONFIG, 'utf8'));

const expectedAliases = {
  '@kilocode/db': 'packages/db/src/index.ts',
  '@kilocode/db/*': 'packages/db/src/*',
  '@kilocode/encryption': 'packages/encryption/src/index.ts',
  '@kilocode/web-shared/*': 'packages/web-shared/src/*',
  '@kilocode/worker-utils': 'packages/worker-utils/src/index.ts',
  '@kilocode/worker-utils/*': 'packages/worker-utils/src/*',
};

test('shared compiler options live in tsconfig.base.json', () => {
  assert.equal(base.compilerOptions.strict, true);
  assert.equal(base.compilerOptions.target, 'es2017');
  assert.equal(base.compilerOptions.jsx, 'react-jsx');
});

test('consumer configs extend the shared base and do not re-declare its options', () => {
  for (const configPath of CONFIG_PATHS) {
    const { absolutePath, config } = loadConfig(configPath);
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
  for (const configPath of CONFIG_PATHS) {
    const { absolutePath, config } = loadConfig(configPath);
    const paths = config.compilerOptions?.paths ?? {};
    for (const [alias, expectedTarget] of Object.entries(expectedAliases)) {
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
    const { absolutePath, config } = loadConfig(configPath);
    const targets = config.compilerOptions?.paths?.['@/*'];
    assert.ok(Array.isArray(targets) && targets.length > 0, `${configPath} is missing @/*`);
    assert.equal(
      canonicalTarget(absolutePath, targets[0]),
      `${configPath.slice(0, configPath.lastIndexOf('/'))}/src/*`,
      `${configPath} @/* must stay app-local`
    );
  }

  const webShared = loadConfig('packages/web-shared/tsconfig.json').config;
  assert.equal(webShared.compilerOptions?.paths?.['@/*'], undefined);
});
