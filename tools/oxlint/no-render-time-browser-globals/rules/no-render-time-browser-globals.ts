import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

const BROWSER_GLOBALS = new Set([
  'document',
  'localStorage',
  'navigator',
  'sessionStorage',
  'window',
]);

const ALLOWED_CALLBACK_HOOKS = new Set([
  'useCallback',
  'useEffect',
  'useInsertionEffect',
  'useLayoutEffect',
]);

const RENDER_CALLBACK_HOOKS = new Set(['useMemo', 'useState']);

const EVENT_HANDLER_PROP_PATTERN = /^on[A-Z]/u;

type FunctionNode =
  | ESTree.ArrowFunctionExpression
  | ESTree.FunctionDeclaration
  | ESTree.FunctionExpression;

type FunctionDisposition = 'allowed' | 'neutral' | 'render';

type CallbackRoles = {
  readonly allowed: ReadonlySet<string>;
  readonly render: ReadonlySet<string>;
};

type VisitorKeys = Readonly<Record<string, readonly string[]>>;

type ProgramWithDirectives = ESTree.Program & { readonly directives?: readonly unknown[] };

function isNode(value: unknown): value is ESTree.Node {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { readonly type?: unknown }).type === 'string'
  );
}

function forEachChild(
  node: ESTree.Node,
  visitorKeys: VisitorKeys,
  visit: (child: ESTree.Node) => void
): void {
  const record = node as unknown as Readonly<Record<string, unknown>>;
  for (const key of visitorKeys[node.type] ?? []) {
    const value = record[key];
    if (isNode(value)) {
      visit(value);
      continue;
    }
    if (!Array.isArray(value)) continue;
    for (const item of value) {
      if (isNode(item)) visit(item);
    }
  }
}

function walkAst(
  node: ESTree.Node,
  visitorKeys: VisitorKeys,
  visit: (node: ESTree.Node) => void
): void {
  visit(node);
  forEachChild(node, visitorKeys, child => walkAst(child, visitorKeys, visit));
}

function unwrapExpression(expression: ESTree.Expression): ESTree.Expression {
  let current = expression;
  for (;;) {
    switch (current.type) {
      case 'ParenthesizedExpression':
      case 'ChainExpression':
        current = current.expression;
        continue;
      case 'TSAsExpression':
      case 'TSTypeAssertion':
      case 'TSNonNullExpression':
      case 'TSSatisfiesExpression':
        current = (current as { readonly expression: ESTree.Expression }).expression;
        continue;
      default:
        return current;
    }
  }
}

function memberPropertyName(node: ESTree.MemberExpression): string | null {
  if (!node.computed) {
    return node.property.type === 'Identifier' ? node.property.name : null;
  }
  return node.property.type === 'Literal' && typeof node.property.value === 'string'
    ? node.property.value
    : null;
}

function isFunctionNode(node: ESTree.Node): node is FunctionNode {
  return (
    node.type === 'ArrowFunctionExpression' ||
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression'
  );
}

function isInTypePosition(node: ESTree.Node): boolean {
  let current: ESTree.Node = node;
  let parent: ESTree.Node | null | undefined = current.parent;
  while (parent !== null && parent !== undefined) {
    if (
      parent.type === 'TSAsExpression' ||
      parent.type === 'TSTypeAssertion' ||
      parent.type === 'TSSatisfiesExpression'
    ) {
      return (parent as { readonly expression?: ESTree.Node }).expression !== current;
    }
    if (
      parent.type === 'ParenthesizedExpression' ||
      parent.type === 'ChainExpression' ||
      parent.type === 'TSNonNullExpression'
    ) {
      current = parent;
      parent = parent.parent;
      continue;
    }
    return parent.type.startsWith('TS');
  }
  return false;
}

function isNonReferenceIdentifier(node: ESTree.Identifier | ESTree.IdentifierReference): boolean {
  if (isInTypePosition(node)) return true;
  const parent: ESTree.Node | null | undefined = node.parent;
  if (parent === null || parent === undefined) return false;
  switch (parent.type) {
    case 'VariableDeclarator':
      return parent.id === node;
    case 'Property': {
      const grandparent: ESTree.Node | null | undefined = parent.parent;
      if (grandparent?.type === 'ObjectPattern' || grandparent?.type === 'ArrayPattern') {
        return true;
      }
      if (parent.shorthand) {
        return parent.value !== node;
      }
      return parent.key === node && !parent.computed;
    }
    case 'RestElement':
      return parent.argument === node;
    case 'AssignmentPattern':
      return parent.left === node;
    case 'AssignmentExpression':
      return parent.left === node;
    case 'UpdateExpression':
      return parent.argument === node;
    case 'MemberExpression':
      return parent.property === node && !parent.computed;
    case 'ImportSpecifier':
    case 'ImportDefaultSpecifier':
    case 'ImportNamespaceSpecifier':
    case 'ExportSpecifier':
    case 'FunctionDeclaration':
    case 'FunctionExpression':
    case 'ArrowFunctionExpression':
    case 'ClassDeclaration':
    case 'ClassExpression':
    case 'MethodDefinition':
    case 'LabeledStatement':
    case 'BreakStatement':
    case 'ContinueStatement':
    case 'CatchClause':
      return true;
    case 'JSXAttribute':
      return parent.name === node;
    default:
      return false;
  }
}

