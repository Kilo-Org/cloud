import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { rootRouter } from './root-router';

import { privilegedGuardTiers } from '@kilocode/web-shared/lib/admin/privileged-inventory';

export const REPO_ROOT = path.resolve(__dirname, '../../../..');
export const APP_ROOT = path.join(REPO_ROOT, 'apps/web/src/app');

export const BROAD_WILDCARDS = new Set(['organizations.*', 'codeIndexing.*']);

export type ProcedureDef = {
  _def?: {
    type?: string;
    middlewares?: readonly unknown[];
    inputs?: readonly unknown[];
    resolver?: unknown;
  };
};

export type DiscoveredRoute = {
  file: string;
  route: string;
  methods: string[];
  explicitAdminGuard: boolean;
  organizationContext: boolean;
  /** Reaches the staff guard through a shared REST admission helper. */
  staffAdmission: boolean;
};

export const walkFilesCache = new Map<string, string[]>();
export function walkFiles(root: string): string[] {
  const cached = walkFilesCache.get(root);
  if (cached) return cached;
  const files = fs.readdirSync(root, { recursive: true, withFileTypes: true }).flatMap(entry => {
    const entryPath = path.join(entry.parentPath, entry.name);
    return entry.isDirectory() ? [] : [entryPath];
  });
  walkFilesCache.set(root, files);
  return files;
}

export const repoFileSources = new Map<string, string>();
export function readRepoFile(relativeFile: string): string {
  const cached = repoFileSources.get(relativeFile);
  if (cached !== undefined) return cached;
  const source = fs.readFileSync(path.join(REPO_ROOT, relativeFile), 'utf8');
  repoFileSources.set(relativeFile, source);
  return source;
}

export type AstNode = { type: string; start: number; end: number; [key: string]: unknown };
export type ParsedFile = { file: string; source: string; program: AstNode; nodes: AstNode[] };

/**
 * The repository's shared oxc syntax tree (`tools/lib/ast.mjs`, the parser
 * oxlint runs). It is an ES module. Jest hands tests a CommonJS-only copy of
 * `node:module` whose require cannot load it; `process.getBuiltinModule`
 * returns Node's own, whose require loads it synchronously (Node 24).
 */
export const { parseSourceFile, walk } = process
  .getBuiltinModule('node:module')
  .createRequire(__filename)(path.join(REPO_ROOT, 'tools/lib/ast.mjs')) as {
  parseSourceFile: (
    file: string,
    text: string
  ) => { program: AstNode; errors: readonly { message: string }[] };
  walk: (node: AstNode, visit: (node: AstNode) => void) => void;
};

/** Parses source (the file name picks TS or TSX) and lists every node, parents first. */
export function parseSource(file: string, source: string): ParsedFile {
  const { program, errors } = parseSourceFile(file, source);
  if (errors.length > 0) throw new Error(`${file}: cannot parse: ${errors[0]?.message}`);
  const nodes: AstNode[] = [];
  walk(program, node => nodes.push(node));
  return { file, source, program, nodes };
}

export const parsedRepoFiles = new Map<string, ParsedFile>();

export function parseRepoFile(relativeFile: string): ParsedFile {
  const cached = parsedRepoFiles.get(relativeFile);
  if (cached) return cached;
  const parsed = parseSource(relativeFile, readRepoFile(relativeFile));
  parsedRepoFiles.set(relativeFile, parsed);
  return parsed;
}

export function childNode(node: AstNode | null | undefined, key: string): AstNode | null {
  const value = node?.[key];
  return typeof value === 'object' && value !== null && 'type' in value ? (value as AstNode) : null;
}

export function childNodes(node: AstNode, key: string): AstNode[] {
  const value = node[key];
  return Array.isArray(value)
    ? value.filter(
        (item): item is AstNode => typeof item === 'object' && item !== null && 'type' in item
      )
    : [];
}

/** The name an identifier or a string literal carries. */
export function nodeName(node: AstNode | null): string | null {
  if (node?.type === 'Identifier') return typeof node.name === 'string' ? node.name : null;
  if (node?.type === 'Literal') return typeof node.value === 'string' ? node.value : null;
  return null;
}

export const EXPRESSION_WRAPPERS = new Set([
  'ParenthesizedExpression',
  'ChainExpression',
  'TSAsExpression',
  'TSSatisfiesExpression',
  'TSNonNullExpression',
]);

