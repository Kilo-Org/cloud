import { defineRule } from '@oxlint/plugins';
import type { ESTree } from '@oxlint/plugins';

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

function isUseSyncExternalStoreCallee(callee: ESTree.Expression): boolean {
  const target = unwrapExpression(callee);
  if (target.type === 'Identifier') return target.name === 'useSyncExternalStore';
  if (target.type !== 'MemberExpression') return false;
  return memberPropertyName(target) === 'useSyncExternalStore';
}

function isInlineFunction(expression: ESTree.Expression): boolean {
  const target = unwrapExpression(expression);
  return target.type === 'ArrowFunctionExpression' || target.type === 'FunctionExpression';
}

/**
 * Require the subscribe argument to `useSyncExternalStore` to be a stable
 * reference rather than an inline function allocated on every render.
 */
export const requireStableSubscribeRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require useSyncExternalStore subscribe callbacks to be stable references instead of inline function literals.',
    },
    messages: {
      unstableSubscribe:
        'Pass a stable subscribe callback (for example from useCallback or module scope) to useSyncExternalStore so the subscription is not recreated on every render.',
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        if (!isUseSyncExternalStoreCallee(node.callee)) return;
        const subscribe = node.arguments[0];
        if (subscribe === undefined || subscribe.type === 'SpreadElement') return;
        if (!isInlineFunction(subscribe)) return;
        context.report({
          node: subscribe,
          messageId: 'unstableSubscribe',
        });
      },
    };
  },
});
