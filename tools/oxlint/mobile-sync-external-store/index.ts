import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireStableSubscribeRule } from './rules/require-stable-subscribe.ts';

/** Oxlint rules that keep mobile useSyncExternalStore subscriptions stable across renders. */
const mobileSyncExternalStorePlugin = eslintCompatPlugin({
  meta: { name: 'mobile-sync-external-store' },
  rules: {
    'require-stable-subscribe': requireStableSubscribeRule,
  },
});

export default mobileSyncExternalStorePlugin;
