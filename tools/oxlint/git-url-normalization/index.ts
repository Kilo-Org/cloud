import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireCaseInsensitiveGitSuffixRule } from './rules/require-case-insensitive-git-suffix.ts';
import { requireLowercaseGitHostRule } from './rules/require-lowercase-git-host.ts';

/** Oxlint rules that keep git URL helpers case-normalized for hosts and suffixes. */
const gitUrlNormalizationPlugin = eslintCompatPlugin({
  meta: { name: 'git-url-normalization' },
  rules: {
    'require-case-insensitive-git-suffix': requireCaseInsensitiveGitSuffixRule,
    'require-lowercase-git-host': requireLowercaseGitHostRule,
  },
});

export default gitUrlNormalizationPlugin;
