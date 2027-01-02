import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireListenerTryCatchRule } from './rules/require-listener-try-catch.ts';

/** Oxlint rules that keep mobile store listener notifications isolated. */
const mobileListenerIsolationPlugin = eslintCompatPlugin({
  meta: { name: 'mobile-listener-isolation' },
  rules: {
    'require-listener-try-catch': requireListenerTryCatchRule,
  },
});

export default mobileListenerIsolationPlugin;
