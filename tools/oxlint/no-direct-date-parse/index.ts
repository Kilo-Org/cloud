import { eslintCompatPlugin } from '@oxlint/plugins';

import { noDirectDateParseRule } from './rules/no-direct-date-parse.ts';

/** Oxlint rule that keeps mobile timestamps on the shared parsing helpers. */
const noDirectDateParsePlugin = eslintCompatPlugin({
  meta: { name: 'no-direct-date-parse' },
  rules: {
    'no-direct-date-parse': noDirectDateParseRule,
  },
});

export default noDirectDateParsePlugin;
