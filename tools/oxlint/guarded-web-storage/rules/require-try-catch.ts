import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

const STORAGE_GLOBALS = new Set(['localStorage', 'sessionStorage']);
const STORAGE_METHODS = new Set(['getItem', 'setItem', 'removeItem', 'clear', 'key']);
const GLOBAL_ALIASES = new Set(['window', 'globalThis', 'self']);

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

function memberPropertyName(member: ESTree.MemberExpression): string | null {
  if (!member.computed) {
    return member.property.type === 'Identifier' ? member.property.name : null;
  }
  return member.property.type === 'Literal' && typeof member.property.value === 'string'
    ? member.property.value
    : null;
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

function isGlobalIdentifier(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  name: string
): boolean {
  const target = unwrap(expression);
  if (target.type !== 'Identifier' || target.name !== name) return false;
  if (sourceCode.isGlobalReference(target as unknown as ESTree.IdentifierReference)) return true;
  const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
  return variable === null || variable.defs.length === 0;
}

function isGlobalStorageReference(sourceCode: SourceCode, expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    return STORAGE_GLOBALS.has(target.name) && isGlobalIdentifier(sourceCode, target, target.name);
  }
  if (target.type !== 'MemberExpression') return false;
  const property = memberPropertyName(target);
  if (property === null || !STORAGE_GLOBALS.has(property)) return false;
  const object = unwrap(target.object as ESTree.Expression);
  return (
    object.type === 'Identifier' &&
    GLOBAL_ALIASES.has(object.name) &&
    isGlobalIdentifier(sourceCode, object, object.name)
  );
}

function isGlobalStorageMethodCall(sourceCode: SourceCode, call: ESTree.CallExpression): boolean {
  const callee = unwrap(call.callee);
  if (callee.type !== 'MemberExpression') return false;
  const method = memberPropertyName(callee);
  if (method === null || !STORAGE_METHODS.has(method)) return false;
  return isGlobalStorageReference(sourceCode, callee.object as ESTree.Expression);
}

function isFunctionNode(node: ESTree.Node): boolean {
  return (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
  );
}

function isGuardedByTryCatch(node: ESTree.Node): boolean {
  let child: ESTree.Node = node;
  let current = node.parent;
  while (current != null) {
    if (isFunctionNode(current)) return false;
    if (current.type === 'TryStatement' && current.handler !== null && current.block === child) {
      return true;
    }
    child = current;
    current = current.parent;
  }
  return false;
}

/**
 * Require method calls on global localStorage or sessionStorage to run inside
 * a try block with a catch handler in the same function, because blocked or
 * full browser storage throws.
 */
export const requireTryCatchRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require browser localStorage and sessionStorage method calls to run inside a try { ... } catch block in the same function.',
    },
    messages: {
      requireTryCatch:
        'Wrap browser storage access in a try { ... } catch block in the same function so blocked or full storage does not throw.',
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        if (!isGlobalStorageMethodCall(context.sourceCode, node)) return;
        if (isGuardedByTryCatch(node)) return;
        context.report({ node, messageId: 'requireTryCatch' });
      },
    };
  },
});
