import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireUtf8ByteLengthRule } from './rules/require-utf8-byte-length.ts';

/** Oxlint rule that requires UTF-8 byte-length validation on byte-bounded Zod strings. */
const zodUtf8MaxPlugin = eslintCompatPlugin({
  meta: { name: 'zod-utf8-max' },
  rules: {
    'require-utf8-byte-length': requireUtf8ByteLengthRule,
  },
});

export default zodUtf8MaxPlugin;
