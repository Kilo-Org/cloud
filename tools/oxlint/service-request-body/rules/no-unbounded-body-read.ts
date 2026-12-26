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

function isHttpRequestExpression(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    return target.name === 'request' || target.name === 'req';
  }
  if (target.type === 'CallExpression') {
    const callee = unwrap(target.callee);
    if (callee.type !== 'MemberExpression' || memberPropertyName(callee) !== 'clone') {
      return false;
    }
    return isHttpRequestExpression(callee.object as ESTree.Expression);
  }
  if (target.type !== 'MemberExpression') return false;
  const property = memberPropertyName(target);
  if (property === 'req') return true;
  if (property === 'raw') return isHttpRequestExpression(target.object as ESTree.Expression);
  return false;
}

/**
 * Forbid unbounded whole-body reads (`json`, `text`, `arrayBuffer`, `blob`,
 * `formData`, `bytes`) on HTTP `Request` and Hono request objects; use a bounded
 * body reader such as `readBoundedBody` instead so a large payload cannot
 * buffer unbounded memory in the Worker.
 */
export const noUnboundedBodyReadRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Forbid unbounded whole-body reads on HTTP request objects; use readBoundedBody instead.',
    },
    messages: {
      noUnboundedBodyRead:
        'Reading an HTTP request body with .{{method}}() buffers an unbounded body; use readBoundedBody instead.',
    },
  },
  createOnce(context) {
    return {
      MemberExpression(node) {
        const method = memberPropertyName(node);
        if (method === null || !UNBOUNDED_BODY_READ_METHODS.has(method)) return;
        if (!isHttpRequestExpression(node.object as ESTree.Expression)) return;
        context.report({
          node,
          messageId: 'noUnboundedBodyRead',
          data: { method },
        });
      },
    };
  },
});
