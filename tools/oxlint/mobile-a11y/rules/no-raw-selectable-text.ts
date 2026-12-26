import { defineRule } from '@oxlint/plugins';

/**
 * Require mobile components to use SelectableText instead of a raw
 * `<Text selectable>` element, which cannot deliver text selection on iOS.
 */
export const noRawSelectableTextRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow raw <Text selectable> elements in mobile components; use SelectableText from @/components/ui/selectable-text.',
    },
    messages: {
      noRawSelectableText:
        'Use SelectableText from @/components/ui/selectable-text instead of <Text selectable>; only explicit selectable={false} is allowed on raw Text.',
    },
  },
  createOnce(context) {
    return {
      JSXOpeningElement(node) {
        if (node.name.type !== 'JSXIdentifier' || node.name.name !== 'Text') return;
        for (const attribute of node.attributes) {
          if (attribute.type !== 'JSXAttribute') continue;
          if (attribute.name.type !== 'JSXIdentifier' || attribute.name.name !== 'selectable') {
            continue;
          }
          const value = attribute.value;
          if (value !== null && value.type === 'JSXExpressionContainer') {
            const expression = value.expression;
            if (expression.type === 'Literal' && expression.value === false) continue;
          }
          context.report({ node: attribute, messageId: 'noRawSelectableText' });
        }
      },
    };
  },
});
