import { defineRule } from '@oxlint/plugins';
import type { ESTree } from '@oxlint/plugins';

const UNBOUNDED_BODY_READ_METHODS = new Set([
  'json',
  'text',
  'arrayBuffer',
  'blob',
  'formData',
  'bytes',
  'parseBody',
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
  const property = unwrap(member.property as ESTree.Expression);
  if (property.type === 'Literal' && typeof property.value === 'string') {
    return property.value;
  }
  if (
    property.type === 'TemplateLiteral' &&
    property.expressions.length === 0 &&
    property.quasis.length === 1
  ) {
    const quasi = property.quasis[0];
    if (quasi === undefined) return null;
    const cooked = quasi.value.cooked;
    return typeof cooked === 'string' ? cooked : null;
  }
  return null;
}

function isCloneCall(expression: ESTree.Expression): expression is ESTree.CallExpression {
  const target = unwrap(expression);
  if (target.type !== 'CallExpression') return false;
  const callee = unwrap(target.callee);
  return callee.type === 'MemberExpression' && memberPropertyName(callee) === 'clone';
}

function isRequestRoot(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    return target.name === 'request' || target.name === 'req';
  }
  if (target.type !== 'MemberExpression') return false;
  const property = memberPropertyName(target);
  if (property === 'req' || property === 'request') return true;
  if (property === 'raw') {
    return isRequestRoot(target.object as ESTree.Expression);
  }
  return false;
}

function isRequestReceiver(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (isCloneCall(target)) {
    const callee = unwrap(target.callee);
    if (callee.type !== 'MemberExpression') return false;
    return isRequestReceiver(callee.object as ESTree.Expression);
  }
  return isRequestRoot(target);
}

/**
 * Forbid unbounded whole-body reads (`json`, `text`, `arrayBuffer`, `blob`,
 * `formData`, `bytes`, and Hono's `parseBody`) on request objects; route them
 * through `readBoundedBody`, `readBoundedRequestBodyBytes`, or
 * `readBoundedStream` instead.
 */
export const noUnboundedRequestReadRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Forbid unbounded HTTP request body reads; use readBoundedBody, readBoundedRequestBodyBytes, or readBoundedStream instead.',
    },
    messages: {
      noUnboundedRequestRead:
        'Reading a request body with .{{method}}() buffers an unbounded body; use readBoundedBody, readBoundedRequestBodyBytes, or readBoundedStream instead.',
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        const callee = unwrap(node.callee);
        if (callee.type !== 'MemberExpression') return;
        const method = memberPropertyName(callee);
        if (method === null || !UNBOUNDED_BODY_READ_METHODS.has(method)) return;
        if (!isRequestReceiver(callee.object as ESTree.Expression)) return;
        context.report({
          node: callee,
          messageId: 'noUnboundedRequestRead',
          data: { method },
        });
      },
    };
  },
});
