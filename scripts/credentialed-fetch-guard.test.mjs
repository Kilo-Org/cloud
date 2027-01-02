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

test('allows aliases that explicitly refuse redirects', () => {
  const source = [
    'const impl = fetch;',
    "impl(url, { headers: { Authorization: 'value' }, redirect: 'error' });",
    "new Request(url, { headers: { cookie: 'a=b' }, redirect: 'manual' });",
    "fetchWithTimeout(fetch, url, { headers: { token: value }, redirect: 'manual' });",
    "fetchWithTimeout(url, { credentials: 'include', redirect: 'error' });",
    'const endpoint = { fetch };',
    "endpoint.fetch(url, { headers: { 'x-api-key': key }, redirect: 'error' });",
  ].join('\n');
  assert.deepEqual(violations([['scripts/aliases-allowed.mjs', source]], []), []);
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

test('recognizes fetch aliases, member fetch, fetchWithTimeout, and Request', () => {
  const source = [
    'const impl = fetch;',
    'const endpoint = { fetch };',
    'function send(url, options, fetchImpl = fetch) {',
    "  fetchImpl(url, { headers: { Authorization: 'value' } });",
    "  endpoint.fetch(url, { headers: { cookie: 'a=b' } });",
    "  new Request(url, { headers: { 'x-api-key': key } });",
    "  fetchWithTimeout(url, { credentials: 'include' });",
    '  fetchWithTimeout(fetch, url, { headers: { secret: value } });',
    '  impl(url, { headers: { token: value } });',
    "  (fetchImpl ?? fetch)(url, { headers: { Authorization: 'value' } });",
    "  (endpoint.fetch)(url, { headers: { Authorization: 'value' }, redirect: 'manual' });",
    '}',
  ].join('\n');
  assert.deepEqual(
    violations([['scripts/aliases.mjs', source]], []),
    [4, 5, 6, 7, 8, 9, 10].map(line => `Unwaived ${RULE} scripts/aliases.mjs:${line}`)
  );
});

test('reports credentialed options passed through wrapper parameters', () => {
  const source = [
    'async function fetchJson(url, init) {',
    '  return fetch(url, init);',
    '}',
    'async function run(token) {',
    '  await fetchJson(url, { headers: { Authorization: `${token}` } });',
    '  await fetchJson(url, { method: "POST" });',
    '}',
    'async function uncredentialed(url, init) {',
    '  return fetch(url, init);',
    '}',
    'await uncredentialed(url, { method: "POST" });',
  ].join('\n');
  assert.deepEqual(violations([['scripts/wrapper.mjs', source]], []), [
    `Unwaived ${RULE} scripts/wrapper.mjs:2`,
  ]);
});

test('analyzes conditional options, header helpers, and unresolved credential identifiers', () => {
  const source = [
    'function authHeaders(value) { return { authorization: `${value}` }; }',
    'function buildHeaders() { return { Accept: "application/json" }; }',
    'fetch(url, cond ? { headers: { Authorization: token } } : {});',
    'fetch(url, { headers: authHeaders(token) });',
    'fetch(url, { headers: getAuthHeaders() });',
    'fetch(url, { headers: externalAuthHeaders });',
    'fetch(url, { headers: buildHeaders() });',
    "fetch(url, { headers: { authorization: token }, ...(cond ? { redirect: 'error' } : { redirect: 'manual' }) });",
  ].join('\n');
  assert.deepEqual(
    violations([['scripts/headers.mjs', source]], []),
    [3, 4, 5, 6].map(line => `Unwaived ${RULE} scripts/headers.mjs:${line}`)
  );
});

test('treats unresolved spreads and later redirect mutations as overriding refusal', () => {
  const source = [
    'const extra = buildOptions();',
    "fetch(url, { headers: { Authorization: 'value' }, redirect: 'error', ...extra });",
    "fetch(url, { headers: { Authorization: 'value' }, ...extra, redirect: 'manual' });",
    'const options = { headers: { Authorization: "value" }, redirect: "error" };',
    'options.redirect = "follow";',
    'fetch(url, options);',
    'const safe = { headers: { Authorization: "value" }, redirect: "manual" };',
    'safe.redirect = "error";',
    'fetch(url, safe);',
    'const prepared = {};',
    'prepared.headers = { authorization: "value" };',
    'fetch(url, prepared);',
  ].join('\n');
  assert.deepEqual(
    violations([['scripts/mutations.mjs', source]], []),
    [2, 6, 12].map(line => `Unwaived ${RULE} scripts/mutations.mjs:${line}`)
  );
});

test('does not treat conditional mutations or reassignments as redirect refusal', () => {
  const source = [
    'const opts = { headers: { Authorization: token } };',
    "if (cond) { opts.redirect = 'error'; }",
    'fetch(url, opts);',
    'let branch = { headers: { Authorization: token } };',
    "if (cond) { branch = { headers: { Authorization: token }, redirect: 'error' }; }",
    'fetch(url, branch);',
    'const safe = { headers: { Authorization: token }, redirect: "error" };',
    'if (cond) { safe.redirect = "follow"; }',
    'fetch(url, safe);',
    'const both = { headers: { Authorization: token }, redirect: "error" };',
    'if (cond) { both.redirect = "manual"; }',
    'fetch(url, both);',
  ].join('\n');
  assert.deepEqual(
    violations([['scripts/conditional.mjs', source]], []),
    [3, 6, 9].map(line => `Unwaived ${RULE} scripts/conditional.mjs:${line}`)
  );
});

test('does not resolve computed property keys from unresolved identifier names', () => {
  const source = [
    'const redirect = getKey();',
    "fetch(url, { headers: { Authorization: 'value' }, [redirect]: 'error' });",
    'const token = getKey();',
    "fetch(url, { headers: { [token]: 'value' } });",
  ].join('\n');
  assert.deepEqual(violations([['scripts/computed.mjs', source]], []), [
    `Unwaived ${RULE} scripts/computed.mjs:2`,
  ]);
});

test('preserves redirect refusal when credentials are added by a later mutation', () => {
  const source = [
    "const options = { redirect: 'error' };",
    "options.headers = { Authorization: 'value' };",
    'fetch(url, options);',
    "const weak = { redirect: 'error' };",
    "weak.credentials = 'include';",
    'fetch(url, weak);',
  ].join('\n');
  assert.deepEqual(violations([['scripts/mutated.mjs', source]], []), []);
});

test('combines parameter defaults with caller arguments', () => {
  const source = [
    'function sendOptions(url, options = {}) {',
    '  return fetch(url, options);',
    '}',
    'sendOptions(url, { headers: { Authorization: token } });',
    'function sendMode(url, mode = "error") {',
    '  fetch(url, { headers: { Authorization: token }, redirect: mode });',
    '}',
    'sendMode(url, "follow");',
    'function sendDestructured(url, { headers } = {}) {',
    '  fetch(url, { headers });',
    '}',
    'sendDestructured(url, { headers: { Authorization: token } });',
    'function safeMode(url, mode = "error") {',
    '  fetch(url, { headers: { Authorization: token }, redirect: mode });',
    '}',
    'safeMode(url, "error");',
    'safeMode(url);',
    'function sendDefaulted(url, { headers } = { headers: { Authorization: token } }) {',
    '  fetch(url, { headers });',
    '}',
    'sendDefaulted(url);',
    'const { headers: destructuredHeaders } = { headers: { Authorization: token } };',
    'fetch(url, { headers: destructuredHeaders });',
  ].join('\n');
  assert.deepEqual(
    violations([['scripts/defaults.mjs', source]], []),
    [2, 6, 10, 19, 23].map(line => `Unwaived ${RULE} scripts/defaults.mjs:${line}`)
  );
});

test('scopes nested-function mutations to calls and propagates parameter aliases', () => {
  const source = [
    'const uncalled = { headers: { Authorization: token } };',
    "function prep() { uncalled.redirect = 'manual'; }",
    'fetch(url, uncalled);',
    'const safe = { headers: { Authorization: token }, redirect: "error" };',
    'function forceFollow(o) { o.redirect = "follow"; }',
    'forceFollow(safe);',
    'fetch(url, safe);',
    'const untouched = { headers: { Authorization: token }, redirect: "error" };',
    'function maybeFollow(o) { o.redirect = "follow"; }',
    'fetch(url, untouched);',
    'const calledSafe = { headers: { Authorization: token } };',
    'function forceError(o) { o.redirect = "error"; }',
    'forceError(calledSafe);',
    'fetch(url, calledSafe);',
    'const calledLate = { headers: { Authorization: token } };',
    'function forceManual(o) { o.redirect = "manual"; }',
    'fetch(url, calledLate);',
    'forceManual(calledLate);',
  ].join('\n');
  assert.deepEqual(
    violations([['scripts/nested.mjs', source]], []),
    [3, 7, 17].map(line => `Unwaived ${RULE} scripts/nested.mjs:${line}`)
  );
});

test('treats unresolved computed properties as overriding earlier redirect refusal', () => {
  const source = [
    'const key = getKey();',
    "fetch(url, { headers: { Authorization: token }, redirect: 'manual', [key]: 'follow' });",
    "fetch(url, { headers: { Authorization: token }, [key]: 'follow', redirect: 'manual' });",
    "const opts = { headers: { Authorization: token }, redirect: 'error' };",
    "opts[key] = 'follow';",
    'fetch(url, opts);',
  ].join('\n');
  assert.deepEqual(
    violations([['scripts/computed-override.mjs', source]], []),
    [2, 6].map(line => `Unwaived ${RULE} scripts/computed-override.mjs:${line}`)
  );
});

test('does not treat compound redirect assignments as establishing refusal', () => {
  const source = [
    "const opts = { headers: { Authorization: token }, redirect: 'follow' };",
    "opts.redirect ||= 'manual';",
    'fetch(url, opts);',
    "let later = { headers: { Authorization: token }, redirect: 'follow' };",
    'later ||= { headers: { Authorization: token }, redirect: "manual" };',
    'fetch(url, later);',
    "const fixed = { headers: { Authorization: token }, redirect: 'follow' };",
    'fixed.redirect = "manual";',
    'fetch(url, fixed);',
  ].join('\n');
  assert.deepEqual(
    violations([['scripts/compound.mjs', source]], []),
    [3, 6].map(line => `Unwaived ${RULE} scripts/compound.mjs:${line}`)
  );
});

test('detects credential headers added through member assignments', () => {
  const source = [
    'const headers = {};',
    'headers.Authorization = token;',
    'fetch(url, { headers });',
    'const safe = {};',
    "safe.Accept = 'application/json';",
    'fetch(url, { headers: safe });',
  ].join('\n');
  assert.deepEqual(violations([['scripts/header-mutation.mjs', source]], []), [
    `Unwaived ${RULE} scripts/header-mutation.mjs:3`,
  ]);
});

test('detects credential headers through member expressions and tuple arrays', () => {
  const source = [
    'const gh = { headers: { authorization: token } };',
    'fetch(url, { headers: gh.headers });',
    "fetch(url, { headers: [['Authorization', token]] });",
    "fetch(url, { headers: [['Accept', 'application/json']] });",
  ].join('\n');
  assert.deepEqual(
    violations([['scripts/header-shapes.mjs', source]], []),
    [2, 3].map(line => `Unwaived ${RULE} scripts/header-shapes.mjs:${line}`)
  );
});

test('treats spread options arguments as unknown credentialed options', () => {
  const source = [
    'const rest = [{ headers: { Authorization: token } }];',
    'fetch(url, ...rest);',
    "const safeRest = [{ headers: { Authorization: token }, redirect: 'error' }];",
    'fetch(url, ...safeRest);',
  ].join('\n');
  assert.deepEqual(
    violations([['scripts/spread-options.mjs', source]], []),
    [2, 4].map(line => `Unwaived ${RULE} scripts/spread-options.mjs:${line}`)
  );
});

test('detects conditional and reassigned credential modes', () => {
  const source = [
    'const conditionalCredentials = choose ? "include" : "omit";',
    'fetch(url, { credentials: conditionalCredentials });',
    'let assignedCredentials = "omit";',
    'if (flag) assignedCredentials = "include";',
    'fetch(url, { credentials: assignedCredentials });',
    'fetch(url, { credentials: choose ? "omit" : "omit" });',
    'let safeCredentials = "omit";',
    'if (flag) safeCredentials = "omit";',
    'fetch(url, { credentials: safeCredentials });',
  ].join('\n');
  assert.deepEqual(
    violations([['scripts/credential-modes.mjs', source]], []),
    [2, 5].map(line => `Unwaived ${RULE} scripts/credential-modes.mjs:${line}`)
  );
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
