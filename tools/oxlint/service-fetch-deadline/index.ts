import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireAbortDeadlineRule } from './rules/require-abort-deadline.ts';

/** Oxlint rules that keep outbound service fetch calls bounded by an abort deadline. */
const serviceFetchDeadlinePlugin = eslintCompatPlugin({
  meta: { name: 'service-fetch-deadline' },
  rules: {
    'require-abort-deadline': requireAbortDeadlineRule,
  },
});

export default serviceFetchDeadlinePlugin;
