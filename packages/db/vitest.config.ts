/**
 * Allows running individual schema contract tests with Vitest as well as the package's Jest suite.
 * Jest tests import their globals from `@jest/globals`, which throws outside Jest, so the plugin
 * maps that import to the globals Vitest installs for the test file.
 */
const jestGlobalsShim = {
  name: 'jest-globals-shim',
  enforce: 'pre' as const,
  resolveId(id: string) {
    return id === '@jest/globals' ? '\0jest-globals' : null;
  },
  load(id: string) {
    if (id !== '\0jest-globals') return null;
    return [
      'const globals = globalThis;',
      'export const describe = globals.describe;',
      'export const expect = globals.expect;',
      'export const it = globals.it;',
      'export const test = globals.test;',
    ].join('\n');
  },
};

export default {
  plugins: [jestGlobalsShim],
  test: {
    globals: true,
  },
};
