import { defineRule } from '@oxlint/plugins';
import type { ESTree } from '@oxlint/plugins';

const BODY_READ_METHODS = new Set(['json', 'text', 'arrayBuffer', 'blob', 'bytes', 'formData']);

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

function isCloneCall(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type !== 'CallExpression') return false;
  const callee = unwrap(target.callee as ESTree.Expression);
  return callee.type === 'MemberExpression' && memberPropertyName(callee) === 'clone';
}

function isUnboundedClonedBodyRead(node: ESTree.CallExpression): boolean {
  const callee = unwrap(node.callee as ESTree.Expression);
  if (callee.type !== 'MemberExpression') return false;
  const method = memberPropertyName(callee);
  if (method === null || !BODY_READ_METHODS.has(method)) return false;
  return isCloneCall(callee.object as ESTree.Expression);
}

/**
 * Require cloned upstream response bodies to be read through a bounded helper
 * such as readBoundedErrorBody() instead of an unbounded body consumer.
 */
export const noUnboundedClonedBodyReadRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow unbounded body reads (json, text, arrayBuffer, blob, bytes, formData) on cloned upstream responses; pass the clone to a bounded helper such as readBoundedErrorBody().',
    },
    messages: {
      noUnboundedClonedBodyRead:
        'Do not read a cloned upstream response body with an unbounded method; pass response.clone() to readBoundedErrorBody() or another bounded reader instead.',
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        if (!isUnboundedClonedBodyRead(node)) return;
        context.report({ node, messageId: 'noUnboundedClonedBodyRead' });
      },
    };
  },
});
