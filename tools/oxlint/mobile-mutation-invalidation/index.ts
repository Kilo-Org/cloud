import { eslintCompatPlugin } from '@oxlint/plugins';

import { noAwaitQueryInvalidationRule } from './rules/no-await-query-invalidation.ts';

/** Oxlint rules that keep mobile mutation terminal callbacks from awaiting query invalidation. */
const mobileMutationInvalidationPlugin = eslintCompatPlugin({
  meta: { name: 'mobile-mutation-invalidation' },
  rules: {
    'no-await-query-invalidation': noAwaitQueryInvalidationRule,
  },
});

export default mobileMutationInvalidationPlugin;