function isTypeofOperand(node: ESTree.Identifier | ESTree.IdentifierReference): boolean {
  let current: ESTree.Node = node;
  let parent: ESTree.Node | null | undefined = node.parent;
  while (
    parent !== null &&
    parent !== undefined &&
    parent.type === 'ParenthesizedExpression' &&
    (parent as { readonly expression?: ESTree.Node }).expression === current
  ) {
    current = parent;
    parent = parent.parent;
  }
  return (
    parent?.type === 'UnaryExpression' &&
    parent.operator === 'typeof' &&
    parent.argument === current
  );
}

function programFor(node: ESTree.Node): ESTree.Program | null {
  let current: ESTree.Node = node;
  while (current.parent !== null && current.parent !== undefined) {
    current = current.parent;
  }
  return current.type === 'Program' ? current : null;
}

function directiveValue(directive: unknown): string | null {
  if (typeof directive === 'string') return directive;
  if (typeof directive !== 'object' || directive === null) return null;
  const record = directive as { readonly value?: unknown; readonly expression?: unknown };
  if (typeof record.value === 'string') return record.value;
  if (typeof record.expression === 'object' && record.expression !== null) {
    const expression = record.expression as { readonly value?: unknown };
    return typeof expression.value === 'string' ? expression.value : null;
  }
  return null;
}

function hasUseClientDirective(program: ESTree.Program): boolean {
  const first = program.body[0];
  if (first?.type === 'ExpressionStatement') {
    const expression = first.expression;
    if (expression.type === 'Literal' && expression.value === 'use client') return true;
  }
  const directives = (program as ProgramWithDirectives).directives;
  return (
    Array.isArray(directives) && directives.some(item => directiveValue(item) === 'use client')
  );
}

function resolveVariable(
  sourceCode: SourceCode,
  identifier: ESTree.IdentifierReference
): Variable | null {
  let scope: Scope | null = sourceCode.getScope(identifier);
  while (scope !== null) {
    const variable = scope.set.get(identifier.name);
    if (variable !== undefined) return variable;
    scope = scope.upper;
  }
  return null;
}

function isShadowedGlobal(sourceCode: SourceCode, identifier: ESTree.IdentifierReference): boolean {
  const variable = resolveVariable(sourceCode, identifier);
  return variable !== null && variable.defs.length > 0;
}

function calleeName(callee: ESTree.Expression): string | null {
  const target = unwrapExpression(callee);
  if (target.type === 'Identifier') return target.name;
  if (target.type === 'MemberExpression') return memberPropertyName(target);
  return null;
}

function jsxAttributeName(node: ESTree.JSXAttribute): string | null {
  return node.name.type === 'JSXIdentifier' ? node.name.name : null;
}

function declaredFunctionName(fn: FunctionNode): string | null {
  if (
    (fn.type === 'FunctionDeclaration' || fn.type === 'FunctionExpression') &&
    fn.id !== null &&
    fn.id !== undefined
  ) {
    return fn.id.name;
  }
  const parent: ESTree.Node | null | undefined = fn.parent;
  if (parent?.type === 'VariableDeclarator' && parent.id.type === 'Identifier') {
    return parent.id.name;
  }
  return null;
}

function isEventHandlerProperty(fn: FunctionNode): boolean {
  const parent: ESTree.Node | null | undefined = fn.parent;
  if (parent === null || parent === undefined) return false;
  if (parent.type !== 'Property' && parent.type !== 'MethodDefinition') return false;
  if (parent.value !== fn || parent.computed) return false;
  if (parent.key.type === 'Identifier') {
    return EVENT_HANDLER_PROP_PATTERN.test(parent.key.name);
  }
  if (parent.key.type === 'Literal' && typeof parent.key.value === 'string') {
    return EVENT_HANDLER_PROP_PATTERN.test(parent.key.value);
  }
  return false;
}

function collectReferenceNames(
  node: ESTree.Node | null | undefined,
  visitorKeys: VisitorKeys,
  names: Set<string>
): void {
  if (node === null || node === undefined) return;
  if (node.type === 'Identifier') {
    names.add(node.name);
    return;
  }
  if (node.type === 'JSXIdentifier') {
    names.add(node.name);
    return;
  }
  forEachChild(node, visitorKeys, child => collectReferenceNames(child, visitorKeys, names));
}

