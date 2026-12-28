import { eslintCompatPlugin } from '@oxlint/plugins';

import { noUnboundedBodyReadRule } from './rules/no-unbounded-body-read.ts';

/** Oxlint rules that keep cloned upstream response reads bounded. */
const clonedUpstreamResponsePlugin = eslintCompatPlugin({
  meta: { name: 'cloned-upstream-response' },
  rules: {
    'no-unbounded-body-read': noUnboundedBodyReadRule,
  },
});

export default clonedUpstreamResponsePlugin;
