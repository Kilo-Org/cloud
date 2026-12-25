import { defineRule } from '@oxlint/plugins';
import type { ESTree } from '@oxlint/plugins';

const UNSUPPORTED_ARRAY_METHODS = new Set([
  'toReversed',
  'toSorted',
  'toSpliced',
  'findLast',
  'findLastIndex',
]);

function unwrap(node: ESTree.Node): ESTree.Node {
  let current = node;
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
        current = (current as { expression: ESTree.Node }).expression;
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
  const property = unwrap(member.property);
  if (property.type === 'Literal' && typeof property.value === 'string') {
    return property.value;
  }
  return null;
}

function isArrayPrototype(node: ESTree.Node): boolean {
  const target = unwrap(node);
  if (target.type !== 'MemberExpression') return false;
  if (memberPropertyName(target) !== 'prototype') return false;
  const object = unwrap(target.object);
  return object.type === 'Identifier' && object.name === 'Array';
}

function isUnsupportedMethodCall(method: string, args: readonly unknown[]): boolean {
  if (UNSUPPORTED_ARRAY_METHODS.has(method)) return true;
  return method === 'with' && args.length === 2;
}

function isUnsupportedPrototypeCall(node: ESTree.CallExpression): boolean {
  const callee = unwrap(node.callee);
  if (callee.type !== 'MemberExpression') return false;
  const callMethod = memberPropertyName(callee);
  if (callMethod !== 'call' && callMethod !== 'apply') return false;
  const methodReceiver = unwrap(callee.object);
  if (methodReceiver.type !== 'MemberExpression') return false;
  if (!isArrayPrototype(methodReceiver.object)) return false;
  const method = memberPropertyName(methodReceiver);
  if (method === null) return false;
  if (UNSUPPORTED_ARRAY_METHODS.has(method)) return true;
  if (method !== 'with') return false;
  if (callMethod === 'call') return node.arguments.length === 3;
  const args = node.arguments[1];
  if (args === undefined) return false;
  const target = unwrap(args);
  return target.type === 'ArrayExpression' && target.elements.length === 2;
}

/** Disallow ES2023 Array.prototype methods that Hermes does not implement. */
export const noEs2023ArrayMethodsRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow ES2023 Array.prototype methods that Hermes does not implement, such as toReversed and findLastIndex.',
    },
    messages: {
      unsupportedArrayMethod:
        'Hermes does not implement this ES2023 Array.prototype method, so it throws at runtime. Use a Hermes-safe equivalent such as [...arr].reverse(), [...arr].sort(), [...arr].splice(), or a backward loop.',
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        const callee = unwrap(node.callee);
        if (
          callee.type === 'MemberExpression' &&
          isUnsupportedMethodCall(memberPropertyName(callee) ?? '', node.arguments)
        ) {
          context.report({ node, messageId: 'unsupportedArrayMethod' });
          return;
        }
        if (isUnsupportedPrototypeCall(node)) {
          context.report({ node, messageId: 'unsupportedArrayMethod' });
        }
      },
    };
  },
});
