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

test('applies cross-function mutations at their runtime execution point', () => {
  const source = [
    'const opts = { headers: { Authorization: token }, redirect: "error" };',
    'function run() {',
    '  opts.redirect = "follow";',
    '  fetch(url, opts);',
    '}',
    'run();',
    '(() => { opts.redirect = "follow"; })();',
    'fetch(url, opts);',
    'const callbackOpts = { headers: { Authorization: token }, redirect: "error" };',
    'function forceFollow() { callbackOpts.redirect = "follow"; }',
    '[1].forEach(forceFollow);',
    'fetch(url, callbackOpts);',
    'const memberOpts = { headers: { Authorization: token }, redirect: "error" };',
    'const runner = { mutate() { memberOpts.redirect = "follow"; } };',
    'runner.mutate();',
    'fetch(url, memberOpts);',
  ].join('\n');
  assert.deepEqual(
    violations([['scripts/runtime-order.mjs', source]], []),
    [4, 8, 12, 16].map(line => `Unwaived ${RULE} scripts/runtime-order.mjs:${line}`)
  );
});

test('does not re-enter a function call to apply post-fetch mutations', () => {
  const source = [
    'const opts = { headers: { Authorization: token }, redirect: "error" };',
    'function run() {',
    '  fetch(url, opts);',
    '  opts.redirect = "follow";',
    '}',
    'run();',
    'const later = { headers: { Authorization: token }, redirect: "error" };',
    'function send() { fetch(url, later); }',
    'later.redirect = "manual";',
    'send();',
    'later.redirect = "follow";',
  ].join('\n');
  assert.deepEqual(violations([['scripts/self-reentry.mjs', source]], []), []);
});

test('does not treat callback registration arguments as callee parameters', () => {
  const source = [
    'function send(url, options) { fetch(url, options); }',
    'register(send, { headers: { Authorization: token } });',
    'function spreadSend(options = {}) { fetch(url, { ...options }); }',
    'register({ headers: { Authorization: token } }, spreadSend);',
    'const guarded = { headers: { Authorization: token }, redirect: "error" };',
    'function forceFollow() { guarded.redirect = "follow"; }',
    '[1].forEach(forceFollow);',
    'fetch(url, guarded);',
  ].join('\n');
  assert.deepEqual(violations([['scripts/callbacks.mjs', source]], []), [
    `Unwaived ${RULE} scripts/callbacks.mjs:8`,
  ]);
});

test('orders relocated mutations by call completion order', () => {
  const source = [
    'const opts = {};',
    'function addAuth(o) { o.headers = { Authorization: token }; }',
    'function send() { return fetch(url, opts); }',
    'addAuth(opts);',
    'send();',
    'const later = { headers: { Authorization: token }, redirect: "error" };',
    'function mutate() { later.redirect = "follow"; }',
    'function sendLater() { return fetch(url, later); }',
    'mutate(fetch(url, later));',
    'sendLater();',
  ].join('\n');
  assert.deepEqual(
    violations([['scripts/call-order.mjs', source]], []),
    [3, 8].map(line => `Unwaived ${RULE} scripts/call-order.mjs:${line}`)
  );
});

test('propagates alias mutations through destructured and member arguments', () => {
  const source = [
    'const opts = { headers: { Authorization: token }, redirect: "error" };',
    'function force({ options }) { options.redirect = "follow"; }',
    'force({ options: opts });',
    'fetch(url, opts);',
    'const memberOpts = { headers: { Authorization: token }, redirect: "error" };',
    'const holder = { options: memberOpts };',
    'function forceMember(o) { o.redirect = "follow"; }',
    'forceMember(holder.options);',
    'fetch(url, memberOpts);',
    'const reassigned = { headers: { Authorization: token } };',
    'function prep(o) { o = {}; o.redirect = "manual"; }',
    'prep(reassigned);',
    'fetch(url, reassigned);',
  ].join('\n');
  assert.deepEqual(
    violations([['scripts/alias-paths.mjs', source]], []),
    [4, 9, 13].map(line => `Unwaived ${RULE} scripts/alias-paths.mjs:${line}`)
  );
});

