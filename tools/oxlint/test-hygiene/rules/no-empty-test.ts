import { defineRule } from '@oxlint/plugins';

import type { ESTree } from '@oxlint/plugins';

const TEST_CALLEES = new Set(['it', 'test']);
const SKIPPED_MODIFIERS = new Set(['skip', 'todo', 'fixme']);

function isActiveTestCall(callee: ESTree.Expression): boolean {
  if (callee.type === 'Identifier') return TEST_CALLEES.has(callee.name);
  if (
    callee.type === 'MemberExpression' &&
    !callee.computed &&
    callee.property.type === 'Identifier'
  ) {
    if (SKIPPED_MODIFIERS.has(callee.property.name)) return false;
    return isActiveTestCall(callee.object);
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
        if (!isActiveTestCall(node.callee)) return;
        const callback = node.arguments[1];
        if (!callback) return;
        if (
          (callback.type === 'ArrowFunctionExpression' || callback.type === 'FunctionExpression') &&
          callback.body.type === 'BlockStatement' &&
          callback.body.body.length === 0
        ) {
          context.report({ node: callback.body, messageId: 'emptyTest' });
        }
      },
    };
  },
});
