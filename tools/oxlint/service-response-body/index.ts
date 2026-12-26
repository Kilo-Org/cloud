import { eslintCompatPlugin } from '@oxlint/plugins';

import { noUnboundedBodyReadRule } from './rules/no-unbounded-body-read.ts';

/** Oxlint rules that keep upstream fetch response body reads bounded. */
const serviceResponseBodyPlugin = eslintCompatPlugin({
  meta: { name: 'service-response-body' },
  rules: {
    'no-unbounded-body-read': noUnboundedBodyReadRule,
  },
});

export default serviceResponseBodyPlugin;
