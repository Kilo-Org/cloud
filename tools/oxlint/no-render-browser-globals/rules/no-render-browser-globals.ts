import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode } from '@oxlint/plugins';

const BROWSER_GLOBALS = new Set([
  'window',
  'document',
  'navigator',
  'localStorage',
  'sessionStorage',
  'location',
  'history',
  'matchMedia',
]);

const SAFE_HOOKS = new Set(['useEffect', 'useLayoutEffect', 'useInsertionEffect', 'useCallback']);

const RENDER_HOOKS = new Set(['useMemo', 'useState', 'useReducer']);

// Array callbacks run synchronously while computing the rendered output.
const SYNCHRONOUS_CALLBACK_METHODS = new Set([
  'every',
  'filter',
  'find',
  'findIndex',
  'findLast',
  'findLastIndex',
  'flatMap',
  'forEach',
  'map',
  'reduce',
  'reduceRight',
  'some',
  'sort',
  'toSorted',
]);

type FunctionNode =
  | ESTree.FunctionDeclaration
  | ESTree.FunctionExpression
  | ESTree.ArrowFunctionExpression;

function unwrap(expression: ESTree.Expression): ESTree.Expression {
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
        current = (current as { expression: ESTree.Expression }).expression;
        continue;
      default:
        return current;
    }
  }
}

function isFunctionNode(node: ESTree.Node): node is FunctionNode {
  return (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
  );
}

function hasUseClientDirective(program: ESTree.Program): boolean {
  const first = program.body[0];
  if (first === undefined || first.type !== 'ExpressionStatement') return false;
  if ((first as ESTree.ExpressionStatement & { directive?: string }).directive === 'use client') {
    return true;
  }
  const expression = first.expression;
  return expression.type === 'Literal' && expression.value === 'use client';
}

type HookCallback = { name: string; argumentIndex: number };

function hookCallback(fn: FunctionNode): HookCallback | null {
  const parent = fn.parent;
  if (parent === null || parent === undefined || parent.type !== 'CallExpression') return null;
  const args = (parent as { arguments?: readonly ESTree.Node[] }).arguments;
  if (args === undefined) return null;
  const argumentIndex = args.indexOf(fn);
  if (argumentIndex === -1) return null;
  const callee = unwrap(parent.callee);
  let name: string | null = null;
  if (callee.type === 'Identifier') name = callee.name;
  else if (
    callee.type === 'MemberExpression' &&
    !callee.computed &&
    callee.property.type === 'Identifier'
  ) {
    name = callee.property.name;
  }
  return name === null ? null : { name, argumentIndex };
}

function isRenderHookCallback(hook: HookCallback): boolean {
  if (hook.name === 'useMemo' || hook.name === 'useState') return hook.argumentIndex === 0;
  if (hook.name === 'useReducer') return hook.argumentIndex === 2;
  return false;
}

function synchronousCallbackCall(fn: FunctionNode): ESTree.CallExpression | null {
  const parent = fn.parent;
  if (parent === null || parent === undefined || parent.type !== 'CallExpression') return null;
  const args = (parent as { arguments?: readonly ESTree.Node[] }).arguments;
  if (args === undefined || !args.includes(fn)) return null;
  const callee = unwrap(parent.callee);
  if (
    callee.type === 'MemberExpression' &&
    !callee.computed &&
    callee.property.type === 'Identifier' &&
    SYNCHRONOUS_CALLBACK_METHODS.has(callee.property.name)
  ) {
    return parent as ESTree.CallExpression;
  }
  return null;
}

function componentName(fn: FunctionNode): string | null {
  if (fn.type === 'FunctionDeclaration' || fn.type === 'FunctionExpression') {
    if (fn.id !== null && fn.id !== undefined && fn.id.type === 'Identifier') return fn.id.name;
  }
  const parent = fn.parent;
  if (parent === null || parent === undefined) return null;
  if (parent.type === 'VariableDeclarator' && parent.id.type === 'Identifier') {
    return parent.id.name;
  }
  return null;
}