export function unwrap(node: AstNode | null): AstNode | null {
  let current = node;
  while (current && EXPRESSION_WRAPPERS.has(current.type))
    current = childNode(current, 'expression');
  return current;
}

export function within(inner: AstNode, outer: AstNode): boolean {
  return outer.start <= inner.start && inner.end <= outer.end;
}

/** `f` for `f(…)` and `obj.f(…)`; null for anything else. */
export function calleeName(call: AstNode | null): string | null {
  if (call?.type !== 'CallExpression') return null;
  const callee = unwrap(childNode(call, 'callee'));
  if (callee?.type === 'MemberExpression' && callee.computed !== true) {
    return nodeName(childNode(callee, 'property'));
  }
  return callee?.type === 'Identifier' ? nodeName(callee) : null;
}

export function callsOf(file: ParsedFile, name: string): AstNode[] {
  return file.nodes.filter(node => calleeName(node) === name);
}

export function isClientSource(relativeFile: string, source: string): boolean {
  return (
    source.includes('use client') &&
    childNodes(parseRepoFile(relativeFile).program, 'body').some(
      statement => statement.directive === 'use client'
    )
  );
}

export const ROLE_NAME = /^(?:is_admin|is(?:Kilo|Global|Platform|Staff)?Admin)$/;

/** Type annotations and declarations: a parameter named there exists only in a type. */
export const TYPE_POSITIONS = new Set([
  'TSTypeAnnotation',
  'TSTypeAliasDeclaration',
  'TSInterfaceDeclaration',
]);

/**
 * Staff role references: member and optional-chain reads (`user.is_admin`,
 * `token?.isAdmin`), bracket reads with a literal key, and destructuring
 * (`const { is_admin } = user`, `({ isGlobalAdmin }) =>`). Type positions,
 * object literal keys, strings and comments are not references.
 */
export function roleReferences(file: ParsedFile): AstNode[] {
  const typePositions = file.nodes.filter(node => TYPE_POSITIONS.has(node.type));
  const references: AstNode[] = [];
  for (const node of file.nodes) {
    if (node.type === 'MemberExpression') {
      const property = childNode(node, 'property');
      const literalKey =
        node.computed === true ? property?.type === 'Literal' : property?.type === 'Identifier';
      if (literalKey && ROLE_NAME.test(nodeName(property) ?? '')) references.push(node);
    } else if (node.type === 'ObjectPattern') {
      for (const property of childNodes(node, 'properties')) {
        if (
          property.type === 'Property' &&
          property.computed !== true &&
          ROLE_NAME.test(nodeName(childNode(property, 'key')) ?? '')
        ) {
          references.push(property);
        }
      }
    }
  }
  return references
    .filter(reference => !typePositions.some(position => within(reference, position)))
    .sort((left, right) => left.start - right.start);
}

export const SNIPPET_NODES = new Set([
  'VariableDeclarator',
  'Property',
  'ReturnStatement',
  'ExpressionStatement',
  'CallExpression',
  'ConditionalExpression',
  'JSXAttribute',
  'ObjectPattern',
]);

/**
 * The reviewed text of a reference: its smallest enclosing declarator,
 * property, statement, call, conditional, JSX attribute, destructuring
 * pattern or `if`/`while` condition, without whitespace or trailing commas.
 * Reformatting keeps the text; changing the code around the reference does not.
 */
export function referenceSnippet(file: ParsedFile, reference: AstNode): string {
  let anchor: { start: number; end: number; prefix: string } | null = null;
  for (const node of file.nodes) {
    const test =
      node.type === 'IfStatement' || node.type === 'WhileStatement'
        ? childNode(node, 'test')
        : null;
    const candidate = test ?? (SNIPPET_NODES.has(node.type) && node !== reference ? node : null);
    if (!candidate || !within(reference, candidate)) continue;
    if (!anchor || candidate.end - candidate.start < anchor.end - anchor.start) {
      anchor = {
        start: candidate.start,
        end: candidate.end,
        prefix: test ? (node.type === 'IfStatement' ? 'if' : 'while') : '',
      };
    }
  }
  const { start, end, prefix } = anchor ?? {
    start: reference.start,
    end: reference.end,
    prefix: '',
  };
  // Collapse whitespace, then drop it beside punctuation: only the space
  // between two words survives, which a formatter never removes.
  const text = file.source
    .slice(start, end)
    .replace(/\s+/g, ' ')
    .replace(/ ?([^\w$ ]) ?/g, '$1')
    .replace(/,(?=[)\]}])/g, '');
  return prefix ? `${prefix}(${text})` : text;
}

