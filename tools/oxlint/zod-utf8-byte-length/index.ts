import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireUtf8ByteLengthRule } from './rules/require-utf8-byte-length.ts';

/** Oxlint rules that require byte-bounded Zod strings to validate UTF-8 byte length. */
const zodUtf8ByteLengthPlugin = eslintCompatPlugin({
  meta: { name: 'zod-utf8-byte-length' },
  rules: {
    'require-utf8-byte-length': requireUtf8ByteLengthRule,
  },
});

export default zodUtf8ByteLengthPlugin;
