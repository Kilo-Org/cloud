import { defineRule } from '@oxlint/plugins';
import type { ESTree } from '@oxlint/plugins';

const TOUCH_TARGET_DP = 44;
const SPACING_SCALE_DP = 3.5;
const HEIGHT_CLASS_PATTERN = /^(?:min-)?h-(\d+(?:\.\d+)?)$/;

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

function collectStaticClasses(expression: ESTree.Expression, classes: string[]): void {
  const target = unwrapExpression(expression);
  switch (target.type) {
    case 'Literal':
      if (typeof target.value === 'string') classes.push(...target.value.split(/\s+/u));
      return;
    case 'TemplateLiteral':
      for (const quasi of target.quasis) {
        const text = quasi.value.cooked ?? quasi.value.raw;
        classes.push(...text.split(/\s+/u));
      }
      return;
    case 'ConditionalExpression':
      collectStaticClasses(target.consequent, classes);
      collectStaticClasses(target.alternate, classes);
      return;
    case 'LogicalExpression':
      collectStaticClasses(target.left, classes);
      collectStaticClasses(target.right, classes);
      return;
    case 'CallExpression':
      for (const argument of target.arguments) {
        if (argument.type === 'SpreadElement') {
          collectStaticClasses(argument.argument, classes);
        } else {
          collectStaticClasses(argument, classes);
        }
      }
      return;
    case 'ArrayExpression':
      for (const element of target.elements) {
        if (element === null) continue;
        if (element.type === 'SpreadElement') {
          collectStaticClasses(element.argument, classes);
        } else {
          collectStaticClasses(element, classes);
        }
      }
      return;
    default:
      return;
  }
}

function collectAttributeClasses(attribute: ESTree.JSXAttribute, classes: string[]): void {
  const value = attribute.value;
  if (value === null) return;
  if (value.type === 'Literal') {
    if (typeof value.value === 'string') classes.push(...value.value.split(/\s+/u));
    return;
  }
  if (value.type === 'JSXExpressionContainer' && value.expression.type !== 'JSXEmptyExpression') {
    collectStaticClasses(value.expression, classes);
  }
}

function attributeName(attribute: ESTree.JSXAttribute): string | null {
  return attribute.name.type === 'JSXIdentifier' ? attribute.name.name : null;
}

function subminimumHeightClasses(classes: readonly string[]): string[] {
  const offending = new Set<string>();
  for (const token of classes) {
    const match = HEIGHT_CLASS_PATTERN.exec(token);
    if (match === null) continue;
    const steps = match[1];
    if (steps === undefined) continue;
    if (Number(steps) * SPACING_SCALE_DP < TOUCH_TARGET_DP) {
      offending.add(token);
    }
  }
  return [...offending];
}

/** Reject Pressables whose static height class falls below the 44pt touch floor without hitSlop. */
export const noSubminimumPressableHeightRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow Pressables whose static NativeWind height classes resolve below the 44pt touch target without a hitSlop attribute.',
    },
    messages: {
      subminimumPressableHeight:
        'Pressable height class(es) {{classes}} resolve below the 44pt touch target. Add a hitSlop prop or use a height class of at least 13.',
    },
  },
  createOnce(context) {
    return {
      JSXOpeningElement(node) {
        if (node.name.type !== 'JSXIdentifier' || node.name.name !== 'Pressable') return;
        const hasHitSlop = node.attributes.some(
          attribute => attribute.type === 'JSXAttribute' && attributeName(attribute) === 'hitSlop'
        );
        if (hasHitSlop) return;
        const classes: string[] = [];
        for (const attribute of node.attributes) {
          if (attribute.type === 'JSXAttribute' && attributeName(attribute) === 'className') {
            collectAttributeClasses(attribute, classes);
          }
        }
        const offending = subminimumHeightClasses(classes);
        if (offending.length === 0) return;
        context.report({
          node,
          messageId: 'subminimumPressableHeight',
          data: { classes: offending.join(', ') },
        });
      },
    };
  },
});
