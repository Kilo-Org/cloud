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

function resolveVariable(sourceCode: SourceCode, identifier: ESTree.Identifier): Variable | null {
  let scope: Scope | null = sourceCode.getScope(identifier);
  while (scope !== null) {
    const variable = scope.set.get(identifier.name);
    if (variable !== undefined) return variable;
    scope = scope.upper;
  }
  return null;
}

function isUnshadowedGlobal(
  sourceCode: SourceCode,
  identifier: ESTree.Identifier,
  name: string
): boolean {
  if (identifier.name !== name) return false;
  const variable = resolveVariable(sourceCode, identifier);
  return variable === null || variable.defs.length === 0;
}

function propertyName(member: ESTree.MemberExpression): string | null {
  if (!member.computed) {
    return member.property.type === 'Identifier' ? member.property.name : null;
  }
  if (member.property.type === 'PrivateIdentifier') return null;
  const property = unwrap(member.property);
  if (property.type === 'Literal' && typeof property.value === 'string') {
    return property.value;
  }
  return null;
}

function isGlobalDateObject(sourceCode: SourceCode, expression: ESTree.Expression): boolean {
  const object = unwrap(expression);
  if (object.type === 'Identifier') {
    return isUnshadowedGlobal(sourceCode, object, 'Date');
  }
  if (object.type !== 'MemberExpression') return false;
  if (propertyName(object) !== 'Date') return false;
  if (object.object.type === 'Super') return false;
  const parent = unwrap(object.object);
  return parent.type === 'Identifier' && isUnshadowedGlobal(sourceCode, parent, 'globalThis');
}

function isDirectDateParseCall(sourceCode: SourceCode, callee: ESTree.Expression): boolean {
  const member = unwrap(callee);
  if (member.type !== 'MemberExpression') return false;
  if (propertyName(member) !== 'parse') return false;
  return isGlobalDateObject(sourceCode, member.object);
}

/** Forbid direct Date.parse calls on backend timestamps in mobile code. */
export const noDateParseRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Forbid direct Date.parse calls in mobile code; use the shared Hermes-safe timestamp helpers instead.',
    },
    messages: {
      noDateParse:
        'Do not call Date.parse() directly: Hermes mis-parses PostgreSQL timestamps and date-only strings. Use parseTimestamp() or timestampMs() from @/lib/utils.',
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        if (!isDirectDateParseCall(context.sourceCode, node.callee)) return;
        context.report({ node, messageId: 'noDateParse' });
      },
    };
  },
});
