import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireGenerationGuardRule } from './rules/require-generation-guard.ts';

/** Oxlint rules that keep optimistic cache rollbacks guarded by mutation generations. */
const optimisticRollbackPlugin = eslintCompatPlugin({
  meta: { name: 'optimistic-rollback' },
  rules: {
    'require-generation-guard': requireGenerationGuardRule,
  },
});

export default optimisticRollbackPlugin;