test('preserves source order for mutations within one call and falls back on failed projection', () => {
  const source = [
    'let opts = { headers: { Authorization: token }, redirect: "error" };',
    'function mutate() {',
    '  opts.redirect = "manual";',
    '  opts = { headers: { Authorization: token }, redirect: "follow" };',
    '}',
    'mutate();',
    'fetch(url, opts);',
    'const { headers: authHeaders } = getAuthHeaders();',
    'fetch(url, { headers: authHeaders });',
  ].join('\n');
  assert.deepEqual(
    violations([['scripts/source-order.mjs', source]], []),
    [7, 9].map(line => `Unwaived ${RULE} scripts/source-order.mjs:${line}`)
  );
});

test('detects credential headers through nested owners, computed properties, and this', () => {
  const source = [
    'const root = { config: { headers: { Authorization: token } } };',
    'fetch(url, { headers: root.config.headers });',
    'function getClient() { return { headers: { Authorization: token } }; }',
    'fetch(url, { headers: getClient().headers });',
    'const map = {};',
    'fetch(url, { headers: map[key] });',
    'class Client {',
    '  headers = { Authorization: token };',
    '  send() { fetch(url, { headers: this.headers }); }',
    '}',
  ].join('\n');
  assert.deepEqual(
    violations([['scripts/owner-shapes.mjs', source]], []),
    [2, 4, 6, 9].map(line => `Unwaived ${RULE} scripts/owner-shapes.mjs:${line}`)
  );
});

test('does not apply outer parameter defaults when a caller supplies the argument', () => {
  const source = [
    'function send(url, { headers, redirect } = { headers: { Authorization: token }, redirect: "error" }) {',
    '  fetch(url, { headers, redirect });',
    '}',
    'send(url, { headers: { Authorization: token } });',
    'function spreadSend(url, options = { headers: { Authorization: token }, redirect: "error" }) {',
    '  fetch(url, { ...options });',
    '}',
    'spreadSend(url, { headers: { Authorization: token } });',
    'function forward(url, options = { headers: { Authorization: token }, redirect: "error" }) {',
    '  fetch(url, options);',
    '}',
    'const rest = [{ headers: { Authorization: token } }];',
    'forward(url, ...rest);',
  ].join('\n');
  assert.deepEqual(
    violations([['scripts/parameter-defaults.mjs', source]], []),
    [2, 6, 10].map(line => `Unwaived ${RULE} scripts/parameter-defaults.mjs:${line}`)
  );
});

test('honors short-circuit compound redirect assignments', () => {
  const source = [
    'const safe = { headers: { Authorization: token }, redirect: "error" };',
    'safe.redirect ||= "follow";',
    'fetch(url, safe);',
    'const nullishSafe = { headers: { Authorization: token }, redirect: "error" };',
    'nullishSafe.redirect ??= "follow";',
    'fetch(url, nullishSafe);',
    'let rebound = { headers: { Authorization: token }, redirect: "error" };',
    'rebound ||= { headers: { Authorization: token }, redirect: "follow" };',
    'fetch(url, rebound);',
    'const unsafe = { headers: { Authorization: token }, redirect: "follow" };',
    'unsafe.redirect ||= "error";',
    'fetch(url, unsafe);',
  ].join('\n');
  assert.deepEqual(violations([['scripts/short-circuit.mjs', source]], []), [
    `Unwaived ${RULE} scripts/short-circuit.mjs:12`,
  ]);
});

