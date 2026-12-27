import { eslintCompatPlugin } from '@oxlint/plugins';

import { noAwaitedInvalidationRule } from './rules/no-awaited-invalidation.ts';

/** Oxlint rules that keep mobile mutation terminal callbacks from pinning refetch settlement. */
const mobileMutationTerminalInvalidationPlugin = eslintCompatPlugin({
  meta: { name: 'mobile-mutation-terminal-invalidation' },
  rules: {
    'no-awaited-invalidation': noAwaitedInvalidationRule,
  },
});

export default mobileMutationTerminalInvalidationPlugin;
