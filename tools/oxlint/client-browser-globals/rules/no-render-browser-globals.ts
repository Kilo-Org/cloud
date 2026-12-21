import { defineRule } from '@oxlint/plugins';

import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

type FunctionNode =
  | ESTree.ArrowFunctionExpression
  | ESTree.FunctionDeclaration
  | ESTree.FunctionExpression;

const browserGlobals = new Set([
  'window',
  'document',
  'localStorage',
  'sessionStorage',
  'navigator',
  'matchMedia',
]);

const synchronousRenderHooks = new Set(['useMemo', 'useState']);

const synchronousIterationMethods = new Set([
  'map',
  'flatMap',
  'filter',
  'forEach',
  'reduce',
  'reduceRight',
  'some',
  'every',
  'find',
  'findIndex',
  'findLast',
  'findLastIndex',
  'sort',
  'toSorted',
]);

function isFunctionNode(node: ESTree.Node): node is FunctionNode {
  return (
    node.type === 'ArrowFunctionExpression' ||
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression'
  );
}

function bindingName(node: ESTree.Node): string | null {
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'AssignmentExpression' && node.left.type === 'Identifier') {
    return node.left.name;
  }
  if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier') {
    return node.id.name;
  }
  return null;
}

function functionName(node: FunctionNode): string | null {
  if (node.type !== 'ArrowFunctionExpression' && node.id?.type === 'Identifier') {
    return node.id.name;
  }
  const parent = node.parent;
  if (parent === null) return null;
  return bindingName(parent);
}

function isRenderFunction(node: FunctionNode): boolean {
  const name = functionName(node);
  return name !== null && (/^[A-Z]/.test(name) || /^use[A-Z]/.test(name));
}

function memberPropertyName(node: ESTree.MemberExpression): string | null {
  if (!node.computed && node.property.type === 'Identifier') return node.property.name;
  if (
    node.computed &&
    node.property.type === 'Literal' &&
    typeof node.property.value === 'string'
  ) {
    return node.property.value;
  }
  return null;
}

function calleeName(node: ESTree.CallExpression): string | null {
  const callee = node.callee;
  if (callee.type === 'Identifier') return callee.name;
  if (callee.type === 'MemberExpression') return memberPropertyName(callee);
  return null;
}

function isSynchronousRenderCallback(node: FunctionNode): boolean {
  const parent = node.parent;
  if (parent === null) return false;
  if (parent.type === 'CallExpression' && parent.callee === node) return true;
  if (parent.type !== 'CallExpression' || !parent.arguments.includes(node)) return false;
  const name = calleeName(parent);
  if (name === null) return false;
  return synchronousRenderHooks.has(name) || synchronousIterationMethods.has(name);
}

function isInsideRenderPath(node: ESTree.IdentifierReference): boolean {
  let current: ESTree.Node | null = node.parent;
  while (current !== null) {
    if (isFunctionNode(current)) {
      if (isRenderFunction(current)) return true;
      if (!isSynchronousRenderCallback(current)) return false;
    }
    current = current.parent;
  }
  return false;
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

function isGlobalReference(sourceCode: SourceCode, node: ESTree.IdentifierReference): boolean {
  if (sourceCode.isGlobalReference(node)) return true;
  const variable = resolveVariable(sourceCode, node);
  return variable === null || variable.defs.length === 0;
}

function isBrowserGlobalRead(node: ESTree.IdentifierReference): boolean {
  const parent = node.parent;
  if (parent === null) return false;
  if (parent.type === 'MemberExpression' && parent.object === node) return true;
  if (parent.type === 'CallExpression' && parent.callee === node) return true;
  return false;
}

/** Disallow reading browser globals during React component and custom-hook render paths. */
export const noRenderBrowserGlobalsRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow browser-global member reads and calls while rendering React components or custom hooks.',
    },
    messages: {
      renderBrowserGlobal:
        'Do not read browser globals during render. Move this access into an effect or event handler, or use an SSR-safe hook.',
    },
  },
  createOnce(context) {
    return {
      Identifier(node) {
        if (!browserGlobals.has(node.name)) return;
        if (!isBrowserGlobalRead(node)) return;
        if (!isGlobalReference(context.sourceCode, node)) return;
        if (!isInsideRenderPath(node)) return;
        context.report({ node, messageId: 'renderBrowserGlobal' });
      },
    };
  },
});
