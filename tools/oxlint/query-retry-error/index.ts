import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireCanonicalNonRetryableCheckRule } from './rules/require-canonical-non-retryable-check.ts';

/** Oxlint rule that requires retry predicates to cover canonical non-retryable tRPC error codes. */
const queryRetryErrorPlugin = eslintCompatPlugin({
  meta: { name: 'query-retry-error' },
  rules: {
    'require-canonical-non-retryable-check': requireCanonicalNonRetryableCheckRule,
  },
});

export default queryRetryErrorPlugin;
