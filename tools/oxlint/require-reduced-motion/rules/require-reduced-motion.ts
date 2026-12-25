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

function isAstNode(value: unknown): value is ESTree.Node {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { type?: unknown }).type === 'string'
  );
}

function containsReducedMotionIdentifier(node: ESTree.Node): boolean {
  if (node.type === 'Identifier' && REDUCED_MOTION_IDENTIFIER.test(node.name)) {
    return true;
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === 'parent') continue;
    if (Array.isArray(value)) {
      if (value.some(item => isAstNode(item) && containsReducedMotionIdentifier(item))) {
        return true;
      }
      continue;
    }
    if (isAstNode(value) && containsReducedMotionIdentifier(value)) {
      return true;
    }
  }
  return false;
}

function isReducedMotionCall(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type !== 'CallExpression') return false;
  const callee = unwrap(target.callee);
  return callee.type === 'Identifier' && callee.name === 'selectReducedMotionEntrance';
}

function isNegatedReducedMotion(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  return (
    target.type === 'UnaryExpression' &&
    target.operator === '!' &&
    containsReducedMotionIdentifier(target.argument)
  );
}

/**
 * Accept an expression when it is disabled outright, selects a reduced-motion
 * entrance, or branches on a reduced-motion identifier.
 */
function isReducedMotionGated(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type === 'Literal') return target.value === null;
  if (target.type === 'Identifier') return target.name === 'undefined';
  if (isReducedMotionCall(target)) return true;
  if (target.type === 'ConditionalExpression') {
    if (containsReducedMotionIdentifier(target.test)) return true;
    return isReducedMotionGated(target.consequent) && isReducedMotionGated(target.alternate);
  }
  if (target.type === 'LogicalExpression') {
    if (target.operator === '&&' && isNegatedReducedMotion(target.left)) return true;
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
