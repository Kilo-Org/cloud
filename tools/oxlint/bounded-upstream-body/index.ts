import { eslintCompatPlugin } from '@oxlint/plugins';

import { noUnboundedClonedBodyReadRule } from './rules/no-unbounded-cloned-body-read.ts';

/** Oxlint rules that keep cloned upstream response body reads bounded. */
const boundedUpstreamBodyPlugin = eslintCompatPlugin({
  meta: { name: 'bounded-upstream-body' },
  rules: {
    'no-unbounded-cloned-body-read': noUnboundedClonedBodyReadRule,
  },
});

export default boundedUpstreamBodyPlugin;
