import { eslintCompatPlugin } from '@oxlint/plugins';

import { noUnboundedResponseBodyRule } from './rules/no-unbounded-response-body.ts';

/** Oxlint rules that keep upstream HTTP responses from being read without a byte bound. */
const noUnboundedResponseBodyPlugin = eslintCompatPlugin({
  meta: { name: 'no-unbounded-response-body' },
  rules: {
    'no-unbounded-response-body': noUnboundedResponseBodyRule,
  },
});

export default noUnboundedResponseBodyPlugin;
