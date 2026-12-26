import { defineRule } from '@oxlint/plugins';
import type { ESTree } from '@oxlint/plugins';

const ANIMATION_PROPS = new Set(['entering', 'exiting', 'layout']);

function unwrap(expression: ESTree.Expression): ESTree.Expression {
  let current = expression;
  for (;;) {
    switch (current.type) {
      case 'ParenthesizedExpression':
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

function isUndefinedIdentifier(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  return target.type === 'Identifier' && target.name === 'undefined';
}

function isReducedMotionGuard(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type === 'CallExpression') {
    const callee = unwrap(target.callee);
    return callee.type === 'Identifier' && callee.name === 'selectReducedMotionEntrance';
  }
  if (target.type === 'ConditionalExpression') {
    return isUndefinedIdentifier(target.consequent) || isUndefinedIdentifier(target.alternate);
  }
  return false;
}

/**
 * Require Reanimated entering, exiting, and layout animations on Animated
 * elements to be gated by the shared reduced-motion policy.
 */
export const requireReducedMotionRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require Reanimated entering, exiting, and layout animations on <Animated.*> elements to be gated by reduced motion.',
    },
    messages: {
      requireReducedMotion:
        'Gate this {{prop}} animation with the shared reduced-motion policy: use selectReducedMotionEntrance(...) or a conditional that returns undefined when reduced motion is enabled.',
    },
  },
  createOnce(context) {
    return {
      JSXOpeningElement(node) {
        const name = node.name;
        if (name.type !== 'JSXMemberExpression') return;
        if (name.object.type !== 'JSXIdentifier' || name.object.name !== 'Animated') return;
        if (name.property.type !== 'JSXIdentifier') return;
        for (const attribute of node.attributes) {
          if (attribute.type !== 'JSXAttribute') continue;
          if (attribute.name.type !== 'JSXIdentifier') continue;
          const prop = attribute.name.name;
          if (!ANIMATION_PROPS.has(prop)) continue;
          const value = attribute.value;
          if (value !== null && value.type === 'JSXExpressionContainer') {
            const expression = value.expression;
            if (expression.type !== 'JSXEmptyExpression' && isReducedMotionGuard(expression)) {
              continue;
            }
          }
          context.report({ node: attribute, messageId: 'requireReducedMotion', data: { prop } });
        }
      },
    };
  },
});
