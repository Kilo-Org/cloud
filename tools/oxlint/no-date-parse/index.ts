import { eslintCompatPlugin } from '@oxlint/plugins';

import { noDateParseRule } from './rules/no-date-parse.ts';

/** Oxlint rules that require shared timestamp helpers instead of direct Date.parse calls or raw timestamp Date construction. */
const noDateParsePlugin = eslintCompatPlugin({
  meta: { name: 'no-date-parse' },
  rules: {
    'no-date-parse': noDateParseRule,
  },
});

export default noDateParsePlugin;
