import { defineRule, eslintCompatPlugin } from '@oxlint/plugins';
import type { ESTree } from '@oxlint/plugins';

const BANNED_ES2023_ARRAY_METHODS = new Set([
  'toSorted',
  'toReversed',
  'toSpliced',
  'with',
  'findLast',
  'findLastIndex',
]);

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

const noEs2023ArrayMethodsRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow ES2023 array methods that Hermes does not implement in mobile runtime code.',
    },
    messages: {
      banned:
        'Hermes does not implement Array.prototype.{{method}}. Copy the array and use sort()/reverse(), splice(), or a loop instead.',
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        const callee = unwrapExpression(node.callee);
        if (callee.type !== 'MemberExpression') return;
        const method = memberPropertyName(callee);
        if (method === null || !BANNED_ES2023_ARRAY_METHODS.has(method)) return;
        context.report({ node: callee, messageId: 'banned', data: { method } });
      },
    };
  },
});

const hermesCompatPlugin = eslintCompatPlugin({
  meta: { name: 'hermes-compat' },
  rules: {
    'no-es2023-array-methods': noEs2023ArrayMethodsRule,
  },
});

export default hermesCompatPlugin;
