import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireAbortDeadlineRule } from './rules/require-abort-deadline.ts';

/** Oxlint rules that require outbound fetch calls to carry an abort deadline. */
const outboundFetchDeadlinePlugin = eslintCompatPlugin({
  meta: { name: 'outbound-fetch-deadline' },
  rules: {
    'require-abort-deadline': requireAbortDeadlineRule,
  },
});

export default outboundFetchDeadlinePlugin;
