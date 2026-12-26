import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireCancelOnEarlyExitRule } from './rules/require-cancel-on-early-exit.ts';

/** Oxlint rules that keep unread fetch response bodies from leaking on early exits. */
const fetchResponseBodyPlugin = eslintCompatPlugin({
  meta: { name: 'fetch-response-body' },
  rules: {
    'require-cancel-on-early-exit': requireCancelOnEarlyExitRule,
  },
});

export default fetchResponseBodyPlugin;
