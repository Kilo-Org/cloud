import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireRefusalCopyRule } from './rules/require-refusal-copy.ts';

/** Oxlint rules that keep mobile mutation failure toasts behind the shared refusal copy. */
const mobileRefusalToastPlugin = eslintCompatPlugin({
  meta: { name: 'mobile-refusal-toast' },
  rules: {
    'require-refusal-copy': requireRefusalCopyRule,
  },
});

export default mobileRefusalToastPlugin;