/** The innermost block statement around `node`, or the whole module. */
export function innermostBlock(file: ParsedFile, node: AstNode): AstNode {
  let block = file.program;
  for (const candidate of file.nodes) {
    if (
      candidate.type === 'BlockStatement' &&
      within(node, candidate) &&
      within(candidate, block)
    ) {
      block = candidate;
    }
  }
  return block;
}

/** Whether `scope` awaits (or returns) a call of `guard`. */
export function awaitsGuard(file: ParsedFile, scope: AstNode, guard: string): boolean {
  return file.nodes.some(
    node =>
      (node.type === 'AwaitExpression' || node.type === 'ReturnStatement') &&
      within(node, scope) &&
      calleeName(unwrap(childNode(node, 'argument'))) === guard
  );
}

/** Whether the reference is directly negated, as in `!ctx.user.is_admin` or `!user?.isAdmin`. */
export function isNegated(file: ParsedFile, reference: AstNode): boolean {
  return file.nodes.some(
    node =>
      node.type === 'UnaryExpression' &&
      node.operator === '!' &&
      unwrap(childNode(node, 'argument')) === reference
  );
}

export function functionNamed(file: ParsedFile, name: string): AstNode | null {
  return (
    file.nodes.find(
      node => node.type === 'FunctionDeclaration' && nodeName(childNode(node, 'id')) === name
    ) ?? null
  );
}

/**
 * Problems with the call sites of a predicate chain whose result grants staff
 * authority. Each call must sit in another predicate of the chain, have
 * `guard` awaited in its block, or share its block with an awaited or returned
 * call of a function in the same file whose body awaits `guard`.
 */
export function predicateCallProblems(
  files: readonly string[],
  via: readonly string[],
  guard: string
): string[] {
  const problems: string[] = [];
  for (const name of via) {
    const callers = filesCalling(files, name);
    if (callers.length === 0) problems.push(`${name} has no caller`);
    for (const caller of callers) {
      const file = parseRepoFile(caller);
      for (const call of callsOf(file, name)) {
        const inChain = via.some(other => {
          const predicate = functionNamed(file, other);
          return predicate !== null && within(call, predicate);
        });
        if (inChain) continue;
        const block = innermostBlock(file, call);
        if (awaitsGuard(file, block, guard)) continue;
        const delegated = file.nodes.some(node => {
          if (node.type !== 'AwaitExpression' && node.type !== 'ReturnStatement') return false;
          const target = calleeName(unwrap(childNode(node, 'argument')));
          const body = childNode(target === null ? null : functionNamed(file, target), 'body');
          return within(node, block) && body !== null && awaitsGuard(file, body, guard);
        });
        if (!delegated) problems.push(`${caller}: ${name}(…) without an awaited ${guard}`);
      }
    }
  }
  return problems;
}

