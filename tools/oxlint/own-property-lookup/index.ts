import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireOwnPropertyGuardRule } from './rules/require-own-property-guard.ts';

/** Oxlint rule that requires own-property guards on dynamic plain-object dictionary reads. */
const ownPropertyLookupPlugin = eslintCompatPlugin({
  meta: { name: 'own-property-lookup' },
  rules: {
    'require-own-property-guard': requireOwnPropertyGuardRule,
  },
});

export default ownPropertyLookupPlugin;