function isComponentFunction(fn: FunctionNode): boolean {
  const name = componentName(fn);
  if (name !== null) return /^[A-Z]/.test(name);
  const parent = fn.parent;
  return parent !== null && parent !== undefined && parent.type === 'ExportDefaultDeclaration';
}

function isInRenderPath(node: ESTree.Node): boolean {
  let current: ESTree.Node = node;
  for (;;) {
    const parent = current.parent;
    if (parent === null || parent === undefined) return false;
    if (isFunctionNode(parent)) {
      const hook = hookCallback(parent);
      if (hook !== null && (SAFE_HOOKS.has(hook.name) || RENDER_HOOKS.has(hook.name))) {
        return !SAFE_HOOKS.has(hook.name) && isRenderHookCallback(hook);
      }
      const synchronousCall = synchronousCallbackCall(parent);
      if (synchronousCall !== null) {
        current = synchronousCall;
        continue;
      }
      return isComponentFunction(parent);
    }
    if (parent.type === 'Program') return false;
    current = parent;
  }
}

function isShadowedLocal(sourceCode: SourceCode, identifier: ESTree.IdentifierReference): boolean {
  let scope: Scope | null = sourceCode.getScope(identifier);
  while (scope !== null) {
    const variable = scope.set.get(identifier.name);
    if (variable !== undefined) return variable.defs.length > 0;
    scope = scope.upper;
  }
  return false;
}

function isTypeofOperand(node: ESTree.Node): boolean {
  const parent = node.parent;
  return (
    parent !== null &&
    parent !== undefined &&
    parent.type === 'UnaryExpression' &&
    parent.operator === 'typeof'
  );
}

function isNonReferencePosition(node: ESTree.Node): boolean {
  const parent = node.parent;
  if (parent === null || parent === undefined) return true;
  const record = parent as unknown as Record<string, unknown>;
  if (parent.type === 'MemberExpression') {
    return record.property === node && !(parent as ESTree.MemberExpression).computed;
  }
  if (parent.type === 'Property') {
    const property = parent as ESTree.Property;
    return property.key === node && !property.computed && !property.shorthand;
  }
  if (
    parent.type === 'MethodDefinition' ||
    parent.type === 'PropertyDefinition' ||
    parent.type === 'AccessorProperty'
  ) {
    return record.key === node && !(record.computed as boolean);
  }
  if (
    parent.type === 'LabeledStatement' ||
    parent.type === 'BreakStatement' ||
    parent.type === 'ContinueStatement' ||
    parent.type === 'ImportSpecifier' ||
    parent.type === 'ImportDefaultSpecifier' ||
    parent.type === 'ImportNamespaceSpecifier' ||
    parent.type === 'ExportSpecifier'
  ) {
    return true;
  }
  if (parent.type === 'AssignmentExpression') {
    return (parent as ESTree.AssignmentExpression).left === node;
  }
  if (parent.type === 'UpdateExpression') {
    return (parent as ESTree.UpdateExpression).argument === node;
  }
  return false;
}

/**
 * Disallow reading browser globals during render in `'use client'` components.
 * Render-time reads can differ between server rendering and client hydration;
 * move them into effects, event handlers, or non-render callbacks.
 */
export const noRenderBrowserGlobalsRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        "Disallow render-time reads of browser globals in client components marked with 'use client'.",
    },
    messages: {
      renderBrowserGlobal:
        'Do not read browser global `{{name}}` during render in a client component; move it into useEffect or an event handler so server and hydration output match.',
    },
  },
  createOnce(context) {
    let clientFile = false;

    return {
      Program(node) {
        clientFile = hasUseClientDirective(node);
      },
      Identifier(node) {
        if (!clientFile) return;
        const identifier = node as unknown as ESTree.IdentifierReference;
        if (!BROWSER_GLOBALS.has(identifier.name)) return;
        if (isNonReferencePosition(identifier)) return;
        if (isTypeofOperand(identifier)) return;
        if (isShadowedLocal(context.sourceCode, identifier)) return;
        if (!isInRenderPath(identifier)) return;
        context.report({
          node: identifier,
          messageId: 'renderBrowserGlobal',
          data: { name: identifier.name },
        });
      },
    };
  },
});
