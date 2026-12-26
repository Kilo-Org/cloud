import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireLowercaseOrganizationUuidRule } from './rules/require-lowercase-organization-uuid.ts';

/** Oxlint rules that keep organization UUID inputs in canonical lowercase form. */
const organizationUuidNormalizationPlugin = eslintCompatPlugin({
  meta: { name: 'organization-uuid-normalization' },
  rules: {
    'require-lowercase-organization-uuid': requireLowercaseOrganizationUuidRule,
  },
});

export default organizationUuidNormalizationPlugin;
