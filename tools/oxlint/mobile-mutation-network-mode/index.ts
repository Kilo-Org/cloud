import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireNetworkModeRule } from './rules/require-network-mode.ts';

/** Oxlint rules that require explicit offline behavior on mobile mutations. */
const mobileMutationNetworkModePlugin = eslintCompatPlugin({
  meta: { name: 'mobile-mutation-network-mode' },
  rules: {
    'require-network-mode': requireNetworkModeRule,
  },
});

export default mobileMutationNetworkModePlugin;
