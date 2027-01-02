import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireGuardedRouteJsonRule } from './rules/require-guarded-route-json.ts';

/** Oxlint rules that require route handler JSON parsing to handle failures. */
const guardedRouteJsonPlugin = eslintCompatPlugin({
  meta: { name: 'guarded-route-json' },
  rules: {
    'require-guarded-route-json': requireGuardedRouteJsonRule,
  },
});

export default guardedRouteJsonPlugin;
