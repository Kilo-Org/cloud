import { defineRule } from '@oxlint/plugins';
import type { ESTree } from '@oxlint/plugins';

const RAW_TEXT_COMPONENTS = new Set(['Text', 'RNText']);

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

function isStaticFalse(expression: ESTree.Expression): boolean {
  const target = unwrapExpression(expression);
  return target.type === 'Literal' && typeof target.value === 'boolean' && !target.value;
}

function propName(attribute: ESTree.JSXAttribute): string | null {
  return attribute.name.type === 'JSXIdentifier' ? attribute.name.name : null;
}

function allowsSelection(attribute: ESTree.JSXAttribute): boolean {
  const value = attribute.value;
  if (value === null || value.type !== 'JSXExpressionContainer') return false;
  if (value.expression.type === 'JSXEmptyExpression') return false;
  return isStaticFalse(value.expression);
}

/**
 * Require mobile text selection to route through SelectableText instead of a
 * raw Text or RNText `selectable` prop, which cannot present the iOS callout.
 */
export const noRawSelectableTextRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow raw Text and RNText elements whose selectable prop is not statically false; use SelectableText so iOS selection presents the platform callout.',
    },
    messages: {
      rawSelectableText:
        'Render SelectableText instead of a raw selectable Text; raw `Text selectable` cannot present the iOS selection callout.',
    },
  },
  createOnce(context) {
    return {
      JSXOpeningElement(node) {
        if (node.name.type !== 'JSXIdentifier' || !RAW_TEXT_COMPONENTS.has(node.name.name)) return;
        const selectableAttribute = node.attributes.find(
          attribute => attribute.type === 'JSXAttribute' && propName(attribute) === 'selectable'
        );
        if (selectableAttribute?.type !== 'JSXAttribute') return;
        if (allowsSelection(selectableAttribute)) return;
        context.report({ node, messageId: 'rawSelectableText' });
      },
    };
  },
});
