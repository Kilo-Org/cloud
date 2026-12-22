import { describe, expect, test } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  Argument,
  BindingPattern,
  BindingRestElement,
  Directive,
  Expression,
  ObjectExpression,
  Program,
  Statement,
} from 'oxc-parser';
import {
  CUSTOM_ROUTER_DECIDE_PATH,
  CUSTOM_ROUTER_EVAL_CASE_PATH,
  CUSTOM_ROUTER_EVAL_PLAN_PATH,
  CUSTOM_ROUTER_EVAL_RESULT_PATH,
} from '@kilocode/auto-routing-contracts';
import { isGuardedMcpTarget } from '@kilocode/uts-contracts';
import { isDenylistedPath } from '@/lib/trpc/mcp-catalog-policy';
import {
  AUTO_EXCLUDED_WEB_API_PREFIXES,
  INTERNAL_ONLY_WORKERS,
  WEB_API_TRPC_PARITY,
  WORKER_API_TRPC_PARITY,
} from '@/lib/trpc/trpc-parity-manifest';
import { rootRouter } from './root-router';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const WEB_API_ROOT = path.join(REPO_ROOT, 'apps/web/src/app/api');
const SERVICES_ROOT = path.join(REPO_ROOT, 'services');
const ROUTE_FILE_PATTERN = /^route\.(?:[jt]sx?|mdx?)$/;

/** Prebuilt external worker packages whose runtime bundle lives outside `services/<name>/src/`. */
const PREBUILT_EXTERNAL_WORKERS: Readonly<Record<string, true>> = {
  pages: true,
  'pages-output': true,
};

const AUTO_ROUTING_CONSTANTS: Readonly<Record<string, string>> = {
  CUSTOM_ROUTER_DECIDE_PATH,
  CUSTOM_ROUTER_EVAL_CASE_PATH,
  CUSTOM_ROUTER_EVAL_PLAN_PATH,
  CUSTOM_ROUTER_EVAL_RESULT_PATH,
};

/**
 * Frozen grandfathered backlog of pending routes and worker API groups.
 * Entries may be removed as tRPC parity lands, but adding a brand-new `pending`
 * route or worker group fails CI — new endpoints must ship with tRPC (`covered`)
 * or an explicit `excluded` reason.
 */
const GRANDFATHERED_PENDING_WEB_API_ROUTES: Readonly<Record<string, true>> = {
  '/api/defaults': true,
  '/api/marketplace/agents': true,
  '/api/marketplace/mcps': true,
  '/api/marketplace/modes': true,
  '/api/marketplace/plugins': true,
  '/api/marketplace/skills': true,
  '/api/models/stats': true,
  '/api/models/stats/[slug]': true,
  '/api/organizations': true,
  '/api/organizations/[id]/browser-policy': true,
  '/api/organizations/[id]/defaults': true,
  '/api/organizations/[id]/guardrails': true,
  '/api/organizations/[id]/policy/permission': true,
  '/api/profile': true,
  '/api/profile/redeem-promocode': true,
  '/api/profile/usage': true,
  '/api/user': true,
  '/api/users/notifications': true,
};

const GRANDFATHERED_PENDING_WORKER_GROUPS: Readonly<Record<string, true>> = {
  'auto-routing/cli-eval': true,
  'cloud-agent-next/hosted-workspaces': true,
  'kilo-chat/conversations-and-messages': true,
  'notifications/badges': true,
  'session-sync/sessions': true,
};

function stripRouteGroups(segments: readonly string[]): string[] {
  return segments.filter(segment => !(segment.startsWith('(') && segment.endsWith(')')));
}

function walkRouteFiles(root: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !ROUTE_FILE_PATTERN.test(entry.name)) continue;
    const fullPath = path.join(entry.parentPath, entry.name);
    const relativePosix = path.relative(root, fullPath).split(path.sep).join('/');
    const dirSegments = stripRouteGroups(relativePosix.split('/').slice(0, -1));
    const normalizedPrefix = dirSegments.length === 0 ? '' : `${dirSegments.join('/')}/`;
    if (AUTO_EXCLUDED_WEB_API_PREFIXES.some(prefix => normalizedPrefix.startsWith(prefix))) {
      continue;
    }
    results.push(dirSegments.length === 0 ? '/api' : `/api/${dirSegments.join('/')}`);
  }
  return results.sort();
}

