import { defineRule } from '@oxlint/plugins';
import type { ESTree } from '@oxlint/plugins';

export function unwrap(expression: ESTree.Expression): ESTree.Expression {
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

export function memberPropertyName(member: ESTree.MemberExpression): string | null {
  if (!member.computed) {
    return member.property.type === 'Identifier' ? member.property.name : null;
  }
  return member.property.type === 'Literal' && typeof member.property.value === 'string'
    ? member.property.value
    : null;
}

export function isDateObject(node: ESTree.Expression): boolean {
  const target = unwrap(node);
  if (target.type === 'Identifier') {
    return target.name === 'Date';
  }
  if (target.type !== 'MemberExpression') {
    return false;
  }
  if (memberPropertyName(target) !== 'Date') {
    return false;
  }
  const object = unwrap(target.object as ESTree.Expression);
  return object.type === 'Identifier' && object.name === 'globalThis';
}

function isDateParseCallee(callee: ESTree.Expression): boolean {
  const target = unwrap(callee);
  return (
    target.type === 'MemberExpression' &&
    memberPropertyName(target) === 'parse' &&
    isDateObject(target.object as ESTree.Expression)
  );
}

/**
 * Require backend and snapshot timestamps to be parsed through parseTimestamp()
 * or timestampMs() instead of calling Date.parse() directly.
 */
export const noDateParseRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow direct Date.parse() calls in production code; use parseTimestamp() or timestampMs() so Hermes handles PostgreSQL timestamps and date-only strings.',
    },
    messages: {
      noDateParse:
        'Use parseTimestamp() from @/lib/utils or timestampMs() from @kilocode/app-shared/utils instead of calling Date.parse() directly; Hermes cannot reliably parse PostgreSQL timestamps or date-only strings.',
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        if (!isDateParseCallee(node.callee)) return;
        context.report({ node, messageId: 'noDateParse' });
      },
    };
  },
});
