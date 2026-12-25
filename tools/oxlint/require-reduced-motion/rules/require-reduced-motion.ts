import { defineRule } from '@oxlint/plugins';
import type { ESTree } from '@oxlint/plugins';

const MOTION_PROPS = new Set(['entering', 'exiting', 'layout']);
const REDUCED_MOTION_IDENTIFIER = /reduced?motion/iu;

type JSXNameNode =
  | { readonly type: 'JSXIdentifier'; readonly name: string }
  | {
      readonly type: 'JSXMemberExpression';
      readonly object: JSXNameNode;
      readonly property: { readonly name: string };
    }
  | { readonly type: 'JSXNamespacedName' };

type AttributeValue =
  | { readonly type: 'Literal'; readonly value: unknown }
  | {
      readonly type: 'JSXExpressionContainer';
      readonly expression: ESTree.Expression | { readonly type: 'JSXEmptyExpression' };
    }
  | { readonly type: 'JSXElement' | 'JSXFragment' }
  | null;

type AttributeNode = {
  readonly type: string;
  readonly name: { readonly type: string; readonly name?: string };
  readonly value: AttributeValue;
};

function jsxName(name: JSXNameNode): string | null {
  if (name.type === 'JSXIdentifier') return name.name;
  if (name.type === 'JSXMemberExpression') {
    const object = jsxName(name.object);
    return object === null ? null : `${object}.${name.property.name}`;
  }
  return null;
}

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

type ReducedMotionPolarity = 'active' | 'inactive' | 'unknown';

function isReducedMotionReference(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') return REDUCED_MOTION_IDENTIFIER.test(target.name);
  return (
    target.type === 'MemberExpression' &&
    !target.computed &&
    target.property.type === 'Identifier' &&
    REDUCED_MOTION_IDENTIFIER.test(target.property.name)
  );
}

/** Truth value of an expression when reduced motion is enabled. */
function reducedMotionPolarity(expression: ESTree.Expression): ReducedMotionPolarity {
  const target = unwrap(expression);
  if (isReducedMotionReference(target)) return 'active';
  if (target.type === 'UnaryExpression' && target.operator === '!') {
    const inner = reducedMotionPolarity(target.argument as ESTree.Expression);
    if (inner === 'active') return 'inactive';
    if (inner === 'inactive') return 'active';
    return 'unknown';
  }
  if (target.type === 'LogicalExpression') {
    const left = reducedMotionPolarity(target.left);
    const right = reducedMotionPolarity(target.right);
    if (target.operator === '&&') {
      if (left === 'inactive' || right === 'inactive') return 'inactive';
      if (left === 'active' && right === 'active') return 'active';
      return 'unknown';
    }
    if (target.operator === '||') {
      if (left === 'active' || right === 'active') return 'active';
      if (left === 'inactive' && right === 'inactive') return 'inactive';
      return 'unknown';
    }
  }
  return 'unknown';
}

function isReducedMotionCall(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type !== 'CallExpression') return false;
  const callee = unwrap(target.callee);
  if (callee.type !== 'Identifier' || callee.name !== 'selectReducedMotionEntrance') return false;
  const firstArgument = target.arguments[0];
  if (firstArgument === undefined || firstArgument.type === 'SpreadElement') return false;
  return reducedMotionPolarity(firstArgument as ESTree.Expression) === 'active';
}

/**
 * Accept an expression when it is disabled outright, selects a reduced-motion
 * entrance, or branches on a reduced-motion identifier with the branch active
 * under reduced motion gated.
 */
function isReducedMotionGated(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type === 'Literal') return target.value === null;
  if (target.type === 'Identifier') return target.name === 'undefined';
  if (isReducedMotionCall(target)) return true;
  if (target.type === 'ConditionalExpression') {
    const polarity = reducedMotionPolarity(target.test);
    if (polarity === 'active') return isReducedMotionGated(target.consequent);
    if (polarity === 'inactive') return isReducedMotionGated(target.alternate);
    return isReducedMotionGated(target.consequent) && isReducedMotionGated(target.alternate);
  }
  if (target.type === 'LogicalExpression') {
    if (
      target.operator === '&&' &&
      (reducedMotionPolarity(target.left) === 'inactive' ||
        reducedMotionPolarity(target.right) === 'inactive')
    ) {
      return true;
    }
    return isReducedMotionGated(target.left) && isReducedMotionGated(target.right);
  }
  return false;
}

function isAnimatedElement(name: string | null): boolean {
  return name !== null && name.startsWith('Animated.');
}

/**
 * Require entering, exiting, and layout props on Animated.* elements to be
 * gated on the shared reduced-motion policy.
 */
export const requireReducedMotionRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require entering, exiting, and layout props on Animated.* elements to be gated on reduced motion via selectReducedMotionEntrance or a reducedMotion conditional.',
    },
    messages: {
      reducedMotionRequired:
        'Gate this Animated {{prop}} prop on reduced motion: use selectReducedMotionEntrance(reducedMotion, animation), a reducedMotion conditional returning undefined, or literal undefined/null.',
    },
  },
  createOnce(context) {
    return {
      JSXOpeningElement(node) {
        const elementName = jsxName(node.name as unknown as JSXNameNode);
        if (!isAnimatedElement(elementName)) return;
        for (const attribute of node.attributes as unknown as readonly AttributeNode[]) {
          if (attribute.type !== 'JSXAttribute') continue;
          if (attribute.name.type !== 'JSXIdentifier') continue;
          const prop = attribute.name.name;
          if (prop === undefined || !MOTION_PROPS.has(prop)) continue;
          const value = attribute.value;
          if (value === null) {
            context.report({
              node: attribute as unknown as ESTree.Node,
              messageId: 'reducedMotionRequired',
              data: { prop },
            });
            continue;
          }
          if (value.type !== 'JSXExpressionContainer') {
            context.report({
              node: attribute as unknown as ESTree.Node,
              messageId: 'reducedMotionRequired',
              data: { prop },
            });
            continue;
          }
          if (value.expression.type === 'JSXEmptyExpression') {
            context.report({
              node: attribute as unknown as ESTree.Node,
              messageId: 'reducedMotionRequired',
              data: { prop },
            });
            continue;
          }
          if (!isReducedMotionGated(value.expression)) {
            context.report({
              node: attribute as unknown as ESTree.Node,
              messageId: 'reducedMotionRequired',
              data: { prop },
            });
          }
        }
      },
    };
  },
});
