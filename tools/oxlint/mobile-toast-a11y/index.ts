import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireAnnouncingToastRule } from './rules/require-announcing-toast.ts';

/** Oxlint rules that keep consequential mobile toasts visible and announced. */
const mobileToastA11yPlugin = eslintCompatPlugin({
  meta: { name: 'mobile-toast-a11y' },
  rules: {
    'require-announcing-toast': requireAnnouncingToastRule,
  },
});

export default mobileToastA11yPlugin;
