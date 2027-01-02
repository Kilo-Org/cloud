import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

const FORMATTER_CONSTRUCTORS = new Set([
  'DateTimeFormat',
  'NumberFormat',
  'Collator',
  'ListFormat',
  'RelativeTimeFormat',
  'PluralRules',
  'DisplayNames',
]);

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

function transparentExpression(node: ESTree.Node): ESTree.Expression | null {
  switch (node.type) {
    case 'ParenthesizedExpression':
    case 'ChainExpression':
      return node.expression;
    case 'TSAsExpression':
    case 'TSTypeAssertion':
    case 'TSNonNullExpression':
    case 'TSSatisfiesExpression':
      return (node as { expression: ESTree.Expression }).expression;
    default:
      return null;
  }
}

function wrapTransparentAncestors(node: ESTree.Node): ESTree.Node {
  let current = node;
  for (;;) {
    const parent = current.parent;
    if (parent == null) return current;
    if (transparentExpression(parent) !== current) return current;
    current = parent;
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

function isIntlReference(sourceCode: SourceCode, expression: ESTree.Expression): boolean {
  if (isGlobalIdentifier(sourceCode, expression, 'Intl')) return true;
  const target = unwrap(expression);
  if (target.type !== 'MemberExpression') return false;
  if (memberPropertyName(target) !== 'Intl') return false;
  return isGlobalIdentifier(sourceCode, target.object as ESTree.Expression, 'globalThis');
}

function isIntlFormatterConstructor(sourceCode: SourceCode, callee: ESTree.Expression): boolean {
  const target = unwrap(callee);
  if (target.type !== 'MemberExpression') return false;
  const name = memberPropertyName(target);
  if (name === null || !FORMATTER_CONSTRUCTORS.has(name)) return false;
  return isIntlReference(sourceCode, target.object as ESTree.Expression);
}

function isTimezoneResolvedOptionsProbe(node: ESTree.NewExpression): boolean {
  const member = wrapTransparentAncestors(node);
  const memberParent = member.parent;
  if (
    memberParent == null ||
    memberParent.type !== 'MemberExpression' ||
    wrapTransparentAncestors(memberParent.object as ESTree.Node) !== member ||
    memberPropertyName(memberParent) !== 'resolvedOptions'
  ) {
    return false;
  }
  const call = wrapTransparentAncestors(memberParent);
  const callParent = call.parent;
  if (
    callParent == null ||
    callParent.type !== 'CallExpression' ||
    wrapTransparentAncestors(callParent.callee as ESTree.Node) !== call
  ) {
    return false;
  }
  const timeZoneMember = wrapTransparentAncestors(callParent);
  const timeZoneParent = timeZoneMember.parent;
  return (
    timeZoneParent != null &&
    timeZoneParent.type === 'MemberExpression' &&
    wrapTransparentAncestors(timeZoneParent.object as ESTree.Node) === timeZoneMember &&
    memberPropertyName(timeZoneParent) === 'timeZone'
  );
}

function isEmptyArrayLiteral(expression: ESTree.Expression): boolean {
  return expression.type === 'ArrayExpression' && expression.elements.length === 0;
}

function isMissingLocaleArgument(
  sourceCode: SourceCode,
  argument: ESTree.Expression | ESTree.SpreadElement | undefined
): boolean {
  if (argument === undefined) return true;
  if (argument.type === 'SpreadElement') return false;
  const target = unwrap(argument);
  if (target.type === 'Identifier' && target.name === 'undefined') {
    return isGlobalIdentifier(sourceCode, target, 'undefined');
  }
  if (target.type === 'Literal' && target.value === null) return true;
  if (target.type === 'UnaryExpression' && target.operator === 'void') return true;
  return isEmptyArrayLiteral(target);
}

/**
 * Require Intl formatter and collator constructors to pass an explicit locale argument so
 * formatting never depends on the runtime default locale.
 */
export const requireExplicitLocaleRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require Intl formatter and collator constructors to pass an explicit locale argument instead of omitting it or passing undefined, null, void, or an empty array.',
    },
    messages: {
      requireExplicitLocale:
        'Pass an explicit locale argument (for example "en-US") to Intl formatter constructors instead of relying on the runtime default locale.',
    },
  },
  createOnce(context) {
    return {
      NewExpression(node) {
        if (!isIntlFormatterConstructor(context.sourceCode, node.callee)) return;
        if (isTimezoneResolvedOptionsProbe(node)) return;
        if (!isMissingLocaleArgument(context.sourceCode, node.arguments[0])) return;
        context.report({ node, messageId: 'requireExplicitLocale' });
      },
    };
  },
});
