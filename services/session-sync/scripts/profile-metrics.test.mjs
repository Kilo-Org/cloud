import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createVariants, rewriteImports } from './profile-metrics.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const source = readFileSync(`${root}/src/metrics.ts`, 'utf8');

test('importing the script has no filesystem side effects', () => {
  assert.equal(existsSync(`${root}/test/metrics-profile`), false);
});

test('rewrites every relative import to resolve from the generated directory', () => {
  const rewritten = rewriteImports(
    "import type { Env } from './env';\nimport { x } from './nested/module';\nimport './side-effect';\nconst dynamic = import('./dynamic');"
  );
  assert.match(rewritten, /from '\.\.\/\.\.\/src\/env'/);
  assert.match(rewritten, /from '\.\.\/\.\.\/src\/nested\/module'/);
  assert.match(rewritten, /import '\.\.\/\.\.\/src\/side-effect'/);
  assert.match(rewritten, /import\('\.\.\/\.\.\/src\/dynamic'\)/);
  assert.doesNotMatch(rewritten, /(from\s+|import\s+|import\(\s*)['"]\.\//);

  for (const text of Object.values(createVariants(source)))
    assert.doesNotMatch(text, /(from\s+|import\s+|import\(\s*)['"]\.\//);
  for (const specifier of ['./env', './overload', './protocol'])
    assert.match(
      createVariants(source).on,
      new RegExp(`from '\\.\\./\\.\\./src/${specifier.slice(2)}'`)
    );
});

test('generates every variant with only the intended branch disabled', () => {
  const variants = createVariants(source);
  assert.equal(variants.on, source.replace(/from '\.\//g, "from '../../src/"));
  assert.doesNotMatch(variants.off, /if \(!env\.SESSION_SYNC_METRICS\)/);
  assert.match(variants.off, /if \(true\)/);
  assert.doesNotMatch(
    variants.noRequestCounting,
    /request\.body\s*&&\s*requestBytes === undefined/
  );
  assert.doesNotMatch(
    variants.noResponseWrapping,
    /if \(request\.method === 'HEAD' \|\| !original\.body \|\| declaredResponseBytes !== undefined\)/
  );
  assert.match(variants.noResponseWrapping, /if \(true\)/);
  assert.doesNotMatch(variants.noErrorClone, /response\.status >= 400 &&/);
  assert.match(variants.noErrorClone, /false &&/);
  assert.doesNotMatch(variants.noWriteDataPoint, /env\.SESSION_SYNC_METRICS\?\.writeDataPoint\(\{/);
  assert.match(variants.noWriteDataPoint, /void \(\{/);
});

test('fails fast when a variant anchor is missing', () => {
  assert.throws(
    () => createVariants(source.replace('if (!env.SESSION_SYNC_METRICS)', 'if (false)')),
    /variant off anchor did not match/
  );
  assert.throws(
    () =>
      createVariants(
        source.replace(
          "if (request.method === 'HEAD' || !original.body || declaredResponseBytes !== undefined)",
          'if (!response.body || declaredResponseBytes !== undefined)'
        )
      ),
    /variant noResponseWrapping anchor did not match/
  );
});
