import { defineRule } from '@oxlint/plugins';
import type { ESTree } from '@oxlint/plugins';

const LOCALE_CASE_METHODS = new Set(['toLocaleLowerCase', 'toLocaleUpperCase']);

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
        current = (current as { readonly expression: ESTree.Expression }).expression;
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

function isUndefinedExpression(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    return target.name === 'undefined';
  }
  return target.type === 'UnaryExpression' && target.operator === 'void';
}

/**
 * Require every `toLocaleLowerCase` and `toLocaleUpperCase` call to pass an
 * explicit locale so case folding never depends on the device locale.
 */
export const requireExplicitLocaleRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require an explicit non-undefined locale argument for toLocaleLowerCase() and toLocaleUpperCase() calls so case folding is deterministic across device locales.',
    },
    messages: {
      requireExplicitLocale:
        'Pass an explicit locale argument to toLocaleLowerCase() or toLocaleUpperCase() so case folding does not depend on the device locale.',
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        const callee = unwrap(node.callee);
        if (callee.type !== 'MemberExpression') return;
        const method = memberPropertyName(callee);
        if (method === null || !LOCALE_CASE_METHODS.has(method)) return;
        const argument = node.arguments[0];
        if (
          argument === undefined ||
          (argument.type !== 'SpreadElement' &&
            isUndefinedExpression(argument as ESTree.Expression))
        ) {
          context.report({ node, messageId: 'requireExplicitLocale' });
        }
      },
    };
  },
});