/** The repository file an import specifier names, or null for a package import. */
export function importedFile(importer: string, specifier: string): string | null {
  let base: string | null = null;
  if (specifier.startsWith('@kilocode/web-shared/')) {
    base = path.join('packages/web-shared/src', specifier.slice('@kilocode/web-shared/'.length));
  } else if (specifier.startsWith('@/') && importer.startsWith('apps/web/')) {
    base = path.join('apps/web/src', specifier.slice(2));
  } else if (specifier.startsWith('.')) {
    base = path.join(path.dirname(importer), specifier);
  }
  if (base === null) return null;
  const candidates = [`${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')];
  return candidates.find(candidate => fs.existsSync(path.join(REPO_ROOT, candidate))) ?? null;
}

/** Whether `file` imports `name` under its own name from the module `from`. */
export function importsFrom(
  file: ParsedFile,
  importer: string,
  name: string,
  from: string
): boolean {
  return file.nodes.some(
    node =>
      node.type === 'ImportDeclaration' &&
      importedFile(importer, String(childNode(node, 'source')?.value ?? '')) === from &&
      childNodes(node, 'specifiers').some(
        specifier =>
          specifier.type === 'ImportSpecifier' &&
          nodeName(childNode(specifier, 'imported')) === name &&
          nodeName(childNode(specifier, 'local')) === name
      )
  );
}

/**
 * Whether the function `name` declared in `file` awaits `guard` itself or
 * through same-file functions it awaits or returns.
 */
export function reachesGuard(
  file: ParsedFile,
  name: string,
  guard: string,
  seen = new Set<string>()
): boolean {
  const body = childNode(functionNamed(file, name), 'body');
  if (body === null || seen.has(name)) return false;
  seen.add(name);
  if (awaitsGuard(file, body, guard)) return true;
  return file.nodes.some(node => {
    if (
      (node.type !== 'AwaitExpression' && node.type !== 'ReturnStatement') ||
      !within(node, body)
    ) {
      return false;
    }
    const callee = calleeName(unwrap(childNode(node, 'argument')));
    return callee !== null && reachesGuard(file, callee, guard, seen);
  });
}

/** The smallest `if` condition holding the read, or its block outside one. */
export function grantScope(file: ParsedFile, read: AstNode): AstNode {
  const conditions = file.nodes
    .map(node => (node.type === 'IfStatement' ? childNode(node, 'test') : null))
    .filter((test): test is AstNode => test !== null && within(read, test))
    .sort((left, right) => left.end - left.start - (right.end - right.start));
  return conditions[0] ?? innermostBlock(file, read);
}

/**
 * Problems with a grant that reaches its guard through an imported helper:
 * the read's own condition must await the helper, the file must import it
 * from the reviewed module, and the helper must reach the guard there. Another
 * await of the same helper elsewhere in the block does not count.
 */
export function throughProblems(
  site: string,
  file: ParsedFile,
  read: AstNode,
  through: { call: string; file: string },
  guard: string
): string[] {
  const problems: string[] = [];
  if (!awaitsGuard(file, grantScope(file, read), through.call)) {
    problems.push(`grants without an awaited ${through.call} in its condition`);
  }
  if (!importsFrom(file, site, through.call, through.file)) {
    problems.push(`does not import ${through.call} from ${through.file}`);
  }
  if (!reachesGuard(parseRepoFile(through.file), through.call, guard)) {
    problems.push(`${through.call} never awaits ${guard}`);
  }
  return problems;
}

/**
 * Server-side source files: every non-test `.ts`/`.tsx` module of the web
 * app, the shared web package, the AI gateway and the Workers that consume
 * the role claim, except client modules. `apps/web/src/scripts` holds
 * operator scripts, which never serve a request.
 */
export let serverSourceFilesCache: string[] | undefined;
export function serverSourceFiles(): string[] {
  if (serverSourceFilesCache) return serverSourceFilesCache;
  const files = [
    'apps/web/src',
    'packages/web-shared/src',
    'apps/ai-gateway/src',
    'services/kilo-mcp/src',
    'packages/worker-utils/src',
  ]
    .flatMap(root => walkFiles(path.join(REPO_ROOT, root)))
    .map(file => path.relative(REPO_ROOT, file))
    .filter(
      file =>
        /\.tsx?$/.test(file) &&
        !/\.test\.tsx?$/.test(file) &&
        !file.startsWith('apps/web/src/scripts/') &&
        !file.startsWith('apps/web/src/tests/') &&
        !file.startsWith('packages/web-shared/src/tests/') &&
        !isClientSource(file, readRepoFile(file))
    )
    .sort();
  serverSourceFilesCache = files;
  return files;
}

export const ROLE_TEXT = /is_admin|is(?:Kilo|Global|Platform|Staff)?Admin/;

export function roleReadsIn(relativeFile: string): { file: ParsedFile; reads: AstNode[] } | null {
  if (!ROLE_TEXT.test(readRepoFile(relativeFile))) return null;
  const file = parseRepoFile(relativeFile);
  return { file, reads: roleReferences(file) };
}

/** Server files that call `identifier(…)`. */
export function filesCalling(files: readonly string[], identifier: string): string[] {
  return files.filter(
    file =>
      readRepoFile(file).includes(identifier) && callsOf(parseRepoFile(file), identifier).length > 0
  );
}

export function defaultExportBody(file: ParsedFile): AstNode | null {
  const exported = file.nodes.find(node => node.type === 'ExportDefaultDeclaration');
  const declaration = childNode(exported, 'declaration');
  return declaration?.type === 'FunctionDeclaration' ? childNode(declaration, 'body') : null;
}

/** `await params` and `await searchParams` read the route, not data. */
export function isRouteParamsAwait(node: AstNode): boolean {
  const argument = unwrap(childNode(node, 'argument'));
  const name =
    argument?.type === 'MemberExpression' && nodeName(childNode(argument, 'object')) === 'props'
      ? nodeName(childNode(argument, 'property'))
      : nodeName(argument);
  return name === 'params' || name === 'searchParams';
}

/** Whether the call's first argument is an object literal with `key: true`. */
export function hasTrueOption(call: AstNode | null, key: string): boolean {
  const options = unwrap(
    call?.type === 'CallExpression' ? (childNodes(call, 'arguments')[0] ?? null) : null
  );
  return (
    options?.type === 'ObjectExpression' &&
    childNodes(options, 'properties').some(
      property =>
        nodeName(childNode(property, 'key')) === key && childNode(property, 'value')?.value === true
    )
  );
}

/**
 * Null when the page's default export awaits the admin page guard before any
 * other await and returns early unless the guard admitted a user; otherwise
 * why not. Layout and page server code run concurrently, so a page that reads
 * data must guard itself even under the admin layout.
 */
export function adminPageGuardProblem(file: ParsedFile): string | null {
  const body = defaultExportBody(file);
  if (!body) return 'no default export function';
  const first = file.nodes.find(
    node => node.type === 'AwaitExpression' && within(node, body) && !isRouteParamsAwait(node)
  );
  if (!first) return 'no admin page guard';
  const call = unwrap(childNode(first, 'argument'));
  const guard = calleeName(call);
  if (
    guard !== 'requireAdminPage' &&
    guard !== 'getAdminServerComponentAuth' &&
    guard !== 'getUserFromAuth'
  ) {
    return 'the first awaited call is not the admin page guard';
  }
  if (guard === 'getUserFromAuth' && !hasTrueOption(call, 'adminOnly')) {
    return 'getUserFromAuth without adminOnly: true';
  }
  const statements = childNodes(body, 'body');
  const index = statements.findIndex(statement => within(first, statement));
  const declarator = childNodes(statements[index] ?? body, 'declarations')[0];
  const bound =
    declarator && unwrap(childNode(declarator, 'init')) === first
      ? nodeName(childNode(declarator, 'id'))
      : null;
  if (!bound) return 'the guard result is not bound';
  const next = statements[index + 1];
  const test = next?.type === 'IfStatement' ? unwrap(childNode(next, 'test')) : null;
  const checked =
    test?.type === 'UnaryExpression' && test.operator === '!'
      ? unwrap(childNode(test, 'argument'))
      : null;
  if (
    checked?.type !== 'MemberExpression' ||
    nodeName(childNode(checked, 'object')) !== bound ||
    nodeName(childNode(checked, 'property')) !== 'user'
  ) {
    return 'the next statement does not refuse when the guard admitted no user';
  }
  const consequent = childNode(next, 'consequent');
  return consequent &&
    file.nodes.some(node => node.type === 'ReturnStatement' && within(node, consequent))
    ? null
    : 'the refusal branch does not return';
}

/** Modules whose import gives a server component database, request or provider access. */
export const DATA_CAPABLE_PACKAGES =
  /^(?:@kilocode\/db(?:\/|$)|drizzle-orm(?:\/|$)|postgres$|pg$|next\/headers$|server-only$|@trpc\/server(?:\/|$)|stripe$|@workos-inc\/)/;

export function resolveLocalModule(
  fromFile: string,
  specifier: string
): string | null | 'external' {
  let base: string;
  if (specifier.startsWith('.')) base = path.resolve(path.dirname(fromFile), specifier);
  else if (specifier.startsWith('@/'))
    base = path.join(REPO_ROOT, 'apps/web/src', specifier.slice(2));
  else if (specifier.startsWith('@kilocode/web-shared/')) {
    base = path.join(
      REPO_ROOT,
      'packages/web-shared/src',
      specifier.slice('@kilocode/web-shared/'.length)
    );
  } else return 'external';
  for (const candidate of [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}/index.ts`,
    `${base}/index.tsx`,
  ]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  return null;
}

