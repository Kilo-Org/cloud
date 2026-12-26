import { eslintCompatPlugin } from '@oxlint/plugins';

import { noRawSelectableTextRule } from './rules/no-raw-selectable-text.ts';

/** Oxlint rules that keep mobile text selection on the platform-safe path. */
const mobileSelectableTextPlugin = eslintCompatPlugin({
  meta: { name: 'mobile-selectable-text' },
  rules: {
    'no-raw-selectable-text': noRawSelectableTextRule,
  },
});

export default mobileSelectableTextPlugin;