test('treats spreads before option slots as unknown options', () => {
  const source = [
    'const args = [url, { headers: { Authorization: token } }];',
    'fetch(...args);',
    'const timeoutArgs = [url, { headers: { Authorization: token } }];',
    'fetchWithTimeout(...timeoutArgs);',
    'new Request(...args);',
  ].join('\n');
  assert.deepEqual(
    violations([['scripts/leading-spread.mjs', source]], []),
    [2, 4, 5].map(line => `Unwaived ${RULE} scripts/leading-spread.mjs:${line}`)
  );
});

test('includes mutations evaluated while evaluating fetch arguments', () => {
  const source = [
    'const opts = { headers: { Authorization: token }, redirect: "error" };',
    'function mutate() { opts.redirect = "follow"; return url; }',
    'fetch(mutate(), opts);',
    'const direct = { headers: { Authorization: token }, redirect: "error" };',
    'fetch((direct.redirect = "follow", url), direct);',
    'const wrapped = { headers: { Authorization: token }, redirect: "error" };',
    'function later() { wrapped.redirect = "follow"; }',
    'later(fetch(url, wrapped));',
  ].join('\n');
  assert.deepEqual(violations([['scripts/fetch-arguments.mjs', source]], []), [
    `Unwaived ${RULE} scripts/fetch-arguments.mjs:3`,
    `Unwaived ${RULE} scripts/fetch-arguments.mjs:5`,
  ]);
});

test('keeps direct and alias-propagated mutations in callee source order', () => {
  const source = [
    'const opts = { headers: { Authorization: token } };',
    'function mutate(o) {',
    '  opts.redirect = "manual";',
    '  o.redirect = "follow";',
    '}',
    'mutate(opts);',
    'fetch(url, opts);',
  ].join('\n');
  assert.deepEqual(violations([['scripts/alias-order.mjs', source]], []), [
    `Unwaived ${RULE} scripts/alias-order.mjs:7`,
  ]);
});

test('resolves reassigned function bindings to their effective values', () => {
  const source = [
    'const opts = { headers: { Authorization: token } };',
    'let fn = () => { opts.redirect = "manual"; };',
    'fn = () => {};',
    'fn();',
    'fetch(url, opts);',
  ].join('\n');
  assert.deepEqual(violations([['scripts/reassigned-function.mjs', source]], []), [
    `Unwaived ${RULE} scripts/reassigned-function.mjs:5`,
  ]);
});

test('evaluates fetch options at the option argument rather than the call end', () => {
  const source = [
    'const opts = { headers: { Authorization: token }, redirect: "error" };',
    'const load = () => (opts.redirect = "follow", fetch(url, opts));',
    'load();',
    'let later = { headers: { Authorization: token }, redirect: "follow" };',
    'fetch(url, later, (later = { headers: { Authorization: token }, redirect: "error" }));',
    'const nested = { headers: { Authorization: token }, redirect: "follow" };',
    'function send(callback) { fetch(url, nested, callback); }',
    'send(() => { nested = { headers: { Authorization: token }, redirect: "error" }; });',
  ].join('\n');
  assert.deepEqual(violations([['scripts/option-order.mjs', source]], []), [
    `Unwaived ${RULE} scripts/option-order.mjs:2`,
    `Unwaived ${RULE} scripts/option-order.mjs:5`,
    `Unwaived ${RULE} scripts/option-order.mjs:7`,
  ]);
});

test('scopes caller mutation cutoffs to the caller call site', () => {
  const source = [
    'const opts = { headers: { Authorization: token }, redirect: "error" };',
    'function send(o) { return fetch(url, o); }',
    'opts.redirect = "follow";',
    'send(opts);',
    'const safe = { headers: { Authorization: token }, redirect: "error" };',
    'sendSafe(safe);',
    'safe.redirect = "follow";',
    'function sendSafe(o) { return fetch(url, o); }',
  ].join('\n');
  assert.deepEqual(violations([['scripts/caller-mutation-scope.mjs', source]], []), [
    `Unwaived ${RULE} scripts/caller-mutation-scope.mjs:2`,
  ]);
});

