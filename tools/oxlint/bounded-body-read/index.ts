import { eslintCompatPlugin } from '@oxlint/plugins';

import { noUnboundedBodyReadRule } from './rules/no-unbounded-body-read.ts';

/** Oxlint rules that keep HTTP request and response body reads bounded. */
const boundedBodyReadPlugin = eslintCompatPlugin({
  meta: { name: 'bounded-body-read' },
  rules: {
    'no-unbounded-body-read': noUnboundedBodyReadRule,
  },
});

export default boundedBodyReadPlugin;
