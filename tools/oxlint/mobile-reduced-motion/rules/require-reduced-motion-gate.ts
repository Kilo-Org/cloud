import { defineRule } from '@oxlint/plugins';
import type { ESTree } from '@oxlint/plugins';

const MOTION_PROPERTIES = new Set(['entering', 'exiting', 'layout']);

function unwrapExpression(expression: ESTree.Expression): ESTree.Expression {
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

function propName(attribute: ESTree.JSXAttribute): string | null {
  return attribute.name.type === 'JSXIdentifier' ? attribute.name.name : null;
}

function isSelectReducedMotionEntranceCallee(callee: ESTree.Expression): boolean {
  const target = unwrapExpression(callee);
  if (target.type === 'Identifier') return target.name === 'selectReducedMotionEntrance';
  if (target.type !== 'MemberExpression') return false;
  if (!target.computed) {
    return (
      target.property.type === 'Identifier' &&
      target.property.name === 'selectReducedMotionEntrance'
    );
  }
  return (
    target.property.type === 'Literal' &&
    typeof target.property.value === 'string' &&
    target.property.value === 'selectReducedMotionEntrance'
  );
}

function isGatedExpression(expression: ESTree.Expression): boolean {
  const target = unwrapExpression(expression);
  if (target.type === 'Identifier' && target.name === 'undefined') return true;
  if (target.type === 'UnaryExpression' && target.operator === 'void') return true;
  if (target.type === 'CallExpression') {
    return isSelectReducedMotionEntranceCallee(target.callee);
  }
  if (target.type === 'ConditionalExpression') {
    return isGatedExpression(target.consequent) || isGatedExpression(target.alternate);
  }
  return false;
}

function isGatedAttribute(attribute: ESTree.JSXAttribute): boolean {
  const value = attribute.value;
  if (value === null || value.type !== 'JSXExpressionContainer') return false;
  if (value.expression.type === 'JSXEmptyExpression') return false;
  return isGatedExpression(value.expression);
}

/**
 * Require Reanimated `entering`, `exiting`, and `layout` props on Animated
 * components to be gated by the shared reduced-motion policy.
 */
export const requireReducedMotionGateRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require Animated.* entering, exiting, and layout props to be gated with selectReducedMotionEntrance(...) or an undefined conditional branch.',
    },
    messages: {
      ungatedMotion:
        'Gate Animated.{{properties}} with selectReducedMotionEntrance(...) or an undefined conditional branch so reduced motion is honored.',
    },
  },
  createOnce(context) {
    return {
      JSXOpeningElement(node) {
        if (
          node.name.type !== 'JSXMemberExpression' ||
          node.name.object.type !== 'JSXIdentifier' ||
          node.name.object.name !== 'Animated'
        ) {
          return;
        }
        const offending: string[] = [];
        for (const attribute of node.attributes) {
          if (attribute.type !== 'JSXAttribute') continue;
          const name = propName(attribute);
          if (name === null || !MOTION_PROPERTIES.has(name)) continue;
          if (!isGatedAttribute(attribute)) offending.push(name);
        }
        if (offending.length === 0) return;
        context.report({
          node,
          messageId: 'ungatedMotion',
          data: { properties: offending.join(', ') },
        });
      },
    };
  },
});