/** Runtime module specifiers: imports and re-exports that are not type-only, and `import()`. */
export function runtimeModuleSpecifiers(file: ParsedFile): string[] {
  return file.nodes.flatMap(node => {
    if (node.type === 'ImportDeclaration') {
      const named = childNodes(node, 'specifiers');
      const typeOnly =
        node.importKind === 'type' ||
        (named.length > 0 && named.every(item => item.importKind === 'type'));
      return typeOnly ? [] : [nodeName(childNode(node, 'source')) ?? ''];
    }
    const reexport =
      (node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') &&
      node.exportKind !== 'type';
    const source =
      reexport || node.type === 'ImportExpression' ? nodeName(childNode(node, 'source')) : null;
    return source === null ? [] : [source];
  });
}

/**
 * Null when nothing a server module imports, followed through local modules
 * up to the first client module, can read the database, the request or a
 * provider; otherwise the first import that can. A client module is a
 * boundary: it reaches data only through guarded tRPC or `/admin/api` calls.
 */
export function dataCapableImport(file: string, seen = new Set<string>()): string | null {
  const relativeFile = path.relative(REPO_ROOT, file);
  for (const specifier of runtimeModuleSpecifiers(parseRepoFile(relativeFile))) {
    const resolved = resolveLocalModule(file, specifier);
    if (resolved === 'external') {
      if (DATA_CAPABLE_PACKAGES.test(specifier)) return `${relativeFile} imports ${specifier}`;
      continue;
    }
    if (resolved === null) {
      if (/\.(?:css|svg|png|jpe?g|json)$/.test(specifier)) continue;
      return `${relativeFile} imports unresolved ${specifier}`;
    }
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    const resolvedRelative = path.relative(REPO_ROOT, resolved);
    if (isClientSource(resolvedRelative, readRepoFile(resolvedRelative))) continue;
    const nested = dataCapableImport(resolved, seen);
    if (nested) return nested;
  }
  return null;
}

export const ROUTE_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];

