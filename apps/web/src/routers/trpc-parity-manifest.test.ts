import { describe, expect, test } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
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

type FileRouteInfo = {
  /** Exported symbol aliases (e.g. `export const internal = createInternalRoutes()` -> `routes`). */
  readonly aliases: ReadonlyMap<string, string>;
  /** Direct HTTP registrations grouped by receiver identifier (or `*` for raw fetch handlers). */
  readonly byReceiver: ReadonlyMap<string, ReadonlySet<string>>;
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
const DOTTED_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)+$/;

function findMatchingDelimiter(
  code: string,
  openIndex: number,
  openChar: string,
  closeChar: string
): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = openIndex; i < code.length; i++) {
    const ch = code[i];
    if (quote) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === openChar) depth++;
    else if (ch === closeChar) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitTopLevelItems(source: string, maxItems = Number.POSITIVE_INFINITY): string[] {
  const items: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      depth++;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (ch === ',' && depth === 0) {
      items.push(source.slice(start, i).trim());
      start = i + 1;
      if (items.length >= maxItems) return items;
    }
  }
  const tail = source.slice(start).trim();
  if (tail.length > 0 && items.length < maxItems) {
    items.push(tail);
  }
  return items;
}

function parseExactStringLiteral(raw: string): string | null {
  const trimmed = raw
    .trim()
    .replace(/\s+as\s+const$/, '')
    .trim();
  if (trimmed.length < 2) return null;
  const quote = trimmed[0];
  if ((quote !== "'" && quote !== '"') || trimmed[trimmed.length - 1] !== quote) {
    return null;
  }
  for (let i = 1; i < trimmed.length - 1; i++) {
    const ch = trimmed[i];
    if (ch === '\\') {
      i++;
      if (i >= trimmed.length - 1) return null;
      continue;
    }
    if (ch === quote) return null;
  }
  return trimmed.slice(1, -1);
}

function parseStringArrayLiteral(inner: string): string[] | null {
  const rawItems = splitTopLevelItems(inner);
  if (rawItems.length === 0) return null;
  const values: string[] = [];
  for (const item of rawItems) {
    const parsed = parseExactStringLiteral(item);
    if (parsed === null) return null;
    values.push(parsed);
  }
  return values;
}

function extractObjectLiteralEntries(
  body: string,
  prefix: string,
  target: ObjectLiteralConstants
): void {
  for (const entry of splitTopLevelItems(body)) {
    const keyMatch = /^([A-Za-z_$][A-Za-z0-9_$]*)\s*:\s*([\s\S]+)$/.exec(entry);
    if (!keyMatch) continue;
    const propName = keyMatch[1];
    const rawValue = keyMatch[2]
      ?.trim()
      .replace(/\s+as\s+const$/, '')
      .trim();
    if (!propName || !rawValue) continue;
    const fullKey = prefix ? `${prefix}.${propName}` : propName;

    const strVal = parseExactStringLiteral(rawValue);
    if (strVal !== null) {
      target.strings.set(fullKey, strVal);
      continue;
    }
    if (rawValue.startsWith('{')) {
      const closeBrace = findMatchingDelimiter(rawValue, 0, '{', '}');
      if (closeBrace === rawValue.length - 1) {
        extractObjectLiteralEntries(rawValue.slice(1, closeBrace), fullKey, target);
      }
      continue;
    }
    if (rawValue.startsWith('[')) {
      const closeBracket = findMatchingDelimiter(rawValue, 0, '[', ']');
      if (closeBracket === rawValue.length - 1) {
        const parsedArray = parseStringArrayLiteral(rawValue.slice(1, closeBracket));
        if (parsedArray) {
          target.stringArrays.set(fullKey, parsedArray);
        }
      }
    }
  }
}

