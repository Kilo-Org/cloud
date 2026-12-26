import { defineRule } from '@oxlint/plugins';
import type { ESTree } from '@oxlint/plugins';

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

function isAbortSignalObject(node: ESTree.Expression): boolean {
  const target = unwrap(node);
  if (target.type === 'Identifier') {
    return target.name === 'AbortSignal';
  }
  if (target.type !== 'MemberExpression') {
    return false;
  }
  if (memberPropertyName(target) !== 'AbortSignal') {
    return false;
  }
  const object = unwrap(target.object as ESTree.Expression);
  return object.type === 'Identifier' && object.name === 'globalThis';
}

function isAbortSignalTimeoutCallee(callee: ESTree.Expression): boolean {
  const target = unwrap(callee);
  return (
    target.type === 'MemberExpression' &&
    memberPropertyName(target) === 'timeout' &&
    isAbortSignalObject(target.object as ESTree.Expression)
  );
}

/**
 * Require worker utilities to bound work with the cancellable helpers from fetch-timeout
 * instead of AbortSignal.timeout(), whose timer stays pinned in workerd after work settles.
 */
export const noAbortSignalTimeoutRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow direct AbortSignal.timeout() calls in worker utilities; use withTimeoutSignal() or fetchWithTimeout() so workerd timers clear as soon as the bounded work settles.',
    },
    messages: {
      noAbortsignalTimeout:
        'Use withTimeoutSignal() or fetchWithTimeout() from ./fetch-timeout instead of calling AbortSignal.timeout(); its timer cannot be cancelled and stays pinned in workerd until it fires.',
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        if (!isAbortSignalTimeoutCallee(node.callee)) return;
        context.report({ node, messageId: 'noAbortsignalTimeout' });
      },
    };
  },
});
