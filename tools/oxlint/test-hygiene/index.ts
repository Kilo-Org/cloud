import { eslintCompatPlugin } from '@oxlint/plugins';

import { noEmptyTestRule } from './rules/no-empty-test.ts';
import { noTautologicalExpectRule } from './rules/no-tautological-expect.ts';

/** Deterministic Oxlint rules that reject cannot-fail and zero-signal tests. */
const testHygienePlugin = eslintCompatPlugin({
  meta: { name: 'test-hygiene' },
  rules: {
    'no-empty-test': noEmptyTestRule,
    'no-tautological-expect': noTautologicalExpectRule,
  },
});

export default testHygienePlugin;
