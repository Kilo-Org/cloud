import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

const USER_DEFINITION_TYPES = new Set([
  'Variable',
  'Parameter',
  'FunctionName',
  'ClassName',
  'ImportBinding',
  'CatchClause',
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
  if (member.property.type === 'Literal' && typeof member.property.value === 'string') {
    return member.property.value;
  }
  if (
    member.property.type === 'TemplateLiteral' &&
    member.property.expressions.length === 0 &&
    member.property.quasis.length === 1
  ) {
    const quasi = member.property.quasis[0];
    if (quasi === undefined) return null;
    const cooked = quasi.value.cooked;
    return typeof cooked === 'string' ? cooked : null;
  }
  return null;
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

function hasUserDefinition(variable: Variable): boolean {
  return variable.defs.some(definition =>
    USER_DEFINITION_TYPES.has((definition as { type: string }).type)
  );
}

function isGlobalIdentifier(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  name: string
): boolean {
  const target = unwrap(expression);
  if (target.type !== 'Identifier' || target.name !== name) return false;
  const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
  return variable === null || !hasUserDefinition(variable);
}

function isGlobalAbortSignal(sourceCode: SourceCode, expression: ESTree.Expression): boolean {
  if (isGlobalIdentifier(sourceCode, expression, 'AbortSignal')) return true;
  const target = unwrap(expression);
  if (target.type !== 'MemberExpression') return false;
  if (memberPropertyName(target) !== 'AbortSignal') return false;
  return isGlobalIdentifier(sourceCode, target.object as ESTree.Expression, 'globalThis');
}

function isAbortSignalTimeoutCall(sourceCode: SourceCode, call: ESTree.CallExpression): boolean {
  const callee = unwrap(call.callee);
  if (callee.type !== 'MemberExpression') return false;
  if (memberPropertyName(callee) !== 'timeout') return false;
  return isGlobalAbortSignal(sourceCode, callee.object as ESTree.Expression);
}

/**
 * Forbid global `AbortSignal.timeout()` calls in Worker source paths. Its timer cannot be
 * cancelled in workerd and stays pinned open after the bounded work settles; use
 * `fetchWithTimeout` or `withTimeoutSignal` from `fetch-timeout.ts` instead.
 */
export const noAbortSignalTimeoutRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Forbid global AbortSignal.timeout() calls; use fetchWithTimeout or withTimeoutSignal so the timeout timer is cleared on settlement.',
    },
    messages: {
      noAbortSignalTimeout:
        'AbortSignal.timeout() cannot be cancelled and its timer stays pinned open in workerd; use fetchWithTimeout or withTimeoutSignal from fetch-timeout.ts instead.',
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        if (!isAbortSignalTimeoutCall(context.sourceCode, node)) return;
        context.report({ node, messageId: 'noAbortSignalTimeout' });
      },
    };
  },
});