function collectCallbackRoles(program: ESTree.Program, sourceCode: SourceCode): CallbackRoles {
  const allowed = new Set<string>();
  const render = new Set<string>();
  const allowedFunctions: FunctionNode[] = [];
  walkAst(program, sourceCode.visitorKeys, node => {
    if (node.type === 'CallExpression') {
      const first = node.arguments[0];
      const hook = calleeName(node.callee);
      if (hook === null) return;
      if (ALLOWED_CALLBACK_HOOKS.has(hook)) {
        if (first !== undefined) {
          collectReferenceNames(first, sourceCode.visitorKeys, allowed);
        }
        return;
      }
      if (RENDER_CALLBACK_HOOKS.has(hook) && first?.type === 'Identifier') {
        render.add(first.name);
      }
      return;
    }
    if (node.type === 'JSXAttribute') {
      const name = jsxAttributeName(node);
      if (name === null || !EVENT_HANDLER_PROP_PATTERN.test(name)) return;
      collectReferenceNames(node.value, sourceCode.visitorKeys, allowed);
      return;
    }
    if (isFunctionNode(node)) {
      allowedFunctions.push(node);
    }
  });
  // Handler and callback functions can call helpers declared in the same
  // component (directly or through wrappers); those helpers are also not run
  // during render, so follow references to a fixed point.
  let changed = true;
  while (changed) {
    changed = false;
    for (const fn of allowedFunctions) {
      const name = declaredFunctionName(fn);
      if (name === null || !allowed.has(name)) continue;
      const before = allowed.size;
      collectReferenceNames(fn.body, sourceCode.visitorKeys, allowed);
      if (allowed.size !== before) changed = true;
    }
  }
  return { allowed, render };
}

function functionDisposition(fn: FunctionNode, roles: CallbackRoles): FunctionDisposition {
  if (fn.async) return 'allowed';
  const name = declaredFunctionName(fn);
  if (name !== null) {
    if (roles.allowed.has(name)) return 'allowed';
    if (roles.render.has(name)) return 'render';
  }
  const parent: ESTree.Node | null | undefined = fn.parent;
  if (parent?.type === 'CallExpression' && parent.arguments[0] === fn) {
    const hook = calleeName(parent.callee);
    if (hook !== null && ALLOWED_CALLBACK_HOOKS.has(hook)) return 'allowed';
    if (hook !== null && RENDER_CALLBACK_HOOKS.has(hook)) return 'render';
  }
  if (isEventHandlerProperty(fn)) return 'allowed';
  if (name !== null && /^[A-Z]/u.test(name)) return 'render';
  return 'neutral';
}

function isRenderTimeRead(
  node: ESTree.Identifier | ESTree.IdentifierReference,
  roles: CallbackRoles
): boolean {
  let current: ESTree.Node | null | undefined = node.parent;
  while (current !== null && current !== undefined && current.type !== 'Program') {
    if (current.type === 'JSXAttribute') {
      const name = jsxAttributeName(current);
      if (name !== null && EVENT_HANDLER_PROP_PATTERN.test(name)) return false;
    }
    if (isFunctionNode(current)) {
      const disposition = functionDisposition(current, roles);
      if (disposition === 'allowed') return false;
      if (disposition === 'render') return true;
    }
    current = current.parent;
  }
  return false;
}

/**
 * Disallow reading browser globals during render in client components so SSR
 * and the initial client render produce the same markup.
 */
export const noRenderTimeBrowserGlobalsRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow reading browser globals during render in client components; read them inside effects, event handlers, or callbacks so server and client renders match.',
    },
    messages: {
      renderTimeBrowserGlobal:
        'Avoid reading the browser global `{{name}}` during render in a client component; read it inside an effect, event handler, or callback so server and client renders agree.',
    },
  },
  createOnce(context) {
    const rolesByProgram = new WeakMap<ESTree.Program, CallbackRoles>();

    const callbackRoles = (program: ESTree.Program): CallbackRoles => {
      let roles = rolesByProgram.get(program);
      if (roles === undefined) {
        roles = collectCallbackRoles(program, context.sourceCode);
        rolesByProgram.set(program, roles);
      }
      return roles;
    };

    return {
      Identifier(node) {
        if (!BROWSER_GLOBALS.has(node.name)) return;
        if (isNonReferenceIdentifier(node) || isTypeofOperand(node)) return;
        const program = programFor(node);
        if (program === null || !hasUseClientDirective(program)) return;
        if (isShadowedGlobal(context.sourceCode, node as unknown as ESTree.IdentifierReference)) {
          return;
        }
        if (!isRenderTimeRead(node, callbackRoles(program))) return;
        context.report({
          node,
          messageId: 'renderTimeBrowserGlobal',
          data: { name: node.name },
        });
      },
    };
  },
});