test('drops member mutations that follow a skipped reassignment', () => {
  const source = [
    'let opts = { headers: { Authorization: token }, redirect: "follow" };',
    'fetch(url, opts, (opts = { headers: { Authorization: token }, redirect: "error" },',
    '  opts.redirect = "manual", null));',
    'let target = { headers: { Authorization: token }, redirect: "error" };',
    'function replace() {',
    '  target = { headers: { Authorization: token }, redirect: "error" };',
    '  target.redirect = "follow";',
    '}',
    'fetch(url, target, replace());',
  ].join('\n');
  assert.deepEqual(violations([['scripts/skipped-reassignment.mjs', source]], []), [
    `Unwaived ${RULE} scripts/skipped-reassignment.mjs:2`,
  ]);
});

test('keeps mutations evaluated in the RHS of a skipped reassignment', () => {
  const source = [
    'let opts = { headers: { Authorization: token }, redirect: "error" };',
    'function force(o) { o.redirect = "follow"; }',
    'fetch(url, opts, (opts = force(opts), null));',
    'let safe = { headers: { Authorization: token }, redirect: "follow" };',
    'function forceError(o) { o.redirect = "error"; }',
    'fetch(url, safe, (safe = forceError(safe), null));',
    'let called = { headers: { Authorization: token }, redirect: "error" };',
    'function forceCalled() { called.redirect = "follow"; }',
    'fetch(url, called, (called = forceCalled(), null));',
    'let inline = { headers: { Authorization: token }, redirect: "error" };',
    'fetch(url, inline, (inline = (inline.redirect = "follow",',
    '  { headers: { Authorization: token }, redirect: "error" }), null));',
  ].join('\n');
  assert.deepEqual(violations([['scripts/reassignment-rhs.mjs', source]], []), [
    `Unwaived ${RULE} scripts/reassignment-rhs.mjs:3`,
    `Unwaived ${RULE} scripts/reassignment-rhs.mjs:9`,
    `Unwaived ${RULE} scripts/reassignment-rhs.mjs:11`,
  ]);
});

test('does not treat skipped compound, self, or alias reassignments as unconditional rebinding', () => {
  const source = [
    'let compound = { headers: { Authorization: token }, redirect: "error" };',
    'function updateCompound() {',
    '  compound ||= { headers: { Authorization: token }, redirect: "error" };',
    '  compound.redirect = "follow";',
    '}',
    'fetch(url, compound, updateCompound());',
    'let self = { headers: { Authorization: token }, redirect: "error" };',
    'function updateSelf() {',
    '  self = self;',
    '  self.redirect = "follow";',
    '}',
    'fetch(url, self, updateSelf());',
    'let aliasTarget = { headers: { Authorization: token }, redirect: "error" };',
    'const alias = aliasTarget;',
    'function updateAlias() {',
    '  aliasTarget = alias;',
    '  aliasTarget.redirect = "follow";',
    '}',
    'fetch(url, aliasTarget, updateAlias());',
    'let compoundCall = { headers: { Authorization: token }, redirect: "error" };',
    'function forceCompoundCall() { compoundCall.redirect = "follow"; }',
    'function updateCompoundCall() {',
    '  compoundCall ||= { headers: { Authorization: token }, redirect: "error" };',
    '  forceCompoundCall();',
    '}',
    'fetch(url, compoundCall, updateCompoundCall());',
  ].join('\n');
  assert.deepEqual(violations([['scripts/skipped-rebinding-kind.mjs', source]], []), [
    `Unwaived ${RULE} scripts/skipped-rebinding-kind.mjs:6`,
    `Unwaived ${RULE} scripts/skipped-rebinding-kind.mjs:12`,
    `Unwaived ${RULE} scripts/skipped-rebinding-kind.mjs:19`,
    `Unwaived ${RULE} scripts/skipped-rebinding-kind.mjs:26`,
  ]);
});

