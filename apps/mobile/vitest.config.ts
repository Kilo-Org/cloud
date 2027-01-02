import { fileURLToPath } from 'node:url';
import blacksmith from '@useblacksmith/vitest';
import { defineConfig } from 'vitest/config';

import { buildMobileFsReadingDependencies } from '../../scripts/ci/mobile-fs-reading-tests.mjs';
import { resolveNativeTransformCacheDir } from '../../scripts/ci/native-transform-cache.mjs';
import mountedConfig from './vitest.mounted.config';
import pureConfig from './vitest.pure.config';
import MobileTimingSequencer from './vitest-timing-sequencer';

const useBlacksmithTestSelection =
  process.env.BLACKSMITH_TEST_SELECTION === '1' ||
  (process.env.GITHUB_ACTIONS === 'true' && process.env.BLACKSMITH_TEST_SELECTION !== '0');

const configRootDir = fileURLToPath(new URL('.', import.meta.url));
// The root fsModuleCachePath is inherited by both projects (Vitest falls back
// to the root cache and keeps the workspace metadata file there) unless one
// overrides it.
const kwfTransformCacheDir = resolveNativeTransformCacheDir('mobile');

export default defineConfig({
  plugins: useBlacksmithTestSelection
    ? [
        blacksmith({
          dependencies: {
            // pnpm patches modify packages at unchanged versions, which runtime
            // package tracking cannot detect. Globs resolve from this config root.
            '**': [
              '../../patches/**',
              '../../pnpm-workspace.yaml',
              '.env',
              'app.config.ts',
              'drizzle/**',
              'index.js',
              'modules/**',
              'plugins/**',
              'scripts/assert-expo-config.mjs',
              'scripts/fixtures/**',
              'src/global.css',
              'targets/**',
            ],
            ...buildMobileFsReadingDependencies(configRootDir),
            // Drift guard reads the web fixture and vendored mermaid asset
            // outside src/. Keep it as an explicit key here so
            // scripts/affected-workspaces.mjs attributes the apps/web glob to
            // this one test file instead of turning all of apps/web into a
            // whole-workspace reader edge for apps/mobile.
            'src/components/agents/markdown-mermaid-host.test.ts': [
              'src/**',
              '../../apps/web/tests/mobile-mermaid-host/**',
              'assets/vendor/mermaid-*',
            ],
          },
        }),
      ]
    : [],
  test: {
    ...(kwfTransformCacheDir ? { fsModuleCachePath: kwfTransformCacheDir } : {}),
    // Duration-weighted sharding over the checked-in timing manifest keeps
    // the 24 CI shards balanced instead of letting slow suites pile into the
    // tail shards. @useblacksmith/vitest wraps this root sequencer in its own
    // stable-shards wrapper when selective execution is active.
    sequence: {
      sequencer: MobileTimingSequencer,
    },
    // Pass imported project objects (not string file paths) so @useblacksmith/vitest
    // attaches its transform and configureVitest hooks to both Vitest 5 projects.
    projects: [pureConfig, mountedConfig],
  },
});
