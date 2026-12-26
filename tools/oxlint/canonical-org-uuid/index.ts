import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireLowercaseOrgUuidRule } from './rules/require-lowercase-org-uuid.ts';

/** Oxlint rules that keep organization UUID input schemas canonical lowercase. */
const canonicalOrgUuidPlugin = eslintCompatPlugin({
  meta: { name: 'canonical-org-uuid' },
  rules: {
    'require-lowercase-org-uuid': requireLowercaseOrgUuidRule,
  },
});

export default canonicalOrgUuidPlugin;
