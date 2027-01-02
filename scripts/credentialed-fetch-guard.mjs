import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSync } from 'oxc-parser';
import { isMainModule } from './validate.mjs';

const DEFAULT_ROOT = fileURLToPath(new URL('../', import.meta.url));
const SKIPPED_DIRECTORIES = new Set(['__fixtures__', '__tests__', 'fixtures', 'node_modules']);
const CODE_EXTENSIONS = ['.mjs', '.js', '.ts', '.tsx'];
const RULE = 'credentialed-fetch-redirect';
const WRAPPERS = new Set([
  'ParenthesizedExpression',
  'ChainExpression',
  'TSAsExpression',
  'TSSatisfiesExpression',
  'TSTypeAssertion',
  'TSNonNullExpression',
  'TSInstantiationExpression',
]);
const FUNCTION_TYPES = new Set([
  'FunctionDeclaration',
  'FunctionExpression',
  'ArrowFunctionExpression',
]);
const CREDENTIAL_HEADER_PATTERN = /authorization|cookie|apikey|token|secret/;

// One entry per legacy occurrence, identified by path and line. Delete the
// matching entry in the same PR as the remediation.
export const baseline = [
  `${RULE} scripts/ci/inherit-secret-bindings.mjs:133`,
  `${RULE} scripts/ci/preserve-kiloclaw-image.mjs:80`,
  `${RULE} scripts/ci/publish-pnpm-seed.mjs:704`,
  `${RULE} scripts/ci/publish-pnpm-seed.mjs:712`,
  `${RULE} scripts/ci/publish-pnpm-seed.mjs:726`,
  `${RULE} scripts/ci/publish-pnpm-seed.mjs:737`,
  `${RULE} scripts/deploy-bundle.mjs:958`,
  `${RULE} scripts/test-rollout-bucket.mjs:60`,
  `${RULE} scripts/vercel-firewall-rules.mjs:277`,
  `${RULE} scripts/vercel-live-commit.mjs:384`,
];

function unwrap(node) {
  let current = node;
  while (current && WRAPPERS.has(current.type)) {
    current = current.expression;
  }
  return current;
}

function staticPropertyName(property) {
  if (property.type !== 'Property' || !property.key) return null;
  const key = unwrap(property.key);
  if (key.type === 'Identifier' && !property.computed) return key.name;
  if (key.type === 'Literal' && (typeof key.value === 'string' || typeof key.value === 'number')) {
    return String(key.value);
  }
  return null;
}

function literalString(node) {
  const value = unwrap(node);
  if (!value) return null;
  if (value.type === 'Literal' && typeof value.value === 'string') return value.value;
  if (value.type === 'TemplateLiteral' && value.expressions.length === 0) {
    return value.quasis[0]?.value?.cooked ?? value.quasis[0]?.value?.raw ?? null;
  }
  return null;
}

function isCredentialHeaderName(name) {
  const normalized = name.toLowerCase().replace(/[\s_-]+/g, '');
  return CREDENTIAL_HEADER_PATTERN.test(normalized);
}

function resolveValue(node, scopes, seen = new Set()) {
  let value = unwrap(node);
  if (value?.type !== 'Identifier') return value;
  for (let index = scopes.length - 1; index >= 0; index--) {
    const scope = scopes[index];
    if (!scope.has(value.name)) continue;
    const init = scope.get(value.name);
    if (!init || seen.has(init)) return null;
    seen.add(init);
    return resolveValue(init, scopes, seen);
  }
  return null;
}

function stringValue(node, scopes) {
  return literalString(resolveValue(node, scopes));
}

function isHeadersConstructor(callee) {
  const value = unwrap(callee);
  if (value?.type === 'Identifier') return value.name === 'Headers';
  if (value?.type !== 'MemberExpression') return false;
  const propertyName = value.computed
    ? literalString(value.property)
    : value.property?.type === 'Identifier'
      ? value.property.name
      : null;
  const object = unwrap(value.object);
  return (
    propertyName === 'Headers' && object?.type === 'Identifier' && object.name === 'globalThis'
  );
}

function containsCredentialHeaders(node, scopes, seen = new Set()) {
  const value = resolveValue(node, scopes);
  if (!value || typeof value !== 'object') return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (value.type === 'ObjectExpression') {
    for (const property of value.properties) {
      if (property.type === 'SpreadElement') {
        if (containsCredentialHeaders(property.argument, scopes, seen)) return true;
        continue;
      }
      if (property.type !== 'Property') continue;
      const name = staticPropertyName(property);
      if (name !== null && isCredentialHeaderName(name)) return true;
    }
    return false;
  }
  if (
    (value.type === 'NewExpression' || value.type === 'CallExpression') &&
    isHeadersConstructor(value.callee)
  ) {
    const argument = value.arguments[0];
    if (!argument || argument.type === 'SpreadElement') return false;
    const resolvedArgument = resolveValue(argument, scopes);
    if (!resolvedArgument) return false;
    if (resolvedArgument.type === 'ArrayExpression') {
      for (const entry of resolvedArgument.elements) {
        if (!entry || entry.type === 'SpreadElement') continue;
        const resolvedEntry = resolveValue(entry, scopes);
        if (resolvedEntry?.type !== 'ArrayExpression') continue;
        const keyNode = resolvedEntry.elements[0];
        if (!keyNode || keyNode.type === 'SpreadElement') continue;
        const key = stringValue(keyNode, scopes);
        if (key !== null && isCredentialHeaderName(key)) return true;
      }
      return false;
    }
    return containsCredentialHeaders(resolvedArgument, scopes, seen);
  }
  return false;
}

