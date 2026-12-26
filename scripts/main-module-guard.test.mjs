import assert from 'node:assert/strict';
import test from 'node:test';
import { trackedSources, violations } from './main-module-guard.mjs';

test('reports every runtime-version-fragile and unguarded entrypoint check', () => {
  const source = [
    '// comment',
    'if (import.meta.main) main();',
    'if (import.meta.url === pathToFileURL(process.argv[1]).href) main();',
    '/* comment',
    '   if (import.meta.main) main();',
    '*/',
    'if (import.meta.url === `file://${process.argv[1]}`) main();',
    'if (real(process.argv[1]) === real(fileURLToPath(import.meta.url))) main();',
  ].join('\n');
  assert.deepEqual(violations([['scripts/fixture.mjs', source]], []), [
    'Unwaived import-meta-main scripts/fixture.mjs:2',
    'Unwaived path-to-file-url-argv scripts/fixture.mjs:3',
    'Unwaived argv-file-url-template scripts/fixture.mjs:7',
    'Unwaived realpath-argv scripts/fixture.mjs:8',
  ]);
});

test('allows supported guarded forms and comments mentioning the patterns', () => {
  const source = [
    "import { isMainModule } from './validate.mjs';",
    '',
    '// import.meta.main needs Node 24.2; process.argv[1] can be undefined when imported.',
    '/*',
    '  if (import.meta.main) main();',
    '  if (import.meta.url === pathToFileURL(process.argv[1]).href) main();',
    '  if (import.meta.url === `file://${process.argv[1]}`) main();',
    '  if (real(process.argv[1]) === real(fileURLToPath(import.meta.url))) main();',
    '*/',
    'export function isMainModule(moduleUrl, invokedPath) {',
    '  if (!invokedPath) return false;',
    '  return moduleUrl === pathToFileURL(invokedPath).href;',
    '}',
    'if (isMainModule(import.meta.url, process.argv[1])) main();',
    'if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();',
    'if (process.argv[1] && ' +
      'import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();',
    "if (typeof process.argv[1] === 'string' && " +
      'import.meta.url === pathToFileURL(process.argv[1]).href) main();',
    'if (Boolean(process.argv[1]) && ' +
      'real(process.argv[1]) === real(fileURLToPath(import.meta.url))) main();',
    'const isMain =',
    '  Boolean(process.argv[1]) &&',
    '  realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]));',
  ].join('\n');
  assert.deepEqual(violations([['scripts/allowed.mjs', source]], []), []);
});

test('a legacy waiver covers one occurrence and is removed when the site moves', () => {
  const duplicate = 'if (import.meta.main) main();\nif (import.meta.main) main();\n';
  assert.deepEqual(
    violations([['scripts/multi.mjs', duplicate]], ['import-meta-main scripts/multi.mjs']),
    ['Unwaived import-meta-main scripts/multi.mjs:2']
  );
  assert.deepEqual(
    violations(
      [['scripts/new.mjs', 'if (import.meta.main) main();\n']],
      ['import-meta-main scripts/old.mjs']
    ),
    [
      'Unwaived import-meta-main scripts/new.mjs:1',
      'Remove stale waiver: import-meta-main scripts/old.mjs',
    ]
  );
});

test('tracked non-test scripts match the exact baseline inventory', () => {
  const files = [...trackedSources()];
  assert.ok(
    files.some(([path]) => path === 'scripts/main-module-guard.mjs'),
    'trackedSources must include scripts/main-module-guard.mjs'
  );
  assert.deepEqual(violations(files), []);
});
