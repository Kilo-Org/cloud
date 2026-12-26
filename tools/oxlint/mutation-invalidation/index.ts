import { eslintCompatPlugin } from '@oxlint/plugins';

import { noAwaitedInvalidationRule } from './rules/no-awaited-invalidation.ts';

/** Oxlint rules that keep TanStack Query mutations from pinning on refetches. */
const mutationInvalidationPlugin = eslintCompatPlugin({
  meta: { name: 'mutation-invalidation' },
  rules: {
    'no-awaited-invalidation': noAwaitedInvalidationRule,
  },
});

export default mutationInvalidationPlugin;