function extractFileObjectConstants(code: string): Map<string, ObjectLiteralConstants> {
  const objects = new Map<string, ObjectLiteralConstants>();
  for (const objMatch of code.matchAll(
    /\bconst\s+([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*:\s*[^=;\n]+)?\s*=\s*\{/g
  )) {
    const objName = objMatch[1];
    if (!objName || objMatch.index === undefined) continue;
    const openBrace = objMatch.index + objMatch[0].length - 1;
    const closeBrace = findMatchingDelimiter(code, openBrace, '{', '}');
    if (closeBrace === -1) continue;
    const entry: ObjectLiteralConstants = {
      strings: new Map<string, string>(),
      stringArrays: new Map<string, readonly string[]>(),
    };
    extractObjectLiteralEntries(code.slice(openBrace + 1, closeBrace), '', entry);
    if (entry.strings.size > 0 || entry.stringArrays.size > 0) {
      objects.set(objName, entry);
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

function resolvePathExpression(
  rawExpr: string,
  constants: ReadonlyMap<string, string>
): string | null {
  const expr = rawExpr
    .trim()
    .replace(/\s+as\s+const$/, '')
    .trim();
  const strLit = parseExactStringLiteral(expr);
  if (strLit !== null) return strLit;
  if (
    expr.length >= 2 &&
    expr.startsWith('`') &&
    expr.endsWith('`') &&
    !expr.slice(1, -1).includes('`')
  ) {
    return resolveTemplatePath(expr.slice(1, -1), constants);
  }
  if (/^[A-Z][A-Z0-9_]+$/.test(expr)) {
    return AUTO_ROUTING_CONSTANTS[expr] ?? null;
  }
  if (DOTTED_IDENT_RE.test(expr)) {
    return constants.get(expr) ?? null;
  }
  return null;
}

function resolveMethodsExpression(rawExpr: string, scoped: ObjectLiteralConstants): string[] {
  const expr = rawExpr
    .trim()
    .replace(/\s+as\s+const$/, '')
    .trim();
  const normalizeMethod = (value: string): string | null => {
    const upper = value.toUpperCase();
    return Object.hasOwn(HTTP_METHODS, upper) ? upper : null;
  };
  const singleLit = parseExactStringLiteral(expr);
  if (singleLit !== null) {
    const method = normalizeMethod(singleLit);
    return method ? [method] : [];
  }
  if (DOTTED_IDENT_RE.test(expr)) {
    const arr = scoped.stringArrays.get(expr);
    if (arr) {
      const normalized = arr.map(normalizeMethod);
      return normalized.every((m): m is string => m !== null) ? normalized : [];
    }
    const single = scoped.strings.get(expr);
    if (single !== undefined) {
      const method = normalizeMethod(single);
      return method ? [method] : [];
    }
    return [];
  }
  if (expr.startsWith('[')) {
    const closeBracket = findMatchingDelimiter(expr, 0, '[', ']');
    if (closeBracket !== expr.length - 1) return [];
    const rawItems = splitTopLevelItems(expr.slice(1, closeBracket));
    if (rawItems.length === 0) return [];
    const methods: string[] = [];
    for (const item of rawItems) {
      const lit = parseExactStringLiteral(item);
      if (lit !== null) {
        const method = normalizeMethod(lit);
        if (!method) return [];
        methods.push(method);
        continue;
      }
      const spreadMatch = /^\.\.\.([A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)+)$/.exec(
        item
      );
      if (spreadMatch?.[1]) {
        const arr = scoped.stringArrays.get(spreadMatch[1]);
        if (!arr || arr.length === 0) return [];
        for (const entry of arr) {
          const method = normalizeMethod(entry);
          if (!method) return [];
          methods.push(method);
        }
        continue;
      }
      if (DOTTED_IDENT_RE.test(item)) {
        const single = scoped.strings.get(item);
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

function extractFileRouteInfo(
  code: string,
  scopedConstants: ObjectLiteralConstants = {
    strings: new Map(),
    stringArrays: new Map(),
  }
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

  for (const match of code.matchAll(
    /\b([A-Za-z_$][A-Za-z0-9_$]*)\.(get|post|put|patch|delete|all)\(\s*([A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)+|`[^`]+`)\s*,/g
  )) {
    const receiver = match[1];
    const method = match[2]?.toUpperCase();
    const resolved = match[3] ? resolvePathExpression(match[3], objectStringConstants) : null;
    if (receiver && method && resolved) {
      addReceiverRoute(byReceiver, receiver, `${method} ${resolved}`);
    }
  }

  for (const match of code.matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]*)\.on\(\s*/g)) {
    const receiver = match[1];
    if (!receiver || match.index === undefined) continue;
    const openParen = match.index + match[0].indexOf('(');
    const closeParen = findMatchingDelimiter(code, openParen, '(', ')');
    if (closeParen === -1) continue;
    const [methodsArg, pathArg] = splitTopLevelItems(code.slice(openParen + 1, closeParen), 2);
    if (!methodsArg || !pathArg) continue;
    const methods = resolveMethodsExpression(methodsArg, scopedConstants);
    const resolvedPath = resolvePathExpression(pathArg, objectStringConstants);
    if (methods.length === 0 || !resolvedPath) continue;
    for (const method of methods) {
      addReceiverRoute(byReceiver, receiver, `${method} ${resolvedPath}`);
    }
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

  return { aliases, byReceiver, mounts };
}

function followBarrelReexport(
  filePath: string,
  symbolName: string,
  fileCodeMap: ReadonlyMap<string, string>
): RouterBinding {
  const code = fileCodeMap.get(filePath);
  if (!code) return { filePath, exportedName: symbolName };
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
      if (alias === symbolName && original) {
        const target = resolveLocalModule(filePath, spec);
        if (target) return { filePath: target, exportedName: original };
      }
    }
  }
  return { filePath, exportedName: symbolName };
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
  const fileInfoMap = new Map<string, FileRouteInfo>();
  const fileImportsMap = new Map<string, Map<string, RouterBinding>>();

  for (const entry of fs.readdirSync(srcRoot, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.(?:ts|tsx|js|mjs)$/.test(entry.name)) continue;
    if (/\.test\./.test(entry.name)) continue;
    const fullPath = path.join(entry.parentPath, entry.name);
    if (fullPath.split(path.sep).includes('__tests__')) continue;
    const stripped = stripJsComments(fs.readFileSync(fullPath, 'utf8'));
    fileCodeMap.set(fullPath, stripped);
    fileImportsMap.set(fullPath, parseRelativeImports(fullPath, stripped));
  }

  const fileObjectsMap = new Map<string, Map<string, ObjectLiteralConstants>>();
  for (const [fullPath, stripped] of fileCodeMap.entries()) {
    fileObjectsMap.set(fullPath, extractFileObjectConstants(stripped));
  }
  for (const [fullPath, stripped] of fileCodeMap.entries()) {
    const scopedConstants = buildScopedObjectConstants(
      fullPath,
      fileCodeMap,
      fileImportsMap,
      fileObjectsMap
    );
    fileInfoMap.set(fullPath, extractFileRouteInfo(stripped, scopedConstants));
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
});
