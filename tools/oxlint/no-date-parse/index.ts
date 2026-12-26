import { eslintCompatPlugin } from '@oxlint/plugins';

import { noDateParseRule } from './rules/no-date-parse.ts';
import { noNewDateTimestampRule } from './rules/no-new-date-timestamp.ts';

/** Oxlint rules that require shared timestamp helpers instead of direct Date parsing. */
const noDateParsePlugin = eslintCompatPlugin({
  meta: { name: 'no-date-parse' },
  rules: {
    'no-date-parse': noDateParseRule,
    'no-new-date-timestamp': noNewDateTimestampRule,
  },
});

export default noDateParsePlugin;