function discoverRouteBearingWorkers(servicesRoot: string): string[] {
  const workers: string[] = [];
  for (const entry of fs.readdirSync(servicesRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const wranglerPath = path.join(servicesRoot, entry.name, 'wrangler.jsonc');
    if (!fs.existsSync(wranglerPath)) continue;
    const source = fs.readFileSync(wranglerPath, 'utf8');
    if (/"routes"\s*:\s*\[/.test(source)) {
      workers.push(entry.name);
    }
  }
  return workers.sort();
}

function readProcedureType(entry: unknown): string {
  if ((typeof entry !== 'object' && typeof entry !== 'function') || entry === null) {
    return '';
  }
  if (!('_def' in entry)) {
    return '';
  }
  const { _def } = entry;
  if (typeof _def !== 'object' || _def === null || !('type' in _def)) {
    return '';
  }
  return typeof _def.type === 'string' ? _def.type : '';
}

function liveRootRouterProcedureTypes(): Map<string, string> {
  const def: unknown = rootRouter._def;
  if (typeof def !== 'object' || def === null || !('procedures' in def)) {
    throw new Error('rootRouter exposed no procedures record');
  }
  const { procedures } = def;
  if (typeof procedures !== 'object' || procedures === null) {
    throw new Error('rootRouter exposed invalid procedures record');
  }
  const result = new Map<string, string>();
  for (const [procPath, procEntry] of Object.entries(procedures)) {
    result.set(procPath, readProcedureType(procEntry));
  }
  return result;
}

/** Strip block and line comments while keeping string literals intact. */
function stripJsComments(source: string): string {
  return source.replace(
    /'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
    match => (match.startsWith('/*') || match.startsWith('//') ? '' : match)
  );
}

function resolveLocalModule(fromFile: string, specifier: string): string | undefined {
  if (!specifier.startsWith('.')) return undefined;
  const cleaned = specifier.replace(/\.(?:js|mjs|ts|tsx)$/, '');
  const base = path.resolve(path.dirname(fromFile), cleaned);
  for (const candidate of [`${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

type RouterBinding = {
  readonly filePath: string;
  readonly exportedName: string;
};

type HelperCallSite = {
  readonly helperName: string;
  readonly routerArgs: ReadonlyMap<number, string>;
};

type FileRouteInfo = {
  /** Exported symbol aliases (e.g. `export const internal = createInternalRoutes()` -> `routes`). */
  readonly aliases: ReadonlyMap<string, string>;
  /** Direct HTTP registrations grouped by receiver identifier (or `*` for raw fetch handlers). */
  readonly byReceiver: Map<string, Set<string>>;
  /** Routes registered inside `helper(router: Hono)` keyed by helperName -> paramIndex -> routes. */
  readonly helperParamRoutes: ReadonlyMap<string, ReadonlyMap<number, ReadonlySet<string>>>;
  /** Call sites passing a concrete Hono router to a helper function. */
  readonly helperCalls: readonly HelperCallSite[];
  /** `.route(prefix, childSymbol)` mounts grouped by parent receiver identifier. */
  readonly mounts: readonly {
    readonly parentReceiver: string;
    readonly prefix: string;
    readonly childSymbol: string;
  }[];
};

function addReceiverRoute(
  byReceiver: Map<string, Set<string>>,
  receiver: string,
  route: string
): void {
  let set = byReceiver.get(receiver);
  if (!set) {
    set = new Set<string>();
    byReceiver.set(receiver, set);
  }
  set.add(route);
}

/**
 * Return the local router identifier returned at top level of `function <factoryName>(...) { ... }`
 * (depth 1 inside the function body), skipping parameter lists, generic return types (such as
 * `Hono<{ Bindings: Env }>`), string literals, and `return` statements inside nested closures.
 */
function findFactoryReturnedIdent(code: string, factoryName: string): string | undefined {
  const header = new RegExp(`function\\s+${factoryName}\\b\\s*(?:<[^>]*>\\s*)?\\(`).exec(code);
  if (!header || header.index === undefined) return undefined;
  const openParen = header.index + header[0].length - 1;
  let i = skipBalancedParens(code, openParen);
  // Skip return type annotation (including generic braces like `Hono<{ Bindings: Env }>`) until body `{`.
  let angleDepth = 0;
  while (i < code.length) {
    const ch = code[i];
    if (ch === '<') {
      angleDepth++;
    } else if (ch === '>' && angleDepth > 0) {
      angleDepth--;
    } else if (ch === '{' && angleDepth === 0) {
      i++;
      break;
    }
    i++;
  }
  let depth = 1;
  let quote: string | undefined;
  while (i < code.length && depth > 0) {
    const ch = code[i];
    if (quote) {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === quote) quote = undefined;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      i++;
      continue;
    }
    if (ch === '{') {
      depth++;
      i++;
      continue;
    }
    if (ch === '}') {
      depth--;
      i++;
      continue;
    }
    if (depth === 1 && code.startsWith('return', i)) {
      const prev = i > 0 ? code[i - 1] : ' ';
      if (!/[A-Za-z0-9_$]/.test(prev ?? '')) {
        const retMatch = /^return\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*;/.exec(code.slice(i));
        if (
          retMatch?.[1] &&
          retMatch[1] !== 'true' &&
          retMatch[1] !== 'false' &&
          retMatch[1] !== 'null'
        ) {
          return retMatch[1];
        }
      }
    }
    i++;
  }
  return undefined;
}

/** Skip balanced `(...)` starting at `openParenIndex`, returning index just past matching `)`. */
function skipBalancedParens(code: string, openParenIndex: number): number {
  let depth = 0;
  let i = openParenIndex;
  let quote: string | undefined;
  while (i < code.length) {
    const ch = code[i];
    if (quote) {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === quote) quote = undefined;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
    } else if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      depth--;
      if (depth === 0) return i + 1;
    }
    i++;
  }
  return i;
}

type ObjectLiteralConstants = {
  readonly strings: Map<string, string>;
  readonly stringArrays: Map<string, readonly string[]>;
};

const HTTP_METHODS: Readonly<Record<string, true>> = {
  GET: true,
  POST: true,
  PUT: true,
  PATCH: true,
  DELETE: true,
  HEAD: true,
  OPTIONS: true,
  ALL: true,
};

const HONO_DIRECT_METHODS: Readonly<Record<string, true>> = {
  get: true,
  post: true,
  put: true,
  patch: true,
  delete: true,
  all: true,
};

const OXC_BATCH_PARSE_SCRIPT = `
import fs from 'node:fs';
import { parseSync } from 'oxc-parser';
const OMIT = new Set([
  'start',
  'end',
  'raw',
  'decorators',
  'typeParameters',
  'typeArguments',
  'returnType',
  'definite',
  'optional',
  'exportKind',
  'importKind',
  'attributes',
  'directive',
]);
const entries = JSON.parse(fs.readFileSync(0, 'utf8'));
const out = {};
for (const { filePath, source } of entries) {
  out[filePath] = parseSync(filePath, source).program;
}
process.stdout.write(
  JSON.stringify(out, (k, v) => {
    if (k === 'typeAnnotation') {
      const ref = v?.typeAnnotation;
      const tn = ref?.type === 'TSTypeReference' ? ref.typeName : null;
      return tn?.type === 'Identifier' && tn.name === 'Hono' ? 'Hono' : undefined;
    }
    if (OMIT.has(k)) return undefined;
    return typeof v === 'bigint' ? null : v;
  })
);
`;

/**
 * Parse a batch of TypeScript/JavaScript sources with `oxc-parser` in one Node ESM subprocess
 * (mirroring `privileged-inventory.test.ts` because `oxc-parser` is ESM-only under Jest CJS).
 */
function parseSourcesWithOxc(
  entries: readonly { filePath: string; source: string }[]
): Map<string, Program> {
  if (entries.length === 0) return new Map();
  const stdout = execFileSync(
    process.execPath,
    ['--input-type=module', '-e', OXC_BATCH_PARSE_SCRIPT],
    {
      cwd: REPO_ROOT,
      input: JSON.stringify(entries),
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
    }
  );
  const parsed = JSON.parse(stdout) as Record<string, Program>;
  return new Map(Object.entries(parsed));
}

function unwrapExpression(expr: Expression): Expression {
  let current = expr;
  while (
    current.type === 'ParenthesizedExpression' ||
    current.type === 'TSAsExpression' ||
    current.type === 'TSSatisfiesExpression' ||
    current.type === 'TSNonNullExpression'
  ) {
    current = current.expression;
  }
  return current;
}

function readStaticStringNode(node: Expression): string | null {
  const unwrapped = unwrapExpression(node);
  if (unwrapped.type === 'Literal' && typeof unwrapped.value === 'string') {
    return unwrapped.value;
  }
  if (
    unwrapped.type === 'TemplateLiteral' &&
    unwrapped.expressions.length === 0 &&
    unwrapped.quasis.length === 1
  ) {
    return unwrapped.quasis[0]?.value.cooked ?? null;
  }
  return null;
}

function readDottedAccessPath(node: Expression): { root: string; path: string } | null {
  const unwrapped = unwrapExpression(node);
  const parts: string[] = [];
  let current: Expression = unwrapped;
  while (
    current.type === 'MemberExpression' &&
    !current.computed &&
    current.property.type === 'Identifier'
  ) {
    parts.push(current.property.name);
    current = unwrapExpression(current.object);
  }
  if (current.type !== 'Identifier' || parts.length === 0) return null;
  parts.push(current.name);
  parts.reverse();
  return { root: current.name, path: parts.join('.') };
}

function collectBindingIdents(
  pattern: BindingPattern | BindingRestElement | null | undefined,
  out: Set<string>
): void {
  if (!pattern) return;
  if (pattern.type === 'Identifier') {
    out.add(pattern.name);
  } else if (pattern.type === 'ObjectPattern') {
    for (const prop of pattern.properties) {
      if (prop.type === 'RestElement') collectBindingIdents(prop.argument, out);
      else collectBindingIdents(prop.value, out);
    }
  } else if (pattern.type === 'ArrayPattern') {
    for (const el of pattern.elements) {
      if (el) collectBindingIdents(el, out);
    }
  } else if (pattern.type === 'AssignmentPattern') {
    collectBindingIdents(pattern.left, out);
  } else if (pattern.type === 'RestElement') {
    collectBindingIdents(pattern.argument, out);
  }
}

function collectBlockDeclaredIdents(
  statements: readonly (Statement | Directive)[],
  out: Set<string>
): void {
  for (const stmt of statements) {
    if (stmt.type === 'VariableDeclaration') {
      for (const decl of stmt.declarations) collectBindingIdents(decl.id, out);
    } else if (stmt.type === 'FunctionDeclaration' && stmt.id) {
      out.add(stmt.id.name);
    } else if (stmt.type === 'ClassDeclaration' && stmt.id) {
      out.add(stmt.id.name);
    }
  }
}

function clearPrefixedKeys(target: ObjectLiteralConstants, prefix: string): void {
  const dotted = prefix ? `${prefix}.` : '';
  for (const key of [...target.strings.keys()]) {
    if (prefix === '' || key === prefix || key.startsWith(dotted)) {
      target.strings.delete(key);
    }
  }
  for (const key of [...target.stringArrays.keys()]) {
    if (prefix === '' || key === prefix || key.startsWith(dotted)) {
      target.stringArrays.delete(key);
    }
  }
}

function extractObjectLiteralAst(
  obj: ObjectExpression,
  prefix: string,
  target: ObjectLiteralConstants
): void {
  for (const prop of obj.properties) {
    if (prop.type === 'SpreadElement') {
      // A spread can override any property written before it in this object literal.
      clearPrefixedKeys(target, prefix);
      continue;
    }
    if (prop.type !== 'Property' || prop.computed || prop.method) continue;
    const propName =
      prop.key.type === 'Identifier'
        ? prop.key.name
        : prop.key.type === 'Literal' && typeof prop.key.value === 'string'
          ? prop.key.value
          : null;
    if (!propName) continue;
    const fullKey = prefix ? `${prefix}.${propName}` : propName;
    clearPrefixedKeys(target, fullKey);

    const init = unwrapExpression(prop.value);
    const strVal = readStaticStringNode(init);
    if (strVal !== null) {
      target.strings.set(fullKey, strVal);
      continue;
    }
    if (init.type === 'ObjectExpression') {
      extractObjectLiteralAst(init, fullKey, target);
      continue;
    }
    if (init.type === 'ArrayExpression' && init.elements.length > 0) {
      const items: string[] = [];
      let allStatic = true;
      for (const el of init.elements) {
        if (!el || el.type === 'SpreadElement') {
          allStatic = false;
          break;
        }
        const text = readStaticStringNode(el);
        if (text === null) {
          allStatic = false;
          break;
        }
        items.push(text);
      }
      if (allStatic) {
        target.stringArrays.set(fullKey, items);
      }
    }
  }
}

function extractFileObjectConstants(program: Program): Map<string, ObjectLiteralConstants> {
  const objects = new Map<string, ObjectLiteralConstants>();
  // Collect only module-top-level `const` object literals so nested function locals never shadow imports.
  for (const stmt of program.body) {
    const varDecl =
      stmt.type === 'VariableDeclaration'
        ? stmt
        : stmt.type === 'ExportNamedDeclaration' && stmt.declaration?.type === 'VariableDeclaration'
          ? stmt.declaration
          : null;
    if (!varDecl || varDecl.kind !== 'const') continue;
    for (const decl of varDecl.declarations) {
      if (decl.id.type !== 'Identifier' || !decl.init) continue;
      const init = unwrapExpression(decl.init);
      if (init.type !== 'ObjectExpression') continue;
      const entry: ObjectLiteralConstants = {
        strings: new Map<string, string>(),
        stringArrays: new Map<string, readonly string[]>(),
      };
      extractObjectLiteralAst(init, '', entry);
      if (entry.strings.size > 0 || entry.stringArrays.size > 0) {
        objects.set(decl.id.name, entry);
      }
    }
  }
  return objects;
}

function buildScopedObjectConstants(
  filePath: string,
  fileCodeMap: ReadonlyMap<string, string>,
  fileImportsMap: ReadonlyMap<string, Map<string, RouterBinding>>,
  fileObjectsMap: ReadonlyMap<string, Map<string, ObjectLiteralConstants>>
): ObjectLiteralConstants {
  const scoped: ObjectLiteralConstants = {
    strings: new Map<string, string>(),
    stringArrays: new Map<string, readonly string[]>(),
  };
  const copyEntries = (prefix: string, entry: ObjectLiteralConstants) => {
    for (const [propPath, value] of entry.strings.entries()) {
      scoped.strings.set(`${prefix}.${propPath}`, value);
    }
    for (const [propPath, value] of entry.stringArrays.entries()) {
      scoped.stringArrays.set(`${prefix}.${propPath}`, value);
    }
  };
  const imports = fileImportsMap.get(filePath);
  if (imports) {
    for (const [localName, binding] of imports.entries()) {
      const resolved = followBarrelReexport(binding.filePath, binding.exportedName, fileCodeMap);
      const entry = fileObjectsMap.get(resolved.filePath)?.get(resolved.exportedName);
      if (entry) copyEntries(localName, entry);
    }
  }
  const localObjects = fileObjectsMap.get(filePath);
  if (localObjects) {
    for (const [objName, entry] of localObjects.entries()) {
      copyEntries(objName, entry);
    }
  }
  return scoped;
}

function resolveAstPathExpression(
  node: Expression,
  constants: ReadonlyMap<string, string>,
  shadowed: ReadonlySet<string>
): string | null {
  const unwrapped = unwrapExpression(node);
  const staticStr = readStaticStringNode(unwrapped);
  if (staticStr !== null) return staticStr;
  if (unwrapped.type === 'TemplateLiteral') {
    const first = unwrapped.quasis[0]?.value.cooked;
    if (first === null || first === undefined) return null;
    let out = first;
    for (let i = 0; i < unwrapped.expressions.length; i++) {
      const expr = unwrapped.expressions[i];
      const nextQuasi = unwrapped.quasis[i + 1]?.value.cooked;
      if (!expr || nextQuasi === null || nextQuasi === undefined) return null;
      const spanVal = resolveAstPathExpression(expr, constants, shadowed);
      if (spanVal === null) return null;
      out += spanVal + nextQuasi;
    }
    return out;
  }
  if (unwrapped.type === 'Identifier') {
    if (shadowed.has(unwrapped.name)) return null;
    return Object.hasOwn(AUTO_ROUTING_CONSTANTS, unwrapped.name)
      ? (AUTO_ROUTING_CONSTANTS[unwrapped.name] ?? null)
      : null;
  }
  const dotted = readDottedAccessPath(unwrapped);
  if (dotted && !shadowed.has(dotted.root)) {
    return constants.get(dotted.path) ?? null;
  }
  return null;
}

function resolveAstMethodsExpression(
  node: Expression,
  scoped: ObjectLiteralConstants,
  shadowed: ReadonlySet<string>
): string[] {
  const normalizeMethod = (value: string): string | null => {
    const upper = value.toUpperCase();
    return Object.hasOwn(HTTP_METHODS, upper) ? upper : null;
  };
  const unwrapped = unwrapExpression(node);
  const singleLit = readStaticStringNode(unwrapped);
  if (singleLit !== null) {
    const method = normalizeMethod(singleLit);
    return method ? [method] : [];
  }
  const dotted = readDottedAccessPath(unwrapped);
  if (dotted) {
    if (shadowed.has(dotted.root)) return [];
    const arr = scoped.stringArrays.get(dotted.path);
    if (arr) {
      const normalized = arr.map(normalizeMethod);
      return normalized.every((m): m is string => m !== null) ? normalized : [];
    }
    const single = scoped.strings.get(dotted.path);
    if (single !== undefined) {
      const method = normalizeMethod(single);
      return method ? [method] : [];
    }
    return [];
  }
  if (unwrapped.type === 'ArrayExpression' && unwrapped.elements.length > 0) {
    const methods: string[] = [];
    for (const el of unwrapped.elements) {
      if (!el) return [];
      if (el.type === 'SpreadElement') {
        const spreadDotted = readDottedAccessPath(el.argument);
        if (!spreadDotted || shadowed.has(spreadDotted.root)) return [];
        const arr = scoped.stringArrays.get(spreadDotted.path);
        if (!arr || arr.length === 0) return [];
        for (const item of arr) {
          const method = normalizeMethod(item);
          if (!method) return [];
          methods.push(method);
        }
        continue;
      }
      const lit = readStaticStringNode(el);
      if (lit !== null) {
        const method = normalizeMethod(lit);
        if (!method) return [];
        methods.push(method);
        continue;
      }
      const itemDotted = readDottedAccessPath(el);
      if (itemDotted && !shadowed.has(itemDotted.root)) {
        const single = scoped.strings.get(itemDotted.path);
        const method = single !== undefined ? normalizeMethod(single) : null;
        if (!method) return [];
        methods.push(method);
        continue;
      }
      return [];
    }
    return methods;
  }
  return [];
}

function isNewHonoExpression(node: Expression): boolean {
  let current = unwrapExpression(node);
  while (
    current.type === 'CallExpression' &&
    current.callee.type === 'MemberExpression' &&
    !current.callee.computed
  ) {
    current = unwrapExpression(current.callee.object);
  }
  return (
    current.type === 'NewExpression' &&
    current.callee.type === 'Identifier' &&
    current.callee.name === 'Hono'
  );
}

const MIDDLEWARE_IDENT_RE = /(?:Middleware|Guard|Gate|Limiter|Auth)$/i;

function isAstObject(value: unknown): value is Record<string, unknown> & { type: string } {
  return (
    typeof value === 'object' && value !== null && 'type' in value && typeof value.type === 'string'
  );
}

function isNextCallExpression(node: unknown, nextParamName: string): boolean {
  if (!isAstObject(node)) return false;
  if (node.type === 'AwaitExpression') return isNextCallExpression(node.argument, nextParamName);
  if (node.type === 'ParenthesizedExpression') {
    return isNextCallExpression(node.expression, nextParamName);
  }
  return (
    node.type === 'CallExpression' &&
    isAstObject(node.callee) &&
    node.callee.type === 'Identifier' &&
    node.callee.name === nextParamName
  );
}

function containsCallToIdent(node: unknown, ident: string): boolean {
  if (!isAstObject(node)) return false;
  if (
    node.type === 'CallExpression' &&
    isAstObject(node.callee) &&
    node.callee.type === 'Identifier' &&
    node.callee.name === ident
  ) {
    return true;
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === 'type' || key === 'loc') continue;
    if (Array.isArray(value)) {
      if (value.some(item => containsCallToIdent(item, ident))) return true;
    } else if (isAstObject(value) && containsCallToIdent(value, ident)) {
      return true;
    }
  }
  return false;
}

function containsReturnWithNonNextValue(node: unknown, nextParamName: string): boolean {
  if (!isAstObject(node)) return false;
  // Do not inspect nested function returns.
  if (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
  ) {
    return false;
  }
  if (node.type === 'ReturnStatement') {
    return node.argument != null && !isNextCallExpression(node.argument, nextParamName);
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === 'type' || key === 'loc') continue;
    if (Array.isArray(value)) {
      if (value.some(item => containsReturnWithNonNextValue(item, nextParamName))) return true;
    } else if (isAstObject(value) && containsReturnWithNonNextValue(value, nextParamName)) {
      return true;
    }
  }
  return false;
}

/**
 * Return true when an inline function `(c, next) => ...` only delegates to `next()` and never
 * returns a response value of its own (e.g. `async (c, next) => next()` or `{ await next(); }`).
 */
function isPureMiddlewareFunction(fn: Expression): boolean {
  if (fn.type !== 'ArrowFunctionExpression' && fn.type !== 'FunctionExpression') return false;
  if (fn.params.length < 2) return false;
  const secondParam = fn.params[1];
  const nextName = secondParam?.type === 'Identifier' ? secondParam.name : null;
  if (!nextName || !fn.body) return false;
  if (fn.body.type !== 'BlockStatement') {
    return isNextCallExpression(fn.body, nextName);
  }
  return (
    containsCallToIdent(fn.body, nextName) && !containsReturnWithNonNextValue(fn.body, nextName)
  );
}

/**
 * Return true when the final argument of `.on(methods, path, ...handlers)` is an endpoint handler
 * rather than middleware:
 * - Rejects middleware factory calls (`selectUtsUserRoute('read')`, `requireWebRouteCredential(...)`).
 * - Accepts inline handler functions unless they are pure `(c, next)` middleware delegating only to `next()`.
 * - Accepts named handler identifiers unless named like middleware or locally bound to a middleware factory/function.
 */
function isEndpointHandlerArgument(
  arg: Argument,
  localNonEndpointHandlers: ReadonlySet<string>
): boolean {
  if (arg.type === 'SpreadElement') return false;
  const unwrapped = unwrapExpression(arg);
  if (unwrapped.type === 'ArrowFunctionExpression' || unwrapped.type === 'FunctionExpression') {
    return !isPureMiddlewareFunction(unwrapped);
  }
  if (unwrapped.type === 'Identifier') {
    return (
      !MIDDLEWARE_IDENT_RE.test(unwrapped.name) && !localNonEndpointHandlers.has(unwrapped.name)
    );
  }
  return false;
}

type HonoParamBinding = {
  readonly helperName: string;
  readonly paramIndex: number;
};

type LexicalScope = {
  readonly shadowed: ReadonlySet<string>;
  readonly honoRouters: ReadonlySet<string>;
  readonly honoParams: ReadonlyMap<string, HonoParamBinding>;
  readonly middlewareIdents: ReadonlySet<string>;
};

function updateScopeFromVariableDeclarations(
  declarations: readonly unknown[],
  routers: Set<string>,
  honoParams: Map<string, HonoParamBinding>,
  middlewareIdents: Set<string>,
  shadowed?: Set<string>
): void {
  for (const decl of declarations) {
    if (!isAstObject(decl) || !isAstObject(decl.id)) continue;
    const bound = new Set<string>();
    collectBindingIdents(decl.id as unknown as BindingPattern, bound);
    for (const name of bound) {
      shadowed?.add(name);
      routers.delete(name);
      honoParams.delete(name);
      middlewareIdents.delete(name);
    }
    if (
      decl.id.type === 'Identifier' &&
      typeof decl.id.name === 'string' &&
      isAstObject(decl.init)
    ) {
      const init = unwrapExpression(decl.init as unknown as Expression);
      if (isNewHonoExpression(init)) {
        routers.add(decl.id.name);
      } else if (init.type === 'CallExpression' || isPureMiddlewareFunction(init)) {
        middlewareIdents.add(decl.id.name);
      }
    }
  }
}

function updateScopeFromStatements(
  statements: readonly (Statement | Directive)[],
  routers: Set<string>,
  honoParams: Map<string, HonoParamBinding>,
  middlewareIdents: Set<string>
): void {
  for (const stmt of statements) {
    if (stmt.type === 'FunctionDeclaration' && stmt.id) {
      routers.delete(stmt.id.name);
      honoParams.delete(stmt.id.name);
      middlewareIdents.delete(stmt.id.name);
      if (stmt.params.length >= 2) {
        const second = stmt.params[1];
        const nextName = second?.type === 'Identifier' ? second.name : null;
        if (
          nextName &&
          stmt.body &&
          containsCallToIdent(stmt.body, nextName) &&
          !containsReturnWithNonNextValue(stmt.body, nextName)
        ) {
          middlewareIdents.add(stmt.id.name);
        }
      }
      continue;
    }
    if (stmt.type === 'ClassDeclaration' && stmt.id) {
      routers.delete(stmt.id.name);
      honoParams.delete(stmt.id.name);
      middlewareIdents.delete(stmt.id.name);
      continue;
    }
    const varDecl =
      stmt.type === 'VariableDeclaration'
        ? stmt
        : stmt.type === 'ExportNamedDeclaration' && stmt.declaration?.type === 'VariableDeclaration'
          ? stmt.declaration
          : null;
    if (!varDecl) continue;
    updateScopeFromVariableDeclarations(
      varDecl.declarations,
      routers,
      honoParams,
      middlewareIdents
    );
  }
}

function walkAstWithLexicalScope(
  node: unknown,
  scope: LexicalScope,
  onNode: (node: Record<string, unknown> & { type: string }, scope: LexicalScope) => void,
  enclosingDeclaratorName?: string
): void {
  if (!isAstObject(node)) return;
  let nextScope = scope;
  if (node.type === 'Program' && Array.isArray(node.body)) {
    const routers = new Set<string>(scope.honoRouters);
    const honoParams = new Map<string, HonoParamBinding>(scope.honoParams);
    const middlewareIdents = new Set<string>(scope.middlewareIdents);
    updateScopeFromStatements(
      node.body as readonly (Statement | Directive)[],
      routers,
      honoParams,
      middlewareIdents
    );
    nextScope = { shadowed: scope.shadowed, honoRouters: routers, honoParams, middlewareIdents };
  } else if (node.type === 'BlockStatement' && Array.isArray(node.body)) {
    const stmts = node.body as readonly (Statement | Directive)[];
    const shadowed = new Set<string>(scope.shadowed);
    collectBlockDeclaredIdents(stmts, shadowed);
    const routers = new Set<string>(scope.honoRouters);
    const honoParams = new Map<string, HonoParamBinding>(scope.honoParams);
    const middlewareIdents = new Set<string>(scope.middlewareIdents);
    updateScopeFromStatements(stmts, routers, honoParams, middlewareIdents);
    nextScope = { shadowed, honoRouters: routers, honoParams, middlewareIdents };
  } else if (
    (node.type === 'FunctionDeclaration' ||
      node.type === 'FunctionExpression' ||
      node.type === 'ArrowFunctionExpression') &&
    Array.isArray(node.params)
  ) {
    const shadowed = new Set<string>(scope.shadowed);
    const routers = new Set<string>(scope.honoRouters);
    const honoParams = new Map<string, HonoParamBinding>(scope.honoParams);
    const middlewareIdents = new Set<string>(scope.middlewareIdents);
    const fnName =
      isAstObject(node.id) && node.id.type === 'Identifier' && typeof node.id.name === 'string'
        ? node.id.name
        : enclosingDeclaratorName;
    for (let idx = 0; idx < node.params.length; idx++) {
      const param = node.params[idx];
      const paramNames = new Set<string>();
      collectBindingIdents(param as BindingPattern | BindingRestElement, paramNames);
      for (const name of paramNames) {
        shadowed.add(name);
        routers.delete(name);
        honoParams.delete(name);
        middlewareIdents.delete(name);
      }
      if (
        fnName &&
        isAstObject(param) &&
        param.type === 'Identifier' &&
        typeof param.name === 'string' &&
        param.typeAnnotation === 'Hono'
      ) {
        honoParams.set(param.name, { helperName: fnName, paramIndex: idx });
      }
    }
    nextScope = { shadowed, honoRouters: routers, honoParams, middlewareIdents };
  } else if (node.type === 'CatchClause' && isAstObject(node.param)) {
    const shadowed = new Set<string>(scope.shadowed);
    const routers = new Set<string>(scope.honoRouters);
    const honoParams = new Map<string, HonoParamBinding>(scope.honoParams);
    const middlewareIdents = new Set<string>(scope.middlewareIdents);
    const bound = new Set<string>();
    collectBindingIdents(node.param as unknown as BindingPattern, bound);
    for (const name of bound) {
      shadowed.add(name);
      routers.delete(name);
      honoParams.delete(name);
      middlewareIdents.delete(name);
    }
    nextScope = { shadowed, honoRouters: routers, honoParams, middlewareIdents };
  } else if (
    (node.type === 'ForStatement' ||
      node.type === 'ForInStatement' ||
      node.type === 'ForOfStatement') &&
    isAstObject(node.init ?? node.left)
  ) {
    const initNode = (node.init ?? node.left) as Record<string, unknown> & { type: string };
    if (initNode.type === 'VariableDeclaration' && Array.isArray(initNode.declarations)) {
      const shadowed = new Set<string>(scope.shadowed);
      const routers = new Set<string>(scope.honoRouters);
      const honoParams = new Map<string, HonoParamBinding>(scope.honoParams);
      const middlewareIdents = new Set<string>(scope.middlewareIdents);
      updateScopeFromVariableDeclarations(
        initNode.declarations,
        routers,
        honoParams,
        middlewareIdents,
        shadowed
      );
      nextScope = { shadowed, honoRouters: routers, honoParams, middlewareIdents };
    }
  }

  onNode(node, nextScope);

  const declaratorName =
    node.type === 'VariableDeclarator' &&
    isAstObject(node.id) &&
    node.id.type === 'Identifier' &&
    typeof node.id.name === 'string'
      ? node.id.name
      : undefined;

  for (const [key, value] of Object.entries(node)) {
    if (key === 'type' || key === 'start' || key === 'end' || key === 'loc' || key === 'raw') {
      continue;
    }
    const childDeclaratorName = key === 'init' ? declaratorName : undefined;
    if (Array.isArray(value)) {
      for (const item of value) walkAstWithLexicalScope(item, nextScope, onNode);
    } else if (isAstObject(value)) {
      walkAstWithLexicalScope(value, nextScope, onNode, childDeclaratorName);
    }
  }
}

function extractAstHonoRoutes(
  program: Program,
  scopedConstants: ObjectLiteralConstants,
  byReceiver: Map<string, Set<string>>
): {
  helperParamRoutes: Map<string, Map<number, Set<string>>>;
  helperCalls: HelperCallSite[];
} {
  // Routes registered inside `function helper(router: Hono)` keyed by helperName -> paramIndex -> routes.
  const helperParamRoutes = new Map<string, Map<number, Set<string>>>();
  const helperCalls: HelperCallSite[] = [];

  const recordHelperParamRoute = (binding: HonoParamBinding, route: string) => {
    let byIndex = helperParamRoutes.get(binding.helperName);
    if (!byIndex) {
      byIndex = new Map<number, Set<string>>();
      helperParamRoutes.set(binding.helperName, byIndex);
    }
    let set = byIndex.get(binding.paramIndex);
    if (!set) {
      set = new Set<string>();
      byIndex.set(binding.paramIndex, set);
    }
    set.add(route);
  };

  const emptyScope: LexicalScope = {
    shadowed: new Set(),
    honoRouters: new Set(),
    honoParams: new Map(),
    middlewareIdents: new Set(),
  };

  walkAstWithLexicalScope(program, emptyScope, (node, scope) => {
    if (
      node.type !== 'CallExpression' ||
      !isAstObject(node.callee) ||
      !Array.isArray(node.arguments)
    ) {
      return;
    }
    const args = node.arguments as unknown as readonly Argument[];

    // Record `helper(routerArg, ...)` call sites so Hono-typed helper parameter routes bind to the caller's router.
    if (node.callee.type === 'Identifier' && typeof node.callee.name === 'string') {
      const routerArgs = new Map<number, string>();
      for (let idx = 0; idx < args.length; idx++) {
        const arg = args[idx];
        if (!arg || arg.type === 'SpreadElement') continue;
        const unwrapped = unwrapExpression(arg);
        if (unwrapped.type === 'Identifier' && scope.honoRouters.has(unwrapped.name)) {
          routerArgs.set(idx, unwrapped.name);
        }
      }
      if (routerArgs.size > 0) {
        helperCalls.push({ helperName: node.callee.name, routerArgs });
      }
      return;
    }

    if (
      node.callee.type !== 'MemberExpression' ||
      node.callee.computed === true ||
      !isAstObject(node.callee.object) ||
      !isAstObject(node.callee.property) ||
      node.callee.property.type !== 'Identifier' ||
      typeof node.callee.property.name !== 'string'
    ) {
      return;
    }
    const receiverExpr = unwrapExpression(node.callee.object as unknown as Expression);
    const methodName = node.callee.property.name;
    if (receiverExpr.type !== 'Identifier') return;

    const isDirectRouter = scope.honoRouters.has(receiverExpr.name);
    const paramBinding = isDirectRouter ? undefined : scope.honoParams.get(receiverExpr.name);
    if (!isDirectRouter && !paramBinding) return;

    const record = (route: string) => {
      if (isDirectRouter) addReceiverRoute(byReceiver, receiverExpr.name, route);
      else if (paramBinding) recordHelperParamRoute(paramBinding, route);
    };

    if (methodName === 'on' && args.length >= 3) {
      const methodsArg = args[0];
      const pathArg = args[1];
      const finalHandlerArg = args[args.length - 1];
      if (
        methodsArg &&
        methodsArg.type !== 'SpreadElement' &&
        pathArg &&
        pathArg.type !== 'SpreadElement' &&
        finalHandlerArg &&
        isEndpointHandlerArgument(finalHandlerArg, scope.middlewareIdents)
      ) {
        const methods = resolveAstMethodsExpression(methodsArg, scopedConstants, scope.shadowed);
        const resolvedPath = resolveAstPathExpression(
          pathArg,
          scopedConstants.strings,
          scope.shadowed
        );
        if (methods.length > 0 && resolvedPath && resolvedPath.startsWith('/')) {
          for (const method of methods) {
            record(`${method} ${resolvedPath}`);
          }
        }
      }
    } else if (Object.hasOwn(HONO_DIRECT_METHODS, methodName) && args.length >= 2) {
      const pathArg = args[0];
      const finalArg = args[args.length - 1];
      const isPureMiddleware =
        finalArg !== undefined &&
        finalArg.type !== 'SpreadElement' &&
        isPureMiddlewareFunction(unwrapExpression(finalArg));
      if (pathArg && pathArg.type !== 'SpreadElement' && !isPureMiddleware) {
        const resolvedPath = resolveAstPathExpression(
          pathArg,
          scopedConstants.strings,
          scope.shadowed
        );
        if (resolvedPath && resolvedPath.startsWith('/')) {
          record(`${methodName.toUpperCase()} ${resolvedPath}`);
        }
      }
    }
  });

  // Bind same-file helper parameter routes to the concrete Hono routers passed at live call sites.
  for (const call of helperCalls) {
    const byIndex = helperParamRoutes.get(call.helperName);
    if (!byIndex) continue;
    for (const [idx, routerName] of call.routerArgs.entries()) {
      const routes = byIndex.get(idx);
      if (!routes) continue;
      for (const route of routes) {
        addReceiverRoute(byReceiver, routerName, route);
      }
    }
  }
  return { helperParamRoutes, helperCalls };
}

function resolveTemplatePath(
  template: string,
  constants: ReadonlyMap<string, string>
): string | null {
  let unresolved = false;
  const resolved = template.replace(/\$\{([^}]+)\}/g, (_full, expr: string) => {
    const value = constants.get(expr.trim());
    if (value === undefined) {
      unresolved = true;
      return '';
    }
    return value;
  });
  return unresolved ? null : resolved;
}

function extractFileRouteInfo(
  code: string,
  scopedConstants: ObjectLiteralConstants = {
    strings: new Map(),
    stringArrays: new Map(),
  },
  program?: Program
): FileRouteInfo {
  const objectStringConstants = scopedConstants.strings;
  const aliases = new Map<string, string>();
  const byReceiver = new Map<string, Set<string>>();
  const mounts: { parentReceiver: string; prefix: string; childSymbol: string }[] = [];

  // Map factory-exported routers: `export const foo = createFoo()` -> top-level `return bar;` inside `function createFoo()`.
  for (const match of code.matchAll(
    /export\s+const\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*([A-Za-z_$][A-Za-z0-9_$]*)\(\s*\)/g
  )) {
    const exportedSym = match[1];
    const factoryName = match[2];
    if (!exportedSym || !factoryName) continue;
    const returned = findFactoryReturnedIdent(code, factoryName);
    if (returned) {
      aliases.set(exportedSym, returned);
    }
  }

  for (const match of code.matchAll(
    /\b([A-Za-z_$][A-Za-z0-9_$]*)\.(get|post|put|patch|delete|all)\(\s*['"]([^'"]+)['"]/g
  )) {
    const receiver = match[1];
    const method = match[2]?.toUpperCase();
    const routePath = match[3];
    if (receiver && method && routePath) {
      addReceiverRoute(byReceiver, receiver, `${method} ${routePath}`);
    }
  }

  // Capture every chained `.get/.post/...` registration on `const foo = new Hono<...>()...`.
  for (const match of code.matchAll(
    /\bconst\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*new\s+Hono(?:<[^;]*?>)?\(\s*\)/g
  )) {
    const receiver = match[1];
    if (!receiver || match.index === undefined) continue;
    let cursor = match.index + match[0].length;
    while (cursor < code.length) {
      const rest = code.slice(cursor);
      const chainMatch = /^\s*\.(get|post|put|patch|delete|all)\(\s*['"]([^'"]+)['"]/.exec(rest);
      if (!chainMatch) break;
      const method = chainMatch[1]?.toUpperCase();
      const routePath = chainMatch[2];
      if (method && routePath) {
        addReceiverRoute(byReceiver, receiver, `${method} ${routePath}`);
      }
      const openParen = cursor + rest.indexOf('(');
      cursor = skipBalancedParens(code, openParen);
    }
  }

  for (const match of code.matchAll(
    /\b([A-Za-z_$][A-Za-z0-9_$]*)\.(get|post|put|patch|delete|all)\(\s*([A-Z][A-Z0-9_]+)\s*,/g
  )) {
    const receiver = match[1];
    const method = match[2]?.toUpperCase();
    const constName = match[3];
    const resolved = constName ? AUTO_ROUTING_CONSTANTS[constName] : undefined;
    if (receiver && method && resolved) {
      addReceiverRoute(byReceiver, receiver, `${method} ${resolved}`);
    }
  }

  let helperParamRoutes: ReadonlyMap<string, ReadonlyMap<number, ReadonlySet<string>>> = new Map();
  let helperCalls: readonly HelperCallSite[] = [];
  if (program) {
    const astResult = extractAstHonoRoutes(program, scopedConstants, byReceiver);
    helperParamRoutes = astResult.helperParamRoutes;
    helperCalls = astResult.helperCalls;
  }

  for (const match of code.matchAll(
    /\b([A-Za-z_$][A-Za-z0-9_$]*)\.route\(\s*['"]([^'"]+)['"]\s*,\s*([A-Za-z_$][A-Za-z0-9_$]*)(?:\(\))?\s*\)/g
  )) {
    const parentReceiver = match[1];
    const prefix = match[2];
    const childSymbol = match[3];
    if (parentReceiver && prefix && childSymbol) {
      mounts.push({ parentReceiver, prefix, childSymbol });
    }
  }

  // Condition-scoped pathname === '/...' checks: require method check inside the same `&&` condition.
  for (const match of code.matchAll(
    /request\.method\s*===\s*['"](GET|POST|PUT|PATCH|DELETE)['"]\s*&&\s*[^;\n{]*pathname\s*===\s*['"]([^'"]+)['"]/g
  )) {
    if (match[1] && match[2]) {
      addReceiverRoute(byReceiver, '*', `${match[1]} ${match[2]}`);
    }
  }
  for (const match of code.matchAll(
    /pathname\s*===\s*['"]([^'"]+)['"]\s*&&\s*[^;\n{]*request\.method\s*===\s*['"](GET|POST|PUT|PATCH|DELETE)['"]/g
  )) {
    if (match[1] && match[2]) {
      addReceiverRoute(byReceiver, '*', `${match[2]} ${match[1]}`);
    }
  }
  for (const match of code.matchAll(
    /request\.method\s*===\s*['"](GET|POST|PUT|PATCH|DELETE)['"]\s*&&\s*[^;\n{]*pathname\s*===\s*`([^`]+)`/g
  )) {
    const resolved = match[2] ? resolveTemplatePath(match[2], objectStringConstants) : null;
    if (match[1] && resolved) {
      addReceiverRoute(byReceiver, '*', `${match[1]} ${resolved}`);
    }
  }
  for (const match of code.matchAll(
    /pathname\s*===\s*`([^`]+)`\s*&&\s*[^;\n{]*request\.method\s*===\s*['"](GET|POST|PUT|PATCH|DELETE)['"]/g
  )) {
    const resolved = match[1] ? resolveTemplatePath(match[1], objectStringConstants) : null;
    if (match[2] && resolved) {
      addReceiverRoute(byReceiver, '*', `${match[2]} ${resolved}`);
    }
  }

  // OAuthProvider `apiRoute: '/mcp'` paired with `apiHandler` and `handleMcp` enforcing `request.method !== 'POST'`.
  for (const match of code.matchAll(
    /\bapiRoute\s*:\s*['"]([^'"]+)['"][\s\S]{0,80}\bapiHandler\b/g
  )) {
    const routePath = match[1];
    if (
      routePath &&
      /function\s+handleMcp\b[\s\S]{0,400}request\.method\s*!==\s*['"]POST['"]/.test(code)
    ) {
      addReceiverRoute(byReceiver, '*', `POST ${routePath}`);
    }
  }

  return { aliases, byReceiver, helperParamRoutes, helperCalls, mounts };
}

function followBarrelReexport(
  filePath: string,
  symbolName: string,
  fileCodeMap: ReadonlyMap<string, string>
): RouterBinding {
  const visited = new Set<string>();
  let currentFile = filePath;
  let currentSymbol = symbolName;
  while (true) {
    const key = `${currentFile}::${currentSymbol}`;
    if (visited.has(key)) return { filePath: currentFile, exportedName: currentSymbol };
    visited.add(key);
    const code = fileCodeMap.get(currentFile);
    if (!code) return { filePath: currentFile, exportedName: currentSymbol };
    let nextBinding: RouterBinding | null = null;
    for (const match of code.matchAll(/export\s*\{([\s\S]*?)\}\s*from\s*['"]([^'"]+)['"]/g)) {
      const names = match[1];
      const spec = match[2];
      if (!names || !spec) continue;
      for (const part of names.split(',')) {
        const cleaned = part.trim().replace(/^type\s+/, '');
        if (!cleaned) continue;
        const asParts = cleaned.split(/\s+as\s+/);
        const original = asParts[0]?.trim();
        const alias = (asParts[1] ?? original)?.trim();
        if (alias === currentSymbol && original) {
          const target = resolveLocalModule(currentFile, spec);
          if (target) {
            nextBinding = { filePath: target, exportedName: original };
            break;
          }
        }
      }
      if (nextBinding) break;
    }
    if (!nextBinding) return { filePath: currentFile, exportedName: currentSymbol };
    currentFile = nextBinding.filePath;
    currentSymbol = nextBinding.exportedName;
  }
}

function parseRelativeImports(filePath: string, code: string): Map<string, RouterBinding> {
  const imports = new Map<string, RouterBinding>();
  for (const match of code.matchAll(/import\s+(?:type\s+)?([\s\S]*?)\s+from\s+['"]([^'"]+)['"]/g)) {
    const clause = match[1]?.trim();
    const spec = match[2];
    if (!clause || !spec) continue;
    const resolved = resolveLocalModule(filePath, spec);
    if (!resolved) continue;
    const named = /\{([\s\S]*?)\}/.exec(clause)?.[1];
    if (named) {
      for (const part of named.split(',')) {
        const cleaned = part.trim().replace(/^type\s+/, '');
        if (!cleaned) continue;
        const asParts = cleaned.split(/\s+as\s+/);
        const exportedName = asParts[0]?.trim();
        const localName = (asParts[1] ?? exportedName)?.trim();
        if (localName && exportedName) {
          imports.set(localName, { filePath: resolved, exportedName });
        }
      }
    }
    const defaultIdent = /^([A-Za-z_$][A-Za-z0-9_$]*)/.exec(clause)?.[1];
    if (defaultIdent && defaultIdent !== 'type') {
      imports.set(defaultIdent, { filePath: resolved, exportedName: 'default' });
    }
  }
  return imports;
}

type ServiceSourceIndex = {
  /** Exact method+path registrations resolved with real per-router mount prefixes. */
  readonly httpRegistrations: ReadonlySet<string>;
  /** Exact tRPC procedure keys registered directly or via spread factories on `appRouter`. */
  readonly trpcProcedures: ReadonlySet<string>;
  /** Whether the service is a prebuilt external worker with no `src/` directory. */
  readonly isPrebuiltExternal: boolean;
};

function joinMountPath(prefix: string, subPath: string): string {
  const cleanPrefix = prefix === '/' ? '' : prefix.replace(/\/$/, '');
  if (subPath === '/') return cleanPrefix || '/';
  return `${cleanPrefix}${subPath.startsWith('/') ? subPath : `/${subPath}`}`;
}

function indexCloudAgentNextTrpcRouter(srcRoot: string): Set<string> {
  const routerPath = path.join(srcRoot, 'router.ts');
  const procedures = new Set<string>();
  if (!fs.existsSync(routerPath)) return procedures;
  const routerCode = stripJsComments(fs.readFileSync(routerPath, 'utf8'));
  const imports = parseRelativeImports(routerPath, routerCode);
  const block = /export const appRouter = router\(\{([\s\S]*?)\}\);/.exec(routerCode)?.[1] ?? '';

  for (const line of block.split('\n')) {
    const trimmed = line.trim().replace(/,$/, '');
    if (/^[a-zA-Z0-9_]+$/.test(trimmed)) {
      procedures.add(trimmed);
      continue;
    }
    // Only index handler files whose factory is actually spread into appRouter.
    const spreadFactory = /^\.\.\.([a-zA-Z0-9_]+)\(\)$/.exec(trimmed)?.[1];
    if (!spreadFactory) continue;
    const binding = imports.get(spreadFactory);
    if (!binding || !fs.existsSync(binding.filePath)) continue;
    const handlerCode = stripJsComments(fs.readFileSync(binding.filePath, 'utf8'));
    for (const m of handlerCode.matchAll(
      /^\s{2,4}([a-zA-Z0-9_]+)\s*:\s*(?:[a-zA-Z0-9_]*(?:Procedure|Handler))\b/gm
    )) {
      if (m[1]) procedures.add(m[1]);
    }
  }
  return procedures;
}

function indexServiceSources(serviceName: string, serviceDir: string): ServiceSourceIndex {
  const srcRoot = path.join(serviceDir, 'src');
  if (!fs.existsSync(srcRoot)) {
    return {
      httpRegistrations: new Set(),
      trpcProcedures: new Set(),
      isPrebuiltExternal:
        Object.hasOwn(PREBUILT_EXTERNAL_WORKERS, serviceName) &&
        (fs.existsSync(path.join(serviceDir, 'source.json')) ||
          fs.existsSync(path.join(serviceDir, 'scripts/build.mjs'))),
    };
  }

  const fileCodeMap = new Map<string, string>();
  const rawSources: { filePath: string; source: string }[] = [];
  const fileInfoMap = new Map<string, FileRouteInfo>();
  const fileImportsMap = new Map<string, Map<string, RouterBinding>>();

  for (const entry of fs.readdirSync(srcRoot, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.(?:ts|tsx|js|mjs)$/.test(entry.name)) continue;
    if (/\.test\./.test(entry.name)) continue;
    const fullPath = path.join(entry.parentPath, entry.name);
    if (fullPath.split(path.sep).includes('__tests__')) continue;
    const rawSource = fs.readFileSync(fullPath, 'utf8');
    const stripped = stripJsComments(rawSource);
    rawSources.push({ filePath: fullPath, source: rawSource });
    fileCodeMap.set(fullPath, stripped);
    fileImportsMap.set(fullPath, parseRelativeImports(fullPath, stripped));
  }

  const fileAstMap = parseSourcesWithOxc(rawSources);
  const fileObjectsMap = new Map<string, Map<string, ObjectLiteralConstants>>();
  for (const [fullPath, program] of fileAstMap.entries()) {
    fileObjectsMap.set(fullPath, extractFileObjectConstants(program));
  }
  for (const [fullPath, stripped] of fileCodeMap.entries()) {
    const scopedConstants = buildScopedObjectConstants(
      fullPath,
      fileCodeMap,
      fileImportsMap,
      fileObjectsMap
    );
    fileInfoMap.set(
      fullPath,
      extractFileRouteInfo(stripped, scopedConstants, fileAstMap.get(fullPath))
    );
  }

  // Bind cross-file `register*Routes(router)` calls to the concrete router passed at each call site.
  for (const [filePath, info] of fileInfoMap.entries()) {
    const imports = fileImportsMap.get(filePath);
    if (!imports) continue;
    for (const call of info.helperCalls) {
      const imported = imports.get(call.helperName);
      if (!imported) continue;
      const resolved = followBarrelReexport(imported.filePath, imported.exportedName, fileCodeMap);
      const targetByIndex = fileInfoMap
        .get(resolved.filePath)
        ?.helperParamRoutes.get(resolved.exportedName);
      if (!targetByIndex) continue;
      for (const [idx, routerName] of call.routerArgs.entries()) {
        const routes = targetByIndex.get(idx);
        if (!routes) continue;
        for (const route of routes) {
          addReceiverRoute(info.byReceiver, routerName, route);
        }
      }
    }
  }

  const canonicalReceiverOf = (filePath: string, symbolName: string): string => {
    const info = fileInfoMap.get(filePath);
    if (symbolName === 'default') {
      const code = fileCodeMap.get(filePath) ?? '';
      const defIdent = /export\s+default\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(code)?.[1];
      if (defIdent) return info?.aliases.get(defIdent) ?? defIdent;
    }
    return info?.aliases.get(symbolName) ?? symbolName;
  };

  const receiverRoutesFor = (
    filePath: string,
    symbolName: string,
    visiting: Set<string>
  ): Set<string> => {
    const receiverName = canonicalReceiverOf(filePath, symbolName);
    const key = `${filePath}::${receiverName}`;
    if (visiting.has(key)) return new Set();
    visiting.add(key);
    try {
      const info = fileInfoMap.get(filePath);
      if (!info) return new Set();
      const collected = new Set<string>();
      const direct = info.byReceiver.get(receiverName);
      if (direct) {
        for (const reg of direct) collected.add(reg);
      }
      const imports = fileImportsMap.get(filePath);
      for (const mount of info.mounts) {
        if (mount.parentReceiver !== receiverName) continue;
        let targetFile = filePath;
        let targetSymbol = mount.childSymbol;
        const imported = imports?.get(mount.childSymbol);
        if (imported) {
          const resolved = followBarrelReexport(
            imported.filePath,
            imported.exportedName,
            fileCodeMap
          );
          targetFile = resolved.filePath;
          targetSymbol = resolved.exportedName;
        }
        const childRoutes = receiverRoutesFor(targetFile, targetSymbol, visiting);
        for (const reg of childRoutes) {
          const idx = reg.indexOf(' ');
          if (idx === -1) continue;
          const method = reg.slice(0, idx);
          const subPath = reg.slice(idx + 1);
          collected.add(`${method} ${joinMountPath(mount.prefix, subPath)}`);
        }
      }
      return collected;
    } finally {
      visiting.delete(key);
    }
  };

  // Track which `(filePath, canonicalReceiver)` instances are mounted as child routers so they are not also exposed unprefixed.
  const mountedReceivers = new Set<string>();
  for (const [filePath, info] of fileInfoMap.entries()) {
    const imports = fileImportsMap.get(filePath);
    for (const mount of info.mounts) {
      const imported = imports?.get(mount.childSymbol);
      if (imported) {
        const resolved = followBarrelReexport(
          imported.filePath,
          imported.exportedName,
          fileCodeMap
        );
        const canonical = canonicalReceiverOf(resolved.filePath, resolved.exportedName);
        mountedReceivers.add(`${resolved.filePath}::${resolved.exportedName}`);
        mountedReceivers.add(`${resolved.filePath}::${canonical}`);
      } else {
        const canonical = canonicalReceiverOf(filePath, mount.childSymbol);
        mountedReceivers.add(`${filePath}::${canonical}`);
      }
    }
  }

  const httpRegistrations = new Set<string>();
  for (const [filePath, info] of fileInfoMap.entries()) {
    const rootCandidates = new Set<string>([
      ...info.byReceiver.keys(),
      ...info.mounts.map(mount => mount.parentReceiver),
    ]);
    for (const receiverName of rootCandidates) {
      if (mountedReceivers.has(`${filePath}::${receiverName}`)) continue;
      for (const reg of receiverRoutesFor(filePath, receiverName, new Set())) {
        httpRegistrations.add(reg);
      }
    }
  }

  const trpcProcedures =
    serviceName === 'cloud-agent-next' ? indexCloudAgentNextTrpcRouter(srcRoot) : new Set<string>();

  return {
    httpRegistrations,
    trpcProcedures,
    isPrebuiltExternal: false,
  };
}

function workerRouteExistsInIndex(index: ServiceSourceIndex, routeSpec: string): boolean {
  if (index.isPrebuiltExternal) {
    return true;
  }
  if (routeSpec.startsWith('trpc:')) {
    return index.trpcProcedures.has(routeSpec.slice('trpc:'.length));
  }
  return index.httpRegistrations.has(routeSpec);
}

describe('tRPC parity manifest', () => {
  const liveProcedureTypes = liveRootRouterProcedureTypes();

  function checkCoveredProcedures(
    label: string,
    procedures: readonly string[]
  ): {
    invalidProcedures: string[];
    denylistedProcedures: string[];
    guardedProcedures: string[];
    nonCallableTypes: string[];
  } {
    const invalidProcedures: string[] = [];
    const denylistedProcedures: string[] = [];
    const guardedProcedures: string[] = [];
    const nonCallableTypes: string[] = [];

    for (const proc of procedures) {
      const procType = liveProcedureTypes.get(proc);
      if (procType === undefined) {
        invalidProcedures.push(`${label} -> ${proc}`);
        continue;
      }
      if (procType !== 'query' && procType !== 'mutation') {
        nonCallableTypes.push(`${label} -> ${proc} (${procType || 'unknown'})`);
      }
      if (isDenylistedPath(proc)) {
        denylistedProcedures.push(`${label} -> ${proc}`);
      }
      if (isGuardedMcpTarget(proc)) {
        guardedProcedures.push(`${label} -> ${proc}`);
      }
    }

    return { invalidProcedures, denylistedProcedures, guardedProcedures, nonCallableTypes };
  }

  test('every non-auto-excluded apps/web/src/app/api route is accounted for with no stale entries', () => {
    const discovered = walkRouteFiles(WEB_API_ROOT);
    const declared = Object.keys(WEB_API_TRPC_PARITY).sort();

    const missing = discovered.filter(route => !(route in WEB_API_TRPC_PARITY));
    const stale = declared.filter(route => !discovered.includes(route));

    expect({ missing, stale }).toEqual({ missing: [], stale: [] });
  });

  test('WEB_API_TRPC_PARITY covered procedures exist in live rootRouter and are unguarded MCP queries/mutations', () => {
    const invalidProcedures: string[] = [];
    const denylistedProcedures: string[] = [];
    const guardedProcedures: string[] = [];
    const nonCallableTypes: string[] = [];

    for (const [route, entry] of Object.entries(WEB_API_TRPC_PARITY)) {
      if (entry.status !== 'covered') continue;
      const checked = checkCoveredProcedures(route, entry.procedures);
      invalidProcedures.push(...checked.invalidProcedures);
      denylistedProcedures.push(...checked.denylistedProcedures);
      guardedProcedures.push(...checked.guardedProcedures);
      nonCallableTypes.push(...checked.nonCallableTypes);
    }

    expect({
      invalidProcedures,
      denylistedProcedures,
      guardedProcedures,
      nonCallableTypes,
    }).toEqual({
      invalidProcedures: [],
      denylistedProcedures: [],
      guardedProcedures: [],
      nonCallableTypes: [],
    });
  });

  test('WEB_API_TRPC_PARITY forbids new pending routes outside the grandfathered backlog', () => {
    const newPending: string[] = [];
    const weakRationales: string[] = [];

    for (const [route, entry] of Object.entries(WEB_API_TRPC_PARITY)) {
      if (entry.status === 'pending') {
        if (!Object.hasOwn(GRANDFATHERED_PENDING_WEB_API_ROUTES, route)) {
          newPending.push(route);
        }
        if (entry.resourceGroup.trim().length < 3 || entry.note.trim().length < 10) {
          weakRationales.push(route);
        }
      } else if (entry.status === 'excluded' && entry.rationale.trim().length < 10) {
        weakRationales.push(route);
      }
    }

    expect({ newPending, weakRationales }).toEqual({ newPending: [], weakRationales: [] });
  });

  test('every route-bearing Cloudflare Worker under services/ is classified in WORKER_API_TRPC_PARITY or INTERNAL_ONLY_WORKERS', () => {
    const discoveredWorkers = discoverRouteBearingWorkers(SERVICES_ROOT);
    const classifiedInParity = new Set(
      Object.values(WORKER_API_TRPC_PARITY).map(entry => entry.service)
    );
    const internalWorkers = new Set(Object.keys(INTERNAL_ONLY_WORKERS));

    const missingWorkers = discoveredWorkers.filter(
      name => !classifiedInParity.has(name) && !internalWorkers.has(name)
    );
    const overlappingWorkers = [...classifiedInParity].filter(name => internalWorkers.has(name));
    const missingServiceDirs = [...classifiedInParity, ...internalWorkers].filter(
      name => !fs.existsSync(path.join(SERVICES_ROOT, name))
    );

    expect({ missingWorkers, overlappingWorkers, missingServiceDirs }).toEqual({
      missingWorkers: [],
      overlappingWorkers: [],
      missingServiceDirs: [],
    });
  });

  test('WORKER_API_TRPC_PARITY entries reference live unguarded MCP procedures, exact mount-scoped worker route registrations, and forbid new pending groups', () => {
    const invalidProcedures: string[] = [];
    const denylistedProcedures: string[] = [];
    const guardedProcedures: string[] = [];
    const nonCallableTypes: string[] = [];
    const missingRoutes: string[] = [];
    const newPending: string[] = [];
    const weakRationales: string[] = [];
    const indexCache = new Map<string, ServiceSourceIndex>();

    for (const [key, entry] of Object.entries(WORKER_API_TRPC_PARITY)) {
      let serviceIndex = indexCache.get(entry.service);
      if (serviceIndex === undefined) {
        serviceIndex = indexServiceSources(entry.service, path.join(SERVICES_ROOT, entry.service));
        indexCache.set(entry.service, serviceIndex);
      }
      for (const routeSpec of entry.routes) {
        if (!workerRouteExistsInIndex(serviceIndex, routeSpec)) {
          missingRoutes.push(`${key} -> ${routeSpec}`);
        }
      }

      if (entry.status === 'covered') {
        const checked = checkCoveredProcedures(key, entry.procedures);
        invalidProcedures.push(...checked.invalidProcedures);
        denylistedProcedures.push(...checked.denylistedProcedures);
        guardedProcedures.push(...checked.guardedProcedures);
        nonCallableTypes.push(...checked.nonCallableTypes);
      } else if (entry.status === 'pending') {
        if (!Object.hasOwn(GRANDFATHERED_PENDING_WORKER_GROUPS, key)) {
          newPending.push(key);
        }
        if (entry.resourceGroup.trim().length < 3 || entry.note.trim().length < 10) {
          weakRationales.push(key);
        }
      } else if (entry.rationale.trim().length < 10) {
        weakRationales.push(key);
      }
    }

    expect({
      invalidProcedures,
      denylistedProcedures,
      guardedProcedures,
      nonCallableTypes,
      missingRoutes,
      newPending,
      weakRationales,
    }).toEqual({
      invalidProcedures: [],
      denylistedProcedures: [],
      guardedProcedures: [],
      nonCallableTypes: [],
      missingRoutes: [],
      newPending: [],
      weakRationales: [],
    });

    // Factory-exported router mount scoping on session-sync (`/internal` prefix preserved, unprefixed absent).
    const sessionSyncIndex =
      indexCache.get('session-sync') ??
      indexServiceSources('session-sync', path.join(SERVICES_ROOT, 'session-sync'));
    expect(workerRouteExistsInIndex(sessionSyncIndex, 'POST /internal/users/:userID/erase')).toBe(
      true
    );
    expect(workerRouteExistsInIndex(sessionSyncIndex, 'POST /users/:userID/erase')).toBe(false);

    // Table-driven `app.on([...badgeRoutes.*.methods], badgeRoutes.*.path, ...)` resolution on notifications.
    const notificationsIndex =
      indexCache.get('notifications') ??
      indexServiceSources('notifications', path.join(SERVICES_ROOT, 'notifications'));
    expect(workerRouteExistsInIndex(notificationsIndex, 'GET /v1/badges')).toBe(true);
    expect(workerRouteExistsInIndex(notificationsIndex, 'HEAD /v1/badges')).toBe(true);
    expect(workerRouteExistsInIndex(notificationsIndex, 'POST /v1/badges/mark-read')).toBe(true);
    expect(workerRouteExistsInIndex(notificationsIndex, 'POST /v1/badges')).toBe(false);
    expect(workerRouteExistsInIndex(notificationsIndex, 'GET /v1/badges/mark-read')).toBe(false);
  });

  test('AST route scanner rejects middleware-only .on(), non-router receivers, string literals, spread overrides, and lexical shadowing while handling escapes, regex handlers, and multi-hop re-exports', () => {
    const parseRoutes = (source: string, imported?: ObjectLiteralConstants) => {
      const program = parseSourcesWithOxc([{ filePath: 'worker.ts', source }]).get('worker.ts');
      if (!program) throw new Error('Failed to parse synthetic worker source');
      const local = extractFileObjectConstants(program);
      const scoped: ObjectLiteralConstants = {
        strings: new Map(imported?.strings),
        stringArrays: new Map(imported?.stringArrays),
      };
      for (const [objName, entry] of local.entries()) {
        for (const [k, v] of entry.strings.entries()) scoped.strings.set(`${objName}.${k}`, v);
        for (const [k, v] of entry.stringArrays.entries()) {
          scoped.stringArrays.set(`${objName}.${k}`, v);
        }
      }
      const byReceiver = new Map<string, Set<string>>();
      extractAstHonoRoutes(program, scoped, byReceiver);
      return byReceiver;
    };

    // 1. Middleware-only `.on()` calls (factory calls, pure `(c, next)` passthroughs, and middleware idents)
    // are excluded, while named handlers and 2-param handlers that return a response are preserved.
    const middlewareRoutes = parseRoutes(`
      const app = new Hono();
      function handleNamed(c: Context) { return c.json({ ok: true }); }
      const authMiddleware = createAuthMiddleware();
      app.on('GET', '/api/session/:sessionId/diff', selectUtsUserRoute('read'), selectUtsDiffRoute());
      app.on('POST', '/api/middleware', async (c, next) => next());
      app.on('POST', '/api/middleware-block', async (c, next) => { await next(); });
      app.on('DELETE', '/api/middleware-ident', authMiddleware);
      app.on(['GET', 'HEAD'], '/api/live', async c => c.json({ ok: true }));
      app.on('POST', '/api/named', handleNamed);
      app.on('GET', '/api/conditional', async (c, next) => maybeMetadata(c) ?? (await next()));
      app.get('/api/direct-conditional', async (c, next) => maybeMetadata(c) ?? (await next()));
      app.get('/api/direct-pure-mw', async (c, next) => { await next(); });
    `);
    expect([...(middlewareRoutes.get('app') ?? [])]).toEqual([
      'GET /api/live',
      'HEAD /api/live',
      'POST /api/named',
      'GET /api/conditional',
      'GET /api/direct-conditional',
    ]);

    // 1b. Prototype property names (`toString`, `constructor`, `__proto__`) do not crash path resolution.
    const protoRoutes = parseRoutes(`
      const app = new Hono();
      app.get(toString, c => c.text('no'));
      app.on('GET', constructor, c => c.text('no'));
      app.get(__proto__, c => c.text('no'));
    `);
    expect(protoRoutes.size).toBe(0);

    // 1c. Hono-typed helper parameters bind only to call-site routers (uncalled helpers add nothing),
    // shadowed non-Hono locals/params are rejected, factory-scoped middleware idents are excluded,
    // and for-loop `new Hono()` declarators are preserved.
    const scopedRouterRoutes = parseRoutes(`
      const app = new Hono();
      const child = new Hono();
      function registerCalled(router: Hono<Env>) {
        router.on('POST', '/from-called-helper', c => c.json({ ok: true }));
      }
      function registerUncalled(deadRouter: Hono<Env>) {
        deadRouter.on('POST', '/from-uncalled-helper', c => c.json({ ok: true }));
      }
      function factoryWithLocalMiddleware() {
        const localRouter = new Hono();
        const passthrough = async (c: Context, next: Next) => { await next(); };
        localRouter.on('POST', '/local-mw', passthrough);
        localRouter.on('GET', '/local-live', c => c.text('ok'));
        return localRouter;
      }
      for (const loopRouter = new Hono(); false; ) {
        loopRouter.on('GET', '/from-loop', c => c.text('ok'));
      }
      function shadowedParam(app: StorageClient) {
        app.on('DELETE', '/api/shadowed-param', c => c.text('no'));
      }
      function shadowedLocal() {
        const app = createStorageClient();
        app.on('DELETE', '/api/shadowed-local', c => c.text('no'));
      }
      registerCalled(child);
      app.on('GET', '/api/top-level', c => c.json({ ok: true }));
    `);
    expect(scopedRouterRoutes.get('deadRouter')).toBeUndefined();
    expect(scopedRouterRoutes.get('router')).toBeUndefined();
    expect([...(scopedRouterRoutes.get('child') ?? [])]).toEqual(['POST /from-called-helper']);
    expect([...(scopedRouterRoutes.get('localRouter') ?? [])]).toEqual(['GET /local-live']);
    expect([...(scopedRouterRoutes.get('loopRouter') ?? [])]).toEqual(['GET /from-loop']);
    expect([...(scopedRouterRoutes.get('app') ?? [])]).toEqual(['GET /api/top-level']);

    // 2. Non-Hono receivers (`txn.put(KEYS.stack, next)`) and non-leading-slash paths are excluded.
    const nonRouterRoutes = parseRoutes(`
      const KEYS = { stack: 'stack' } as const;
      txn.put(KEYS.stack, next);
    `);
    expect(nonRouterRoutes.size).toBe(0);

    // 3. Route-like text inside string literals is never indexed.
    const stringLiteralRoutes = parseRoutes(`
      const app = new Hono();
      const example = "app.on('GET', '/v1/badges', c => c.json({}))";
    `);
    expect(stringLiteralRoutes.size).toBe(0);

    // 4. Object spread overrides invalidate earlier static properties.
    const spreadRoutes = parseRoutes(`
      const app = new Hono();
      const routes = {
        stale: { path: '/old', methods: ['GET'], ...override },
        clean: { ...defaults, path: '/fresh', methods: ['POST'] },
      } as const;
      app.on([...routes.stale.methods], routes.stale.path, c => c.text('stale'));
      app.on([...routes.clean.methods], routes.clean.path, c => c.text('fresh'));
    `);
    expect([...(spreadRoutes.get('app') ?? [])]).toEqual(['POST /fresh']);

    // 5. Nested function `const` never overrides imported route table; local shadowing fails closed.
    const importedTable: ObjectLiteralConstants = {
      strings: new Map([['badgeRoutes.read.path', '/v1/badges']]),
      stringArrays: new Map([['badgeRoutes.read.methods', ['GET']]]),
    };
    const shadowedRoutes = parseRoutes(
      `
      const app = new Hono();
      function helper() {
        const badgeRoutes = { read: { path: '/shadowed', methods: ['DELETE'] } } as const;
        app.on([...badgeRoutes.read.methods], badgeRoutes.read.path, c => c.text('shadow'));
      }
      app.on([...badgeRoutes.read.methods], badgeRoutes.read.path, c => c.text('real'));
    `,
      importedTable
    );
    expect([...(shadowedRoutes.get('app') ?? [])]).toEqual(['GET /v1/badges']);

    // 6 & 7. Cooked string escapes, escaped template text, and regex literals containing `(` inside handlers work.
    const escapeAndRegexRoutes = parseRoutes(`
      const app = new Hono();
      const P = { base: '/v1' } as const;
      app.on('GET', '/v1/\\x62adges', c => c.text(/[(]/.source));
      app.get(\`\${P.base}/\\$\{literal}\`, c => c.text('ok'));
    `);
    expect([...(escapeAndRegexRoutes.get('app') ?? [])]).toEqual([
      'GET /v1/badges',
      'GET /v1/${literal}',
    ]);

    // 8. Multi-hop named barrel re-exports resolve through intermediate barrels without cycling.
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trpc-parity-barrel-'));
    try {
      const leaf = path.join(tmpDir, 'leaf.ts');
      const mid = path.join(tmpDir, 'mid.ts');
      const top = path.join(tmpDir, 'top.ts');
      fs.writeFileSync(
        leaf,
        "export const badgeRoutes = { read: { path: '/v1/b', methods: ['GET'] } };"
      );
      fs.writeFileSync(mid, "export { badgeRoutes as midRoutes } from './leaf';");
      fs.writeFileSync(top, "export { midRoutes as publicRoutes } from './mid';");
      const codeMap = new Map<string, string>([
        [leaf, fs.readFileSync(leaf, 'utf8')],
        [mid, fs.readFileSync(mid, 'utf8')],
        [top, fs.readFileSync(top, 'utf8')],
      ]);
      expect(followBarrelReexport(top, 'publicRoutes', codeMap)).toEqual({
        filePath: leaf,
        exportedName: 'badgeRoutes',
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
