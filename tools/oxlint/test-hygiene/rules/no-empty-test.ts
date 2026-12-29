import { defineRule } from '@oxlint/plugins';

import type { ESTree } from '@oxlint/plugins';

const TEST_CALLEES = new Set(['it', 'test']);
const ACTIVE_MODIFIERS = new Set(['only', 'concurrent', 'sequential', 'fails']);
const PARAMETERIZED_MODIFIERS = new Set(['each', 'for']);

function isActiveTestCallee(callee: ESTree.Expression): boolean {
  if (callee.type === 'Identifier') return TEST_CALLEES.has(callee.name);
  if (
    callee.type === 'MemberExpression' &&
    !callee.computed &&
    callee.property.type === 'Identifier'
  ) {
    if (!ACTIVE_MODIFIERS.has(callee.property.name)) return false;
    return isActiveTestCallee(callee.object);
  }
  if (
    callee.type === 'CallExpression' &&
    callee.callee.type === 'MemberExpression' &&
    !callee.callee.computed &&
    callee.callee.property.type === 'Identifier' &&
    PARAMETERIZED_MODIFIERS.has(callee.callee.property.name)
  ) {
    return isActiveTestCallee(callee.callee.object);
  }
  return false;
}

/** Reject test() / it() blocks whose callback body has zero statements. */
export const noEmptyTestRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description: 'Disallow empty test()/it() callbacks that pass without executing any code.',
    },
    messages: {
      emptyTest:
        'Test callback body is empty; add a behavioral assertion, use .todo(), or delete the test.',
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        if (node.callee.type === 'Super' || node.callee.type === 'V8IntrinsicExpression') return;
        if (!isActiveTestCallee(node.callee)) return;
        const callback = node.arguments.find(
          arg => arg.type === 'ArrowFunctionExpression' || arg.type === 'FunctionExpression'
        );
        if (!callback) return;
        if (callback.body.type === 'BlockStatement' && callback.body.body.length === 0) {
          context.report({ node: callback.body, messageId: 'emptyTest' });
        }
      },
    };
  },
});
