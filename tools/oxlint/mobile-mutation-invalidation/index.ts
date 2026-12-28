import { eslintCompatPlugin } from '@oxlint/plugins';

import { noAwaitedInvalidationRule } from './rules/no-awaited-invalidation.ts';

/** Oxlint rules that keep mobile mutation settlement independent of query refetches. */
const mobileMutationInvalidationPlugin = eslintCompatPlugin({
  meta: { name: 'mobile-mutation-invalidation' },
  rules: {
    'no-awaited-invalidation': noAwaitedInvalidationRule,
  },
});

export default mobileMutationInvalidationPlugin;