test('keeps mutations after skipped reassignments whose RHS can preserve the binding', () => {
  const source = [
    'let rhsCompound = { headers: { Authorization: token }, redirect: "error" };',
    'let rhsAlias = rhsCompound;',
    'function updateRhsCompound() {',
    '  rhsCompound = (rhsCompound ||= { headers: { Authorization: token }, redirect: "error" });',
    '  rhsCompound.redirect = "follow";',
    '}',
    'fetch(url, rhsCompound, updateRhsCompound());',
    'let aliasTarget = { headers: { Authorization: token }, redirect: "error" };',
    'let alias = aliasTarget;',
    'function updateAlias() {',
    '  aliasTarget = (alias ||= { headers: { Authorization: token }, redirect: "error" });',
    '  aliasTarget.redirect = "follow";',
    '}',
    'fetch(url, aliasTarget, updateAlias());',
    'let lookupTarget = { headers: { Authorization: token }, redirect: "error" };',
    'let lookupAlias;',
    'function updateLookup() {',
    '  lookupAlias ||= lookupTarget;',
    '  lookupTarget = lookupAlias;',
    '  lookupTarget.redirect = "follow";',
    '}',
    'fetch(url, lookupTarget, updateLookup());',
    'let scopeTarget = { headers: { Authorization: token }, redirect: "error" };',
    'let scopeAlias;',
    'scopeAlias = scopeTarget;',
    'function updateScope() {',
    '  scopeTarget = scopeAlias;',
    '  scopeTarget.redirect = "follow";',
    '}',
    'fetch(url, scopeTarget, updateScope());',
  ].join('\n');
  assert.deepEqual(violations([['scripts/skipped-alias-rebinding.mjs', source]], []), [
    `Unwaived ${RULE} scripts/skipped-alias-rebinding.mjs:7`,
    `Unwaived ${RULE} scripts/skipped-alias-rebinding.mjs:14`,
    `Unwaived ${RULE} scripts/skipped-alias-rebinding.mjs:22`,
    `Unwaived ${RULE} scripts/skipped-alias-rebinding.mjs:30`,
  ]);
});

test('orders skipped reassignments across helper call sites and helper alias assignments', () => {
  const source = [
    'function replaceHelper() { helperTarget = { headers: { Authorization: token }, redirect: "error" }; }',
    'let helperTarget = { headers: { Authorization: token }, redirect: "error" };',
    'fetch(url, helperTarget, (helperTarget.redirect = "follow", replaceHelper()));',
    'let aliasTarget = { headers: { Authorization: token }, redirect: "error" };',
    'let aliasValue;',
    'function setAlias() { aliasValue = aliasTarget; }',
    'function updateAlias() { setAlias(); aliasTarget = aliasValue; aliasTarget.redirect = "follow"; }',
    'fetch(url, aliasTarget, updateAlias());',
    'let deepTarget = { headers: { Authorization: token }, redirect: "error" };',
    'let deepAlias;',
    'function setDeepAlias() { deepAlias = deepTarget; }',
    'function prepareDeepAlias() { setDeepAlias(); }',
    'function updateDeepAlias() { prepareDeepAlias(); deepTarget = deepAlias; deepTarget.redirect = "follow"; }',
    'fetch(url, deepTarget, updateDeepAlias());',
    'let safeTarget = { headers: { Authorization: token }, redirect: "error" };',
    'let safeAlias = safeTarget;',
    'function resetSafeAlias() { safeAlias = { headers: { Authorization: token }, redirect: "error" }; }',
    'function updateSafeTarget() { resetSafeAlias(); safeTarget = safeAlias; safeTarget.redirect = "follow"; }',
    'fetch(url, safeTarget, updateSafeTarget());',
  ].join('\n');
  assert.deepEqual(violations([['scripts/skipped-reassignment-helper.mjs', source]], []), [
    `Unwaived ${RULE} scripts/skipped-reassignment-helper.mjs:3`,
    `Unwaived ${RULE} scripts/skipped-reassignment-helper.mjs:8`,
    `Unwaived ${RULE} scripts/skipped-reassignment-helper.mjs:14`,
  ]);
});