/** `caller.admin.users.list` for a member chain rooted at an identifier; null otherwise. */
export function memberPath(node: AstNode | null): string | null {
  if (node?.type === 'Identifier') return nodeName(node);
  if (node?.type !== 'MemberExpression' || node.computed === true) return null;
  const object = memberPath(unwrap(childNode(node, 'object')));
  const property = nodeName(childNode(node, 'property'));
  return object === null || property === null ? null : `${object}.${property}`;
}

/**
 * The handler `auditedAdminRoute(spec, handler)` wraps, when it is written
 * inline. The wrapper only records the outcome, so the handler must carry the
 * guard itself; any other initializer (another wrapper, a handler reference)
 * cannot be checked and yields null.
 */
export function auditedAdminRouteHandler(init: AstNode | null): AstNode | null {
  const call = unwrap(init);
  if (call?.type !== 'CallExpression') return null;
  const callee = unwrap(childNode(call, 'callee'));
  if (callee?.type !== 'Identifier' || nodeName(callee) !== 'auditedAdminRoute') return null;
  const handler = unwrap(childNodes(call, 'arguments')[1] ?? null);
  return handler?.type === 'ArrowFunctionExpression' || handler?.type === 'FunctionExpression'
    ? handler
    : null;
}

/**
 * Each exported route method with the function it runs: a function
 * declaration or an inline `auditedAdminRoute` handler; null for an export
 * whose function cannot be checked.
 */
export function exportedRouteHandlers(
  file: ParsedFile
): { method: string; handler: AstNode | null; init: AstNode | null }[] {
  return childNodes(file.program, 'body').flatMap(statement => {
    if (statement.type !== 'ExportNamedDeclaration') return [];
    const declaration = childNode(statement, 'declaration');
    const exported: { name: string | null; handler: AstNode | null; init: AstNode | null }[] =
      declaration?.type === 'FunctionDeclaration'
        ? childNode(declaration, 'body') === null
          ? []
          : [{ name: nodeName(childNode(declaration, 'id')), handler: declaration, init: null }]
        : declaration?.type === 'VariableDeclaration'
          ? childNodes(declaration, 'declarations').map(item => ({
              name: nodeName(childNode(item, 'id')),
              handler: auditedAdminRouteHandler(childNode(item, 'init')),
              init: childNode(item, 'init'),
            }))
          : childNodes(statement, 'specifiers').map(item => ({
              name: nodeName(childNode(item, 'exported')),
              handler: null,
              init: null,
            }));
    return exported.flatMap(({ name, handler, init }) =>
      name !== null && ROUTE_METHODS.includes(name) ? [{ method: name, handler, init }] : []
    );
  });
}

function adminGuardProblem(file: ParsedFile, body: AstNode): string | null {
  const guard = file.nodes.find(
    node =>
      node.type === 'AwaitExpression' &&
      within(node, body) &&
      calleeName(unwrap(childNode(node, 'argument'))) === 'getUserFromAuth'
  );
  if (!guard) return 'no admin guard';
  const returnsRefusal = file.nodes.some(node => {
    const argument = unwrap(childNode(node, 'argument'));
    const name =
      argument?.type === 'MemberExpression'
        ? nodeName(childNode(argument, 'property'))
        : nodeName(argument);
    return (
      node.type === 'ReturnStatement' &&
      within(node, body) &&
      node.start > guard.end &&
      name === 'authFailedResponse'
    );
  });
  if (!hasTrueOption(unwrap(childNode(guard, 'argument')), 'adminOnly')) {
    return 'getUserFromAuth without adminOnly: true';
  }
  if (!returnsRefusal) return 'authFailedResponse is not returned';
  return null;
}

