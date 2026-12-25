import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireDisposalBeforeReturnRule } from './rules/require-disposal-before-return.ts';

/** Oxlint rules that keep fetched response bodies from being abandoned on early returns. */
const responseBodyPlugin = eslintCompatPlugin({
  meta: { name: 'response-body' },
  rules: {
    'require-disposal-before-return': requireDisposalBeforeReturnRule,
  },
});

export default responseBodyPlugin;
