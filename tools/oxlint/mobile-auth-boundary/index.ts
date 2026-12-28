import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireTypedBoundaryErrorRule } from './rules/require-typed-boundary-error.ts';

/** Oxlint rules that require typed boundary errors in mobile auth modules. */
const mobileAuthBoundaryPlugin = eslintCompatPlugin({
  meta: { name: 'mobile-auth-boundary' },
  rules: {
    'require-typed-boundary-error': requireTypedBoundaryErrorRule,
  },
});

export default mobileAuthBoundaryPlugin;