/**
 * When `localName` is imported from a repository module and names a function
 * that carries the admin guard, null if that factory guards the request,
 * otherwise why not; undefined when `localName` is not an imported binding.
 */
export function importedRouteFactoryGuardProblem(
  importer: string,
  localName: string
): string | null | undefined {
  if (!fs.existsSync(path.join(REPO_ROOT, importer))) return undefined;
  for (const statement of childNodes(parseRepoFile(importer).program, 'body')) {
    if (statement.type !== 'ImportDeclaration') continue;
    const specifier = childNodes(statement, 'specifiers').find(
      item => item.type === 'ImportSpecifier' && nodeName(childNode(item, 'local')) === localName
    );
    const from = importedFile(importer, String(childNode(statement, 'source')?.value ?? ''));
    if (!specifier || from === null) continue;
    const imported = nodeName(childNode(specifier, 'imported')) ?? '';
    const helper = parseRepoFile(from);
    const body = childNode(functionNamed(helper, imported), 'body');
    if (body === null) return `imported factory ${imported} has no body`;
    return adminGuardProblem(helper, body);
  }
  return undefined;
}

/**
 * Problems with the guard of each exported method of an `/admin/api` route,
 * declared as a function or as an inline `auditedAdminRoute` handler: the
 * handler awaits `getUserFromAuth({ adminOnly: true })` and later returns its
 * `authFailedResponse`, or only forwards to admin-guarded tRPC procedures.
 * `adminTrpcPaths` lists the mounted procedures carrying the admin guard.
 */
export function adminApiHandlerProblems(
  file: ParsedFile,
  adminTrpcPaths: ReadonlySet<string>
): string[] {
  const problems: string[] = [];
  for (const { method, handler, init } of exportedRouteHandlers(file)) {
    const body = childNode(handler, 'body');
    if (body === null) {
      const callee = unwrap(childNode(unwrap(init), 'callee'));
      const local = callee?.type === 'Identifier' ? nodeName(callee) : null;
      const factoryProblem =
        local === null ? undefined : importedRouteFactoryGuardProblem(file.file, local);
      if (factoryProblem === null) continue;
      problems.push(
        `${method}: ${
          factoryProblem ?? 'not a function declaration or an auditedAdminRoute handler'
        }`
      );
      continue;
    }
    const guard = file.nodes.find(
      node =>
        node.type === 'AwaitExpression' &&
        within(node, body) &&
        calleeName(unwrap(childNode(node, 'argument'))) === 'getUserFromAuth'
    );
    if (guard) {
      const problem = adminGuardProblem(file, body);
      if (problem !== null) problems.push(`${method}: ${problem}`);
      continue;
    }
    const calls = file.nodes.filter(node => node.type === 'CallExpression' && within(node, body));
    const forwarded = calls.flatMap(call => {
      const callee = memberPath(unwrap(childNode(call, 'callee')));
      return callee?.startsWith('caller.') ? [callee.slice('caller.'.length)] : [];
    });
    if (!calls.some(call => calleeName(call) === 'handleTRPCRequest') || forwarded.length === 0) {
      problems.push(`${method}: no admin guard`);
      continue;
    }
    for (const procedurePath of forwarded) {
      if (!adminTrpcPaths.has(procedurePath))
        problems.push(`${method}: forwards to ${procedurePath}`);
    }
  }
  return problems;
}

export function routePathFromAppFile(file: string): string {
  const relative = path.relative(APP_ROOT, file);
  const segments = relative.split(path.sep);
  segments.pop();
  const withoutGroups = segments.filter(segment => !/^\(.+\)$/.test(segment));
  return `/${withoutGroups.join('/')}`;
}

export function exportedMethods(source: string): string[] {
  const methods = new Set<string>();
  const exportLines = source.split('\n').filter(line => line.trimStart().startsWith('export '));
  for (const line of exportLines) {
    for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']) {
      if (new RegExp(`\\b${method}\\b`).test(line)) methods.add(method);
    }
  }
  return [...methods];
}