function optionsAreCredentialed(node, scopes, seen = new Set()) {
  const value = resolveValue(node, scopes);
  if (!value || value.type !== 'ObjectExpression' || seen.has(value)) return false;
  seen.add(value);
  for (const property of value.properties) {
    if (property.type === 'SpreadElement') {
      if (optionsAreCredentialed(property.argument, scopes, seen)) return true;
      continue;
    }
    if (property.type !== 'Property') continue;
    const name = staticPropertyName(property);
    if (name === 'headers' && containsCredentialHeaders(property.value, scopes)) return true;
    if (name === 'credentials') {
      const credentials = stringValue(property.value, scopes);
      if (credentials === 'include' || credentials === 'same-origin') return true;
    }
  }
  return false;
}

function redirectValue(node, scopes, seen = new Set()) {
  const value = resolveValue(node, scopes);
  if (!value || value.type !== 'ObjectExpression' || seen.has(value)) return null;
  seen.add(value);
  let redirect = null;
  for (const property of value.properties) {
    if (property.type === 'SpreadElement') {
      const spreadRedirect = redirectValue(property.argument, scopes, new Set(seen));
      if (spreadRedirect !== null) redirect = spreadRedirect;
      continue;
    }
    if (property.type !== 'Property' || staticPropertyName(property) !== 'redirect') continue;
    const literal = stringValue(property.value, scopes);
    redirect = literal === null ? 'dynamic' : literal;
  }
  return redirect;
}

function refusesRedirects(node, scopes) {
  const redirect = redirectValue(node, scopes);
  return redirect === 'manual' || redirect === 'error';
}

function isFetchCallee(callee) {
  const value = unwrap(callee);
  if (value?.type === 'Identifier') return value.name === 'fetch';
  if (value?.type !== 'MemberExpression') return false;
  const propertyName = value.computed
    ? literalString(value.property)
    : value.property?.type === 'Identifier'
      ? value.property.name
      : null;
  const object = unwrap(value.object);
  return propertyName === 'fetch' && object?.type === 'Identifier' && object.name === 'globalThis';
}

function forEachChild(node, visit) {
  for (const key of Object.keys(node)) {
    if (key === 'type' || key === 'start' || key === 'end') continue;
    const child = node[key];
    if (Array.isArray(child)) {
      for (const item of child) {
        if (item !== null && typeof item === 'object') visit(item);
      }
    } else if (child !== null && typeof child === 'object') {
      visit(child);
    }
  }
}

function walk(node, scopes, onFetchCall) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const child of node) walk(child, scopes, onFetchCall);
    return;
  }
  if (node.type === 'Program' || FUNCTION_TYPES.has(node.type) || node.type === 'BlockStatement') {
    scopes.push(new Map());
    forEachChild(node, child => walk(child, scopes, onFetchCall));
    scopes.pop();
    return;
  }
  if (node.type === 'VariableDeclaration') {
    for (const declarator of node.declarations) {
      if (declarator.init) walk(declarator.init, scopes, onFetchCall);
      if (declarator.id?.type === 'Identifier') {
        scopes[scopes.length - 1].set(declarator.id.name, declarator.init ?? null);
      }
    }
    return;
  }
  if (node.type === 'CallExpression' && isFetchCallee(node.callee)) {
    onFetchCall(node, scopes);
  }
  forEachChild(node, child => walk(child, scopes, onFetchCall));
}

export function violations(files, waivers = baseline) {
  const remaining = [...waivers];
  const errors = [];
  for (const [path, source] of files) {
    const { program, errors: parseErrors } = parseSync(path, source);
    if (parseErrors.length > 0) {
      for (const error of parseErrors) {
        const start = error.labels?.[0]?.start ?? 0;
        const line = source.slice(0, start).split('\n').length;
        errors.push(`Unable to parse ${path}:${line}: ${error.message}`);
      }
      continue;
    }
    const calls = [];
    walk(program, [], (call, scopes) => {
      if (call.arguments.length < 2) return;
      const options = call.arguments[1];
      if (options.type === 'SpreadElement') return;
      if (!optionsAreCredentialed(options, scopes)) return;
      if (refusesRedirects(options, scopes)) return;
      calls.push(call);
    });
    calls.sort((left, right) => left.start - right.start);
    for (const call of calls) {
      const line = source.slice(0, call.start).split('\n').length;
      const key = `${RULE} ${path}:${line}`;
      const waiverIndex = remaining.indexOf(key);
      if (waiverIndex === -1) {
        errors.push(`Unwaived ${key}`);
      } else {
        remaining.splice(waiverIndex, 1);
      }
    }
  }
  return errors.concat(remaining.map(entry => `Remove stale waiver: ${entry}`));
}

function listScriptFiles(directory) {
  const entries = readdirSync(directory, { withFileTypes: true }).sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0
  );
  const files = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRECTORIES.has(entry.name)) files.push(...listScriptFiles(path));
      continue;
    }
    if (!CODE_EXTENSIONS.some(extension => entry.name.endsWith(extension))) continue;
    if (/\.(?:test|spec)[.-]/.test(entry.name)) continue;
    files.push(path);
  }
  return files;
}

export function* trackedSources(root = DEFAULT_ROOT) {
  for (const file of listScriptFiles(join(root, 'scripts'))) {
    yield [relative(root, file).replaceAll('\\', '/'), readFileSync(file, 'utf8')];
  }
}

export function run(files = trackedSources()) {
  const errors = violations(files);
  for (const error of errors) console.error(error);
  return errors.length === 0 ? 0 : 1;
}

if (isMainModule(import.meta.url, process.argv[1])) {
  process.exitCode = run();
}
