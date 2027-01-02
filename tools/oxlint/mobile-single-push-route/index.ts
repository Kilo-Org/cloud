import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireSinglePushRouteRule } from './rules/require-single-push-route.ts';

/** Oxlint rules that keep mobile press-handler navigation guarded against double taps. */
const mobileSinglePushRoutePlugin = eslintCompatPlugin({
  meta: { name: 'mobile-single-push-route' },
  rules: {
    'require-single-push-route': requireSinglePushRouteRule,
  },
});

export default mobileSinglePushRoutePlugin;
