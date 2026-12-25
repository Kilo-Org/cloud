import { defineRule } from '@oxlint/plugins';

import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

function unwrap(expression: ESTree.Expression): ESTree.Expression {
  let current = expression;
  for (;;) {
    switch (current.type) {
      case 'ParenthesizedExpression':
      case 'TSAsExpression':
      case 'TSTypeAssertion':
      case 'TSNonNullExpression':
      case 'TSSatisfiesExpression':
        current = current.expression;
        continue;
      default:
        return current;
    }
  }
}

function propertyName(node: ESTree.MemberExpression): string | null {
  if (!node.computed) {
    return node.property.type === 'Identifier' ? node.property.name : null;
  }
  return node.property.type === 'Literal' && typeof node.property.value === 'string'
    ? node.property.value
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

function isGlobalIdentifier(
  sourceCode: SourceCode,
  node: ESTree.Expression,
  name: string
): boolean {
  if (node.type !== 'Identifier' || node.name !== name) return false;
  const variable = resolveVariable(sourceCode, node);
  return variable === null || variable.defs.length === 0 || sourceCode.isGlobalReference(node);
}

function isDateParseMember(sourceCode: SourceCode, member: ESTree.MemberExpression): boolean {
  if (propertyName(member) !== 'parse') return false;
  const object = unwrap(member.object as ESTree.Expression);
  if (isGlobalIdentifier(sourceCode, object, 'Date')) return true;
  if (object.type !== 'MemberExpression') return false;
  if (propertyName(object) !== 'Date') return false;
  return isGlobalIdentifier(sourceCode, unwrap(object.object as ESTree.Expression), 'globalThis');
}

/** Disallow direct Date.parse calls in mobile production code. */
export const noDirectDateParseRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow direct Date.parse calls; use parseTimestamp() or timestampMs() so Hermes reads backend timestamps safely.',
    },
    messages: {
      directDateParse:
        'Use `parseTimestamp()` from `@/lib/utils` or `timestampMs()` from `@kilocode/app-shared/utils` instead of `Date.parse()`. Hermes does not reliably parse PostgreSQL timestamps or date-only strings.',
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        if (node.callee.type === 'Super' || node.callee.type === 'V8IntrinsicExpression') return;
        const callee = unwrap(node.callee);
        if (callee.type !== 'MemberExpression') return;
        if (isDateParseMember(context.sourceCode, callee)) {
          context.report({ node, messageId: 'directDateParse' });
        }
      },
    };
  },
});
