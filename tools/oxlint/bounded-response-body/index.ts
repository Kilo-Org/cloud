import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireBoundedReadRule } from './rules/require-bounded-read.ts';

/** Oxlint rules that keep cloned upstream HTTP responses from being read without bounds. */
const boundedResponseBodyPlugin = eslintCompatPlugin({
  meta: { name: 'bounded-response-body' },
  rules: {
    'require-bounded-read': requireBoundedReadRule,
  },
});

export default boundedResponseBodyPlugin;
