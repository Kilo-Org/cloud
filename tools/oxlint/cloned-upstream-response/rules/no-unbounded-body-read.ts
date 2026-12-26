import { defineRule } from '@oxlint/plugins';
import type { ESTree } from '@oxlint/plugins';

const UNBOUNDED_BODY_READ_METHODS = new Set([
  'json',
  'text',
  'arrayBuffer',
  'blob',
  'formData',
  'bytes',
]);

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

function isClonedResponseCall(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type !== 'CallExpression') return false;
  const callee = unwrap(target.callee);
  return callee.type === 'MemberExpression' && memberPropertyName(callee) === 'clone';
}

/**
 * Forbid whole-body reads (`json`, `text`, `arrayBuffer`, `blob`, `formData`,
 * `bytes`) chained directly on a cloned Response; use `readBoundedErrorBody`
 * instead so a large or slow upstream error cannot buffer unbounded bytes.
 */
export const noUnboundedBodyReadRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Forbid unbounded whole-body reads on cloned Response objects; use readBoundedErrorBody(response.clone()) instead.',
    },
    messages: {
      noUnboundedBodyRead:
        'Reading a cloned response with .{{method}}() buffers an unbounded body; pass response.clone() to readBoundedErrorBody instead.',
    },
  },
  createOnce(context) {
    return {
      MemberExpression(node) {
        const method = memberPropertyName(node);
        if (method === null || !UNBOUNDED_BODY_READ_METHODS.has(method)) return;
        const object = unwrap(node.object as ESTree.Expression);
        if (!isClonedResponseCall(object)) return;
        context.report({
          node,
          messageId: 'noUnboundedBodyRead',
          data: { method },
        });
      },
    };
  },
});
