import { defineRule } from '@oxlint/plugins';
import type { ESTree } from '@oxlint/plugins';

const MUTATION_CALLS = new Set(['useMutation', 'mutationOptions']);
const TERMINAL_CALLBACKS = new Set(['onSuccess', 'onError', 'onSettled']);
const PROMISE_COMBINATORS = new Set(['all', 'allSettled', 'race', 'any']);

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

function memberPropertyName(member: ESTree.MemberExpression): string | null {
  if (!member.computed) {
    return member.property.type === 'Identifier' ? member.property.name : null;
  }
  return member.property.type === 'Literal' && typeof member.property.value === 'string'
    ? member.property.value
    : null;
}

function propertyName(key: ESTree.Node): string | null {
  if (key.type === 'Identifier') return key.name;
  if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
  return null;
}

function isNode(value: unknown): value is ESTree.Node {
  return (
    value !== null && typeof value === 'object' && 'type' in value && typeof value.type === 'string'
  );
}

function isMutationCall(callee: ESTree.Expression): boolean {
  const target = unwrapExpression(callee);
  if (target.type === 'Identifier') {
    return MUTATION_CALLS.has(target.name);
  }
  if (target.type === 'MemberExpression') {
    const property = memberPropertyName(target);
    return property !== null && MUTATION_CALLS.has(property);
  }
  return false;
}

function isInvalidationCall(node: ESTree.CallExpression): boolean {
  const callee = unwrapExpression(node.callee);
  if (callee.type === 'Identifier') {
    return callee.name.startsWith('invalidate');
  }
  if (callee.type === 'MemberExpression') {
    const property = memberPropertyName(callee);
    return property !== null && property.startsWith('invalidate');
  }
  return false;
}

function isPromiseCallee(callee: ESTree.Expression): boolean {
  const target = unwrapExpression(callee);
  if (target.type === 'Identifier') {
    return target.name === 'Promise';
  }
  if (target.type === 'MemberExpression') {
    const property = memberPropertyName(target);
    if (property !== 'Promise') return false;
    const object = unwrapExpression(target.object as ESTree.Expression);
    return object.type === 'Identifier' && object.name === 'globalThis';
  }
  return false;
}

function isPromiseCombinatorCall(node: ESTree.CallExpression): boolean {
  const callee = unwrapExpression(node.callee);
  if (callee.type !== 'MemberExpression') return false;
  const property = memberPropertyName(callee);
  return (
    property !== null &&
    PROMISE_COMBINATORS.has(property) &&
    isPromiseCallee(callee.object as ESTree.Expression)
  );
}

function containsInvalidationCall(node: ESTree.Node): boolean {
  if (node.type === 'CallExpression' && isInvalidationCall(node)) {
    return true;
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === 'parent' || value === null || typeof value !== 'object') continue;
    if (Array.isArray(value)) {
      for (const child of value) {
        if (isNode(child) && containsInvalidationCall(child)) {
          return true;
        }
      }
      continue;
    }
    if (isNode(value) && containsInvalidationCall(value)) {
      return true;
    }
  }
  return false;
}

function awaitsExpressionInvalidation(expression: ESTree.Expression): boolean {
  const target = unwrapExpression(expression);
  if (target.type !== 'CallExpression') return false;
  if (isInvalidationCall(target)) return true;
  return (
    isPromiseCombinatorCall(target) &&
    target.arguments.some(argumentNode => containsInvalidationCall(argumentNode as ESTree.Node))
  );
}

function awaitsInvalidation(node: ESTree.AwaitExpression): boolean {
  const argument = unwrapExpression(node.argument);
  if (argument.type === 'ConditionalExpression') {
    return (
      awaitsExpressionInvalidation(argument.consequent) ||
      awaitsExpressionInvalidation(argument.alternate)
    );
  }
  if (argument.type === 'LogicalExpression') {
    return (
      awaitsExpressionInvalidation(argument.left) || awaitsExpressionInvalidation(argument.right)
    );
  }
  return awaitsExpressionInvalidation(argument);
}

/**
 * Walk a callback body, skipping nested functions: an await inside a nested
 * function is not awaited by the mutation callback itself.
 */
function visitCallbackBody(
  node: ESTree.Node,
  report: (node: ESTree.AwaitExpression) => void
): void {
  if (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
  ) {
    return;
  }
  if (node.type === 'AwaitExpression') {
    if (awaitsInvalidation(node)) {
      report(node);
    }
    return;
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === 'parent' || value === null || typeof value !== 'object') continue;
    if (Array.isArray(value)) {
      for (const child of value) {
        if (isNode(child)) {
          visitCallbackBody(child, report);
        }
      }
      continue;
    }
    if (isNode(value)) {
      visitCallbackBody(value, report);
    }
  }
}

function isFunctionNode(
  node: ESTree.Node
): node is ESTree.FunctionExpression | ESTree.ArrowFunctionExpression {
  return node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression';
}

/**
 * Disallow awaiting query invalidation inside mutation terminal callbacks:
 * TanStack Query keeps the mutation pending until those promises settle, so a
 * blocked or offline refetch pins the UI in a pending state.
 */
export const noAwaitedInvalidationRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow awaiting query invalidation inside TanStack Query mutation terminal callbacks (onSuccess, onError, onSettled); fire-and-forget with void so blocked networks cannot pin the mutation pending.',
    },
    messages: {
      noAwaitedInvalidation:
        'Do not await query invalidation inside a mutation callback; TanStack Query keeps the mutation pending until it settles and a blocked network can hang the UI. Fire-and-forget with void instead.',
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        if (!isMutationCall(node.callee)) return;
        for (const argument of node.arguments) {
          if (argument.type === 'SpreadElement') continue;
          const options = unwrapExpression(argument);
          if (options.type !== 'ObjectExpression') continue;
          for (const property of options.properties) {
            if (property.type !== 'Property') continue;
            const name = propertyName(property.key);
            if (name === null || !TERMINAL_CALLBACKS.has(name)) continue;
            const value = unwrapExpression(property.value as ESTree.Expression);
            if (!isFunctionNode(value)) continue;
            visitCallbackBody(value.body, awaited => {
              context.report({ node: awaited, messageId: 'noAwaitedInvalidation' });
            });
          }
        }
      },
    };
  },
});
