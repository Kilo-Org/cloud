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
    'if (process.argv[1] && ' + 'import.meta.url === `file://${process.argv[1]}`) main();',
    'const isMain =',
    '  Boolean(process.argv[1]) &&',
    '  realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]));',
  ].join('\n');
  assert.deepEqual(violations([['scripts/allowed.mjs', source]], []), []);
});

test('recognizes guards across groups in the enclosing && chain', () => {
  const source = [
    'if (process.argv[1] && check({ ok: true }) && ' +
      'import.meta.url === pathToFileURL(process.argv[1]).href) main();',
    'if (process.argv[1] && foo(bar(pathToFileURL(process.argv[1])))) main();',
    'if (process.argv[1] && (check(), pathToFileURL(process.argv[1]))) main();',
    'if (process.argv[1] && (fallback || pathToFileURL(process.argv[1]))) main();',
    'if (process.argv[1] && maybe?.value(pathToFileURL(process.argv[1]))) main();',
  ].join('\n');
  assert.deepEqual(violations([['scripts/guarded-groups.mjs', source]], []), []);
});

test('recognizes guards after statement keywords', () => {
  const source = [
    'function main() { return process.argv[1] && ' +
      'import.meta.url === pathToFileURL(process.argv[1]).href; }',
    'function fail() { throw process.argv[1] && ' +
      'import.meta.url === pathToFileURL(process.argv[1]).href; }',
    'if (ready) main(); else process.argv[1] && ' +
      'import.meta.url === pathToFileURL(process.argv[1]).href;',
    'switch (mode) { case process.argv[1] && ' + '`file://${process.argv[1]}`: break; }',
    'export default process.argv[1] && ' +
      'real(process.argv[1]) === real(fileURLToPath(import.meta.url));',
  ].join('\n');
  assert.deepEqual(violations([['scripts/keywords.mjs', source]], []), []);
});

test('rejects guards preceded by negated or unrelated keywords', () => {
  const source = [
    'function fail() { return !process.argv[1] && ' +
      'import.meta.url === pathToFileURL(process.argv[1]).href; }',
    'function fail() { return await process.argv[1] && ' +
      'import.meta.url === pathToFileURL(process.argv[1]).href; }',
  ].join('\n');
  assert.deepEqual(violations([['scripts/keywords-unguarded.mjs', source]], []), [
    'Unwaived path-to-file-url-argv scripts/keywords-unguarded.mjs:1',
    'Unwaived path-to-file-url-argv scripts/keywords-unguarded.mjs:2',
  ]);
});

test('requires a guard to short-circuit every flagged call', () => {
  const source = [
    'const entry = { invoked: process.argv[1] && resolve(process.argv[1]), ' +
      'url: pathToFileURL(process.argv[1]).href };',
    'if (process.argv[1] && ok || ' +
      'import.meta.url === pathToFileURL(process.argv[1]).href) main();',
    'if (process.argv[1] && check(), ' +
      'import.meta.url === pathToFileURL(process.argv[1]).href) main();',
    'if (typeof process.argv[1] === "number" && ' +
      'import.meta.url === pathToFileURL(process.argv[1]).href) main();',
    'if (!process.argv[1] && ' + 'import.meta.url === pathToFileURL(process.argv[1]).href) main();',
  ].join('\n');
  assert.deepEqual(violations([['scripts/unguarded.mjs', source]], []), [
    'Unwaived path-to-file-url-argv scripts/unguarded.mjs:1',
    'Unwaived path-to-file-url-argv scripts/unguarded.mjs:2',
    'Unwaived path-to-file-url-argv scripts/unguarded.mjs:3',
    'Unwaived path-to-file-url-argv scripts/unguarded.mjs:4',
    'Unwaived path-to-file-url-argv scripts/unguarded.mjs:5',
  ]);
});

test('ignores code-like text in strings, comments, regex literals and template text', () => {
  const source = [
    "console.error('Avoid import.meta.main');",
    'console.error("pathToFileURL(process.argv[1])");',
    "console.log('`file://${process.argv[1]}`');",
    'console.log(`Avoid import.meta.main and pathToFileURL(process.argv[1])`);',
    'const pattern = /import.meta.main/;',
    'const division = 4 / 2; // import.meta.main',
  ].join('\n');
  assert.deepEqual(violations([['scripts/strings.mjs', source]], []), []);
});

test('reports pattern matches inside template expressions', () => {
  const source = [
    'const href = `${pathToFileURL(process.argv[1]).href}`;',
    'const realPath = `${real(process.argv[1])}`;',
  ].join('\n');
  assert.deepEqual(violations([['scripts/template-code.mjs', source]], []), [
    'Unwaived path-to-file-url-argv scripts/template-code.mjs:1',
    'Unwaived realpath-argv scripts/template-code.mjs:2',
  ]);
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
