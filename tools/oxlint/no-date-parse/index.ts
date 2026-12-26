import { eslintCompatPlugin } from '@oxlint/plugins';

import { noDateParseRule } from './rules/no-date-parse.ts';
import { requireParseTimestampRule } from './rules/require-parse-timestamp.ts';

/** Oxlint rules that require shared timestamp helpers instead of direct Date parsing or construction. */
const noDateParsePlugin = eslintCompatPlugin({
  meta: { name: 'no-date-parse' },
  rules: {
    'no-date-parse': noDateParseRule,
    'require-parse-timestamp': requireParseTimestampRule,
  },
});

export default noDateParsePlugin;