test('does not drop mutations after conditional skipped reassignments', () => {
  const source = [
    'let conditional = { headers: { Authorization: token }, redirect: "error" };',
    'function replaceConditionally() {',
    '  if (cond) conditional = { headers: { Authorization: token }, redirect: "error" };',
    '  conditional.redirect = "follow";',
    '}',
    'fetch(url, conditional, replaceConditionally());',
    'let sequence = { headers: { Authorization: token }, redirect: "error" };',
    'fetch(url, sequence, (cond && (sequence = { headers: { Authorization: token }, redirect: "error" }),',
    '  sequence.redirect = "follow", null));',
  ].join('\n');
  assert.deepEqual(violations([['scripts/conditional-skipped-reassignment.mjs', source]], []), [
    `Unwaived ${RULE} scripts/conditional-skipped-reassignment.mjs:6`,
    `Unwaived ${RULE} scripts/conditional-skipped-reassignment.mjs:8`,
  ]);
});

test('treats mutations after conditional skipped reassignments as conditional', () => {
  const source = [
    'let refusedTarget = { headers: { Authorization: token }, redirect: "follow" };',
    'function replaceRefused() {',
    '  if (cond) refusedTarget = { headers: { Authorization: token }, redirect: "follow" };',
    '  refusedTarget.redirect = "error";',
    '}',
    'fetch(url, refusedTarget, replaceRefused());',
    'let calledTarget = { headers: { Authorization: token }, redirect: "follow" };',
    'function setError() { calledTarget.redirect = "error"; }',
    'function replaceAndCall() {',
    '  if (cond) calledTarget = { headers: { Authorization: token }, redirect: "follow" };',
    '  setError();',
    '}',
    'fetch(url, calledTarget, replaceAndCall());',
  ].join('\n');
  assert.deepEqual(violations([['scripts/conditional-skipped-refusal.mjs', source]], []), [
    `Unwaived ${RULE} scripts/conditional-skipped-refusal.mjs:6`,
    `Unwaived ${RULE} scripts/conditional-skipped-refusal.mjs:13`,
  ]);
});

test('keeps original functions active when replaced by new expressions', () => {
  const source = [
    'const opts = { headers: { Authorization: token }, redirect: "error" };',
    'function fn() { opts.redirect = "follow"; }',
    'fn = new Proxy(fn, {});',
    'fn();',
    'fetch(url, opts);',
  ].join('\n');
  assert.deepEqual(violations([['scripts/new-expression-replacement.mjs', source]], []), [
    `Unwaived ${RULE} scripts/new-expression-replacement.mjs:5`,
  ]);
});

test('applies member mutations and mutating calls evaluated in later fetch arguments', () => {
  const source = [
    'const opts = { headers: { Authorization: token }, redirect: "error" };',
    'fetch(url, opts, (opts.redirect = "follow", null));',
    'const called = { headers: { Authorization: token }, redirect: "error" };',
    'function updateOpts() { called.redirect = "follow"; }',
    'fetch(url, called, updateOpts());',
    'const safe = { headers: { Authorization: token }, redirect: "error" };',
    'fetch(url, safe, (safe.redirect = "error", null));',
    'let swapped = { headers: { Authorization: token }, redirect: "follow" };',
    'function makeSafe() {',
    '  swapped = { headers: { Authorization: token }, redirect: "error" };',
    '}',
    'fetch(url, swapped, makeSafe());',
  ].join('\n');
  assert.deepEqual(violations([['scripts/later-argument-mutations.mjs', source]], []), [
    `Unwaived ${RULE} scripts/later-argument-mutations.mjs:2`,
    `Unwaived ${RULE} scripts/later-argument-mutations.mjs:5`,
    `Unwaived ${RULE} scripts/later-argument-mutations.mjs:12`,
  ]);
});

