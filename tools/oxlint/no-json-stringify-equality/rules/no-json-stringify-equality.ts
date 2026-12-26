import { defineRule } from '@oxlint/plugins';
import type { ESTree } from '@oxlint/plugins';

const EQUALITY_OPERATORS = new Set(['===', '!==', '==', '!=']);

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

function isJsonObject(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    return target.name === 'JSON';
  }
  if (target.type !== 'MemberExpression') {
    return false;
  }
  if (memberPropertyName(target) !== 'JSON') {
    return false;
  }
  const object = unwrap(target.object as ESTree.Expression);
  return object.type === 'Identifier' && object.name === 'globalThis';
}

function isJsonStringifyCallee(callee: ESTree.Expression): boolean {
  const target = unwrap(callee);
  return (
    target.type === 'MemberExpression' &&
    memberPropertyName(target) === 'stringify' &&
    isJsonObject(target.object as ESTree.Expression)
  );
}

function isJsonStringifyCall(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  return target.type === 'CallExpression' && isJsonStringifyCallee(target.callee);
}

/**
 * Disallow equality comparisons between two JSON.stringify() calls; serializing
 * both operands ties equality to object key order and drops non-JSON values.
 */
export const noJsonStringifyEqualityRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow equality comparisons between two JSON.stringify() calls; compare values structurally so key order and undefined values do not change the result.',
    },
    messages: {
      pairedJsonStringifyEquality:
        'Compare values with a structural equality helper instead of two JSON.stringify() calls; serialization depends on key order and drops undefined values.',
    },
  },
  createOnce(context) {
    return {
      BinaryExpression(node) {
        if (!EQUALITY_OPERATORS.has(node.operator)) return;
        if (!isJsonStringifyCall(node.left) || !isJsonStringifyCall(node.right)) return;
        context.report({ node, messageId: 'pairedJsonStringifyEquality' });
      },
    };
  },
});
