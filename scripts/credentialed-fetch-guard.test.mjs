import assert from 'node:assert/strict';
import test from 'node:test';
import { trackedSources, violations } from './credentialed-fetch-guard.mjs';

const RULE = 'credentialed-fetch-redirect';

test('reports credentialed fetch calls without explicit redirect refusal', () => {
  const source = [
    "const auth = { Authorization: 'Bearer token' };",
    "const headers = { ...auth, 'Content-Type': 'application/json' };",
    "const named = { authorization: 'Bearer token' };",
    'fetch(url, { headers: named });',
    'globalThis.fetch(url, { headers });',
    "fetch(url, { credentials: 'include' });",
    "globalThis.fetch(url, { credentials: 'same-origin' });",
    "fetch(url, { headers: { cookie: 'session=1' }, redirect: 'follow' });",
    "fetch(url, { headers: { 'x-internal-api-key': secret } });",
    'fetch(url, { headers: new Headers({ token: value }) });',
  ].join('\n');
  assert.deepEqual(
    violations([['scripts/fixture.mjs', source]], []),
    [4, 5, 6, 7, 8, 9, 10].map(line => `Unwaived ${RULE} scripts/fixture.mjs:${line}`)
  );
});

test('allows uncredentialed calls and calls with explicit redirect refusal', () => {
  const source = [
    'fetch(url);',
    "fetch(url, { headers: { Accept: 'application/json' } });",
    "globalThis.fetch(url, { headers: { Accept: 'text/plain' } });",
    "fetch(url, { method: 'POST', body });",
    "fetch(url, { headers: { Authorization: 'Bearer token' }, redirect: 'error' });",
    "fetch(url, { headers: { Authorization: 'Bearer token' }, redirect: 'manual' });",
    "globalThis.fetch(url, { headers: { cookie: 'a=b' }, redirect: 'manual' });",
    "fetch(url, { credentials: 'include', redirect: 'error' });",
    "const options = { headers: { secret: 'value' }, redirect: 'error' };",
    'fetch(url, options);',
    'const spread = { redirect: "manual" };',
    "fetch(url, { headers: { 'x-api-key': key }, ...spread });",
    "// fetch(url, { headers: { Authorization: 'Bearer token' } });",
    'const text = "fetch(url, { headers: { cookie: \'a=b\' } })";',
    '/* fetch(url, { credentials: "include" }) */',
    "const pattern = 'fetch(url, { headers: { token: value } })';",
  ].join('\n');
  assert.deepEqual(violations([['scripts/allowed.mjs', source]], []), []);
});

test('a waiver covers one occurrence and stale waivers are reported', () => {
  const duplicate = [
    "fetch(url, { headers: { Authorization: 'Bearer token' } });",
    "fetch(url, { headers: { Authorization: 'Bearer token' } });",
  ].join('\n');
  assert.deepEqual(
    violations([['scripts/waived.mjs', duplicate]], [`${RULE} scripts/waived.mjs:1`]),
    [`Unwaived ${RULE} scripts/waived.mjs:2`]
  );
  assert.deepEqual(
    violations([['scripts/waived.mjs', duplicate]], [`${RULE} scripts/waived.mjs:2`]),
    [`Unwaived ${RULE} scripts/waived.mjs:1`]
  );
  assert.deepEqual(
    violations(
      [['scripts/new.mjs', "fetch(url, { credentials: 'include' });\n"]],
      [`${RULE} scripts/old.mjs:7`]
    ),
    [`Unwaived ${RULE} scripts/new.mjs:1`, `Remove stale waiver: ${RULE} scripts/old.mjs:7`]
  );
});

test('tracked non-test scripts have a clean baseline and detect deploy-bundle.mjs:958', () => {
  const files = [...trackedSources()];
  assert.ok(
    files.some(([path]) => path === 'scripts/deploy-bundle.mjs'),
    'trackedSources must include scripts/deploy-bundle.mjs'
  );
  const unwaived = violations(files, []);
  assert.ok(
    unwaived.includes(`Unwaived ${RULE} scripts/deploy-bundle.mjs:958`),
    'scripts/deploy-bundle.mjs:958 must be reported without a waiver'
  );
  assert.deepEqual(
    violations(files),
    [],
    'the baseline must waive every current occurrence without stale entries'
  );
});
