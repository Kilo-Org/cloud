import { eslintCompatPlugin } from '@oxlint/plugins';

import { require408RetryableWith429Rule } from './rules/require-408-retryable-with-429.ts';

/** Oxlint rules that keep retryable HTTP status classifiers complete. */
const httpStatus408Plugin = eslintCompatPlugin({
  meta: { name: 'http-status-408' },
  rules: {
    'require-408-retryable-with-429': require408RetryableWith429Rule,
  },
});

export default httpStatus408Plugin;