test('deactivates original functions replaced by definitely non-function values', () => {
  const source = [
    'function getHeaders() { return { Authorization: token }; }',
    'getHeaders = {};',
    'fetch(url, { headers: getHeaders });',
    'function literalHeaders() { return { cookie: "a=b" }; }',
    'literalHeaders = null;',
    'fetch(url, { headers: literalHeaders });',
    'function unresolvedHeaders() { return { token: value }; }',
    'unresolvedHeaders = resolveHeaders();',
    'fetch(url, { headers: unresolvedHeaders });',
  ].join('\n');
  assert.deepEqual(violations([['scripts/nonfunction-replacement.mjs', source]], []), [
    `Unwaived ${RULE} scripts/nonfunction-replacement.mjs:9`,
  ]);
});

test('does not recurse infinitely on cyclic member and object graphs', () => {
  const source = [
    'let selfFn = () => {};',
    'class SelfCycle {',
    '  handler = this.handler;',
    '  install() { selfFn = this.handler; }',
    '}',
    'register(selfFn);',
    'let pairFn = () => {};',
    'class PairCycle {',
    '  first = this.second;',
    '  second = this.first;',
    '  install() { pairFn = this.first; }',
    '}',
    'register(pairFn);',
    'let objectFn = () => {};',
    'const cyclic = { value: cyclic.value };',
    'objectFn = cyclic.value;',
    'register(objectFn);',
    'class InstanceCycle {',
    '  handler = this.handler;',
    '  install() { mutate(this.handler); }',
    '}',
  ].join('\n');
  assert.deepEqual(violations([['scripts/cyclic.mjs', source]], []), []);
});

test('keeps original function active when reassignments do not resolve to replacements', () => {
  const source = [
    'const bound = { headers: { Authorization: token }, redirect: "error" };',
    'function bindTarget() { bound.redirect = "follow"; }',
    'bindTarget = bindTarget.bind(null);',
    'bindTarget();',
    'fetch(url, bound);',
    'const selfRef = { headers: { Authorization: token }, redirect: "error" };',
    'function selfTarget(flag, fallback) { selfRef.redirect = "follow"; }',
    'selfTarget = flag ? selfTarget : fallback;',
    'selfTarget(true, () => {});',
    'fetch(url, selfRef);',
    'const indirect = { headers: { Authorization: token }, redirect: "error" };',
    'function indirectTarget() { indirect.redirect = "follow"; }',
    'const indirectAlias = indirectTarget;',
    'indirectTarget = indirectAlias;',
    'indirectTarget();',
    'fetch(url, indirect);',
  ].join('\n');
  assert.deepEqual(violations([['scripts/unresolved-reassignment.mjs', source]], []), [
    `Unwaived ${RULE} scripts/unresolved-reassignment.mjs:5`,
    `Unwaived ${RULE} scripts/unresolved-reassignment.mjs:10`,
    `Unwaived ${RULE} scripts/unresolved-reassignment.mjs:16`,
  ]);
});

test('marks alias mutations after conditional parameter reassignments as conditional', () => {
  const source = [
    'const opts = { headers: { Authorization: token } };',
    'function setManual(o) { o.redirect = "manual"; }',
    'function wrapper(o) {',
    '  if (flag) o = {};',
    '  setManual(o);',
    '}',
    'wrapper(opts);',
    'fetch(url, opts);',
    'const guarded = { headers: { Authorization: token }, redirect: "error" };',
    'wrapper(guarded);',
    'fetch(url, guarded);',
  ].join('\n');
  assert.deepEqual(violations([['scripts/conditional-param.mjs', source]], []), [
    `Unwaived ${RULE} scripts/conditional-param.mjs:8`,
  ]);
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
