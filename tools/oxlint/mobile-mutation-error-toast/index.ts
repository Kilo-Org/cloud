import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireRefusalCopyRule } from './rules/require-refusal-copy.ts';

/** Oxlint rules that keep mobile mutation error toasts on localized refusal copy. */
const mobileMutationErrorToastPlugin = eslintCompatPlugin({
  meta: { name: 'mobile-mutation-error-toast' },
  rules: {
    'require-refusal-copy': requireRefusalCopyRule,
  },
});

export default mobileMutationErrorToastPlugin;