export function accessKindsFor(methods: string[]): ('read' | 'write')[] {
  return methods.length === 0
    ? ['read', 'write']
    : [
        ...new Set(
          methods.map(method => (method === 'GET' || method === 'HEAD' ? 'read' : 'write'))
        ),
      ];
}

export let restRoutesCache: DiscoveredRoute[] | undefined;
export function discoverRESTRoutes(): DiscoveredRoute[] {
  if (restRoutesCache) return restRoutesCache;
  const routes = walkFiles(APP_ROOT)
    .filter(file => path.basename(file) === 'route.ts')
    .map(file => {
      const source = fs.readFileSync(file, 'utf8');
      return {
        file,
        route: routePathFromAppFile(file),
        methods: exportedMethods(source),
        explicitAdminGuard: source.includes('adminOnly: true'),
        organizationContext:
          source.includes('getAuthorizedOrgContext(') ||
          source.includes('getAuthorizedOrgContextOrSupport(') ||
          source.includes('ensureOrganizationAccess(') ||
          source.includes('ensureMemberOrganizationAccess(') ||
          source.includes('enforceGoogleOAuthOrganizationAccess(') ||
          source.includes('ensureOrganizationAccessAndFetchOrg('),
        staffAdmission:
          source.includes('getCodeIndexOrganizationId(') ||
          source.includes('requireStaffAuthorityForRequest(') ||
          source.includes('organizationRestAccessContext('),
      };
    });
  restRoutesCache = routes;
  return routes;
}

export function isPrivilegedRoute(discovered: DiscoveredRoute): boolean {
  return (
    discovered.route.startsWith('/admin/') ||
    discovered.explicitAdminGuard ||
    discovered.organizationContext ||
    discovered.staffAdmission
  );
}

export const ROUTE_SEGMENT_FILE = /^(?:page|layout|template|default|not-found|loading)\.tsx$/;

/** Every server-rendered page or layout under `/admin` or `/organizations`, guarded or not. */
export let serverComponentsCache: { file: string; route: string }[] | undefined;
export function discoverServerComponents(): { file: string; route: string }[] {
  if (serverComponentsCache) return serverComponentsCache;
  const components = walkFiles(APP_ROOT)
    .filter(file => ROUTE_SEGMENT_FILE.test(path.basename(file)))
    .map(file => ({ file, route: routePathFromAppFile(file) }))
    .filter(
      ({ file, route }) =>
        (route === '/admin' ||
          route.startsWith('/admin/') ||
          route === '/organizations' ||
          route.startsWith('/organizations/')) &&
        !isClientSource(path.relative(REPO_ROOT, file), fs.readFileSync(file, 'utf8'))
    );
  serverComponentsCache = components;
  return components;
}

export const ELEVATED_WRITE_REACHABILITY_TOOL = path.join(
  REPO_ROOT,
  'tools/admin-audit/elevated-write-reachability.mjs'
);

/**
 * For each route handler, the actions it can record through
 * runElevatedOrganizationWrite, following its imports and its `import()`
 * loads into other modules. The tool runs in its own Node process because its
 * parser, oxc-parser, is an ES module this CommonJS suite cannot load.
 */
export function elevatedWriteActionsReachableFrom(
  handlers: readonly { file: string; method: string }[]
): string[][] {
  const output = execFileSync(
    process.execPath,
    [
      ELEVATED_WRITE_REACHABILITY_TOOL,
      ...handlers.flatMap(handler => [handler.file, handler.method]),
    ],
    { encoding: 'utf8' }
  );
  const reached: string[][] = JSON.parse(output);
  return reached;
}

export const procedures = rootRouter._def.procedures as Record<string, ProcedureDef>;
export const discoveredProcedures = Object.entries(procedures).map(([procedurePath, def]) => ({
  path: procedurePath,
  type: def?._def?.type ?? 'query',
  tiers: privilegedGuardTiers(def?._def?.middlewares ?? []),
  def,
}));
export const adminProcedures = discoveredProcedures.filter(procedure =>
  procedure.path.startsWith('admin.')
);
export const privilegedProcedures = discoveredProcedures.filter(
  procedure => procedure.tiers.length > 0 || procedure.path.startsWith('admin.')
);

export function multisetDifference(left: readonly string[], right: readonly string[]): string[] {
  const remaining = [...right];
  return left.filter(item => {
    const index = remaining.indexOf(item);
    if (index === -1) return true;
    remaining.splice(index, 1);
    return false;
  });
}
