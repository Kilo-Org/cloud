import { defineRule } from '@oxlint/plugins';
import type { ESTree } from '@oxlint/plugins';

const SELECTABLE_TEXT_ELEMENTS = new Set(['Text', 'RNText', 'Animated.Text']);
const CANONICAL_WRAPPER = /(?:^|[/\\])src[/\\]components[/\\]ui[/\\]selectable-text\.tsx$/u;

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
      readonly expression: { readonly type: string; readonly value?: unknown };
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

function isExplicitlyFalse(value: AttributeValue): boolean {
  if (value === null) return false;
  if (value.type === 'Literal') return value.value === false;
  if (value.type === 'JSXExpressionContainer') {
    const expression = unwrap(value.expression as unknown as ESTree.Expression);
    return expression.type === 'Literal' && expression.value === false;
  }
  return false;
}

/**
 * Require SelectableText from @/components/ui/selectable-text instead of setting
 * selectable on a raw Text, RNText, or Animated.Text element. On iOS a raw
 * selectable Text opens an empty edit menu and has no selection handles.
 */
export const noRawSelectableTextRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow selectable on raw Text, RNText, and Animated.Text elements unless it is literal false; use SelectableText from @/components/ui/selectable-text.',
    },
    messages: {
      rawSelectableText:
        'Use SelectableText from @/components/ui/selectable-text instead of setting selectable on a raw Text element; iOS Text selectable shows an empty edit menu and lacks selection handles.',
    },
  },
  createOnce(context) {
    return {
      JSXOpeningElement(node) {
        if (CANONICAL_WRAPPER.test(context.filename.replaceAll('\\', '/'))) return;
        const elementName = jsxName(node.name as unknown as JSXNameNode);
        if (elementName === null || !SELECTABLE_TEXT_ELEMENTS.has(elementName)) return;
        for (const attribute of node.attributes as unknown as readonly AttributeNode[]) {
          if (attribute.type !== 'JSXAttribute') continue;
          if (attribute.name.type !== 'JSXIdentifier' || attribute.name.name !== 'selectable') {
            continue;
          }
          if (isExplicitlyFalse(attribute.value)) continue;
          context.report({
            node: attribute as unknown as ESTree.Node,
            messageId: 'rawSelectableText',
          });
        }
      },
    };
  },
});
