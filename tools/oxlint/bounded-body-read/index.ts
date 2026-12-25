import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireBoundedBodyReadRule } from './rules/require-bounded-body-read.ts';

/** Oxlint rules that keep request and response body reads bounded. */
const boundedBodyReadPlugin = eslintCompatPlugin({
  meta: { name: 'bounded-body-read' },
  rules: {
    'require-bounded-body-read': requireBoundedBodyReadRule,
  },
});

export default boundedBodyReadPlugin;
