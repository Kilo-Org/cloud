import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireResponseBodyTeardownRule } from './rules/require-response-body-teardown.ts';

/** Oxlint rules that keep bounded fetch responses from leaking unread bodies on early exits. */
const fetchResponseBodyPlugin = eslintCompatPlugin({
  meta: { name: 'fetch-response-body' },
  rules: {
    'require-response-body-teardown': requireResponseBodyTeardownRule,
  },
});

export default fetchResponseBodyPlugin;
