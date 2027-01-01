import { createKfactoryViewerPlaywrightConfig } from './tests/kfactory-viewer/playwright-config';

export default createKfactoryViewerPlaywrightConfig(({ mode }) => ({
  testDir: './tests/kfactory-viewer',
  testMatch: mode === 'enabled' ? /viewer\.spec\.ts/ : /access-variants\.spec\.ts/,
  timeout: 120_000,
  expect: { timeout: 15_000 },
}));
