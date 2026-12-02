/** @jest-config-loader esbuild-register */

import base from './jest.config.ts';

export default {
  ...base,
  testMatch: ['<rootDir>/proof/benchmark-web-mint.test.ts'],
  setupFilesAfterEnv: [],
};
