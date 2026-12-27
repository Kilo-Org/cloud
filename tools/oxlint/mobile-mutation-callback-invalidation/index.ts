import { eslintCompatPlugin } from '@oxlint/plugins';

import { noAwaitedInvalidationRule } from './rules/no-awaited-invalidation.ts';

/** Oxlint rules that keep mobile mutation callbacks from pinning on cache refreshes. */
const mobileMutationCallbackInvalidationPlugin = eslintCompatPlugin({
  meta: { name: 'mobile-mutation-callback-invalidation' },
  rules: {
    'no-awaited-invalidation': noAwaitedInvalidationRule,
  },
});

export default mobileMutationCallbackInvalidationPlugin;
