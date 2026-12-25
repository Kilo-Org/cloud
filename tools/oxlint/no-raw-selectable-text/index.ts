import { eslintCompatPlugin } from '@oxlint/plugins';

import { noRawSelectableTextRule } from './rules/no-raw-selectable-text.ts';

/** Oxlint rules that require SelectableText instead of raw selectable Text elements. */
const noRawSelectableTextPlugin = eslintCompatPlugin({
  meta: { name: 'no-raw-selectable-text' },
  rules: {
    'no-raw-selectable-text': noRawSelectableTextRule,
  },
});

export default noRawSelectableTextPlugin;
