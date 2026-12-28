import { eslintCompatPlugin } from '@oxlint/plugins';

import { noJsonStringifyEqualityRule } from './rules/no-json-stringify-equality.ts';

/** Oxlint rules that reject structural equality checks built from paired JSON serialization. */
const noJsonStringifyEqualityPlugin = eslintCompatPlugin({
  meta: { name: 'no-json-stringify-equality' },
  rules: {
    'no-json-stringify-equality': noJsonStringifyEqualityRule,
  },
});

export default noJsonStringifyEqualityPlugin;
