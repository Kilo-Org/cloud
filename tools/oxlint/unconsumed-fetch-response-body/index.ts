import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireBodyCancelOnEarlyExitRule } from './rules/require-body-cancel-on-early-exit.ts';

/** Oxlint rules that keep awaited fetch response bodies from leaking on early exits. */
const unconsumedFetchResponseBodyPlugin = eslintCompatPlugin({
  meta: { name: 'unconsumed-fetch-response-body' },
  rules: {
    'require-body-cancel-on-early-exit': requireBodyCancelOnEarlyExitRule,
  },
});

export default unconsumedFetchResponseBodyPlugin;
