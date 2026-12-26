import { defineRule } from '@oxlint/plugins';
import type { ESTree } from '@oxlint/plugins';

const ENVELOPE_FIELDS = new Set(['code', 'message', 'upstreamCode']);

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

function isErrorName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === 'err' || lower.includes('error');
}

function isErrorExpression(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    return isErrorName(target.name);
  }
  if (target.type === 'MemberExpression') {
    const property = memberPropertyName(target);
    return property !== null && isErrorName(property);
  }
  return false;
}

function isSafeParseResult(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type !== 'CallExpression') {
    return false;
  }
  const callee = unwrap(target.callee);
  return callee.type === 'MemberExpression' && memberPropertyName(callee) === 'safeParse';
}

function isWriteTarget(node: ESTree.MemberExpression): boolean {
  const parent = node.parent;
  if (parent == null) {
    return false;
  }
  if (parent.type === 'AssignmentExpression' && parent.left === node) {
    return true;
  }
  if (parent.type === 'UpdateExpression' && parent.argument === node) {
    return true;
  }
  return (
    parent.type === 'UnaryExpression' && parent.operator === 'delete' && parent.argument === node
  );
}

/**
 * Require mobile production code to read tRPC error fields through
 * readTrpcErrorField() so both direct `data` and server-shaped `shape.data`
 * envelopes are handled consistently.
 */
export const requireEnvelopeHelperRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow flat reads of .data.code, .data.message, and .data.upstreamCode on error expressions in mobile production code; use readTrpcErrorField() from @/lib/trpc-error instead.',
    },
    messages: {
      requireEnvelopeHelper:
        'Read tRPC error fields through readTrpcErrorField() from @/lib/trpc-error instead of reading flat `data.{{field}}`; the helper handles both `data` and shaped `shape.data` envelopes.',
    },
  },
  createOnce(context) {
    return {
      MemberExpression(node) {
        const field = memberPropertyName(node);
        if (field === null || !ENVELOPE_FIELDS.has(field)) {
          return;
        }
        const dataMember = unwrap(node.object as ESTree.Expression);
        if (dataMember.type !== 'MemberExpression' || memberPropertyName(dataMember) !== 'data') {
          return;
        }
        if (isSafeParseResult(dataMember.object as ESTree.Expression)) {
          return;
        }
        if (!isErrorExpression(dataMember.object as ESTree.Expression)) {
          return;
        }
        if (isWriteTarget(node)) {
          return;
        }
        context.report({
          node,
          messageId: 'requireEnvelopeHelper',
          data: { field },
        });
      },
    };
  },
});
