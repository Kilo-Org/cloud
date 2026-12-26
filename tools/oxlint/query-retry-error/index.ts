import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireCanonicalNonRetryableCodesRule } from './rules/require-canonical-non-retryable-codes.ts';

/** Oxlint rules that keep React Query retry predicates aligned with canonical tRPC errors. */
const queryRetryErrorPlugin = eslintCompatPlugin({
  meta: { name: 'query-retry-error' },
  rules: {
    'require-canonical-non-retryable-codes': requireCanonicalNonRetryableCodesRule,
  },
});

export default queryRetryErrorPlugin;
