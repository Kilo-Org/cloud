import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireGenerationGuardRule } from './rules/require-generation-guard.ts';

/** Oxlint rules that keep mobile optimistic rollbacks owned by the latest mutation. */
const mobileOptimisticRollbackPlugin = eslintCompatPlugin({
  meta: { name: 'mobile-optimistic-rollback' },
  rules: {
    'require-generation-guard': requireGenerationGuardRule,
  },
});

export default mobileOptimisticRollbackPlugin;
