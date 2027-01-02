import { defineRule } from '@oxlint/plugins';

import type { ESTree } from '@oxlint/plugins';

const EQUALITY_MATCHERS = new Set(['toBe', 'toEqual', 'toStrictEqual']);

function staticLiteralKey(node: ESTree.Node | null | undefined): string | null {
  if (!node) return null;
  if (node.type === 'Literal') {
    if ('regex' in node && node.regex) return null;
    if (node.value === null) return 'null';
    if (
      typeof node.value === 'boolean' ||
      typeof node.value === 'number' ||
      typeof node.value === 'string'
    ) {
      return `${typeof node.value}:${String(node.value)}`;
    }
    return null;
  }
  if (
    node.type === 'UnaryExpression' &&
    (node.operator === '-' || node.operator === '+') &&
    node.argument.type === 'Literal' &&
    typeof node.argument.value === 'number'
  ) {
    const value = node.operator === '-' ? -node.argument.value : +node.argument.value;
    return `number:${Object.is(value, -0) ? '-0' : String(value)}`;
  }
  if (node.type === 'Identifier' && node.name === 'undefined') return 'undefined';
  return null;
}

function isNegatedExpect(member: ESTree.MemberExpression): boolean {
  return (
    member.object.type === 'MemberExpression' &&
    !member.object.computed &&
    member.object.property.type === 'Identifier' &&
    member.object.property.name === 'not'
  );
}

function unwrapExpectArg(member: ESTree.MemberExpression): ESTree.Node | null {
  const target = isNegatedExpect(member)
    ? (member.object as ESTree.MemberExpression).object
    : member.object;
  if (
    target.type === 'CallExpression' &&
    target.callee.type === 'Identifier' &&
    target.callee.name === 'expect' &&
    target.arguments.length >= 1
  ) {
    return target.arguments[0] ?? null;
  }
  return null;
}

/** Reject cannot-fail tautological assertions like expect(true).toBe(true) or expect(x).toBe(x). */
export const noTautologicalExpectRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow tautological expect() assertions comparing identical literals or identifiers.',
    },
    messages: {
      tautology:
        'Tautological assertion compares a value to itself or two identical literals; assert real behavior or delete it.',
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        if (node.callee.type !== 'MemberExpression' || node.callee.computed) return;
        if (node.callee.property.type !== 'Identifier') return;
        const matcher = node.callee.property.name;
        const negated = isNegatedExpect(node.callee);
        const actual = unwrapExpectArg(node.callee);
        if (!actual) return;

        if (!negated && matcher === 'toBeNull' && staticLiteralKey(actual) === 'null') {
          context.report({ node, messageId: 'tautology' });
          return;
        }
        if (!negated && matcher === 'toBeUndefined' && staticLiteralKey(actual) === 'undefined') {
          context.report({ node, messageId: 'tautology' });
          return;
        }
        if (
          (!negated && matcher === 'toBeTruthy' && staticLiteralKey(actual) === 'boolean:true') ||
          (negated && matcher === 'toBeFalsy' && staticLiteralKey(actual) === 'boolean:true')
        ) {
          context.report({ node, messageId: 'tautology' });
          return;
        }
        if (
          (!negated && matcher === 'toBeFalsy' && staticLiteralKey(actual) === 'boolean:false') ||
          (negated && matcher === 'toBeTruthy' && staticLiteralKey(actual) === 'boolean:false')
        ) {
          context.report({ node, messageId: 'tautology' });
          return;
        }

        if (!EQUALITY_MATCHERS.has(matcher) || negated || node.arguments.length !== 1) return;
        const expected = node.arguments[0];
        if (!expected) return;

        const actualLit = staticLiteralKey(actual);
        const expectedLit = staticLiteralKey(expected);
        if (actualLit !== null && expectedLit !== null && actualLit === expectedLit) {
          context.report({ node, messageId: 'tautology' });
          return;
        }

        if (
          actual.type === 'Identifier' &&
          expected.type === 'Identifier' &&
          actual.name === expected.name
        ) {
          context.report({ node, messageId: 'tautology' });
        }
      },
    };
  },
});
