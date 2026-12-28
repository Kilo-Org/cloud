import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireCauseChainInspectionRule } from './rules/require-cause-chain-inspection.ts';

/** Oxlint rules that keep PostgreSQL unique-constraint checks cause-chain aware. */
const uniqueConstraintCauseChainPlugin = eslintCompatPlugin({
  meta: { name: 'unique-constraint-cause-chain' },
  rules: {
    'require-cause-chain-inspection': requireCauseChainInspectionRule,
  },
});

export default uniqueConstraintCauseChainPlugin;
