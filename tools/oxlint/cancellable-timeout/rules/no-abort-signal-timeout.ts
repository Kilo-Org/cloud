import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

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

function resolveVariable(
  sourceCode: SourceCode,
  identifier: ESTree.IdentifierReference
): Variable | null {
  let scope: Scope | null = sourceCode.getScope(identifier);
  while (scope !== null) {
    const variable = scope.set.get(identifier.name);
    if (variable !== undefined) return variable;
    scope = scope.upper;
  }
  return null;
}

function isLocallyShadowed(
  sourceCode: SourceCode,
  identifier: ESTree.IdentifierReference
): boolean {
  const variable = resolveVariable(sourceCode, identifier);
  return variable !== null && variable.defs.length > 0;
}

function isAbortSignalObject(sourceCode: SourceCode, node: ESTree.Expression): boolean {
  const target = unwrap(node);
  if (target.type === 'Identifier') {
    return target.name === 'AbortSignal' && !isLocallyShadowed(sourceCode, target);
  }
  if (target.type !== 'MemberExpression') return false;
  if (memberPropertyName(target) !== 'AbortSignal') return false;
  const object = unwrap(target.object as ESTree.Expression);
  return (
    object.type === 'Identifier' &&
    object.name === 'globalThis' &&
    !isLocallyShadowed(sourceCode, object)
  );
}

function isAbortSignalTimeoutCallee(sourceCode: SourceCode, callee: ESTree.Expression): boolean {
  const target = unwrap(callee);
  return (
    target.type === 'MemberExpression' &&
    memberPropertyName(target) === 'timeout' &&
    isAbortSignalObject(sourceCode, target.object as ESTree.Expression)
  );
}

/**
 * Disallow direct AbortSignal.timeout() calls in shared worker utility modules;
 * their timers cannot be cancelled and stay pinned open after the work finishes.
 * Use withTimeoutSignal() or fetchWithTimeout() from fetch-timeout instead.
 */
export const noAbortSignalTimeoutRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow direct AbortSignal.timeout() calls in production code; use withTimeoutSignal() or fetchWithTimeout() so timeout timers are cleared when work completes.',
    },
    messages: {
      noAbortSignalTimeout:
        'Use withTimeoutSignal() or fetchWithTimeout() from ./fetch-timeout instead of AbortSignal.timeout(); its timer cannot be cancelled and stays pinned open in workerd after the operation finishes.',
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        if (!isAbortSignalTimeoutCallee(context.sourceCode, node.callee)) return;
        context.report({ node, messageId: 'noAbortSignalTimeout' });
      },
    };
  },
});
