import { accessSync, constants, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import blacksmith from '@useblacksmith/vitest';
import { defineConfig } from 'vitest/config';

import mountedConfig from './vitest.mounted.config';
import pureConfig from './vitest.pure.config';
import MobileTimingSequencer from './vitest-timing-sequencer';

const useBlacksmithTestSelection =
  process.env.BLACKSMITH_TEST_SELECTION === '1' ||
  (process.env.GITHUB_ACTIONS === 'true' && process.env.BLACKSMITH_TEST_SELECTION !== '0');

const FS_READ_TEST_RE =
  /\b(?:readFileSync|readdirSync|existsSync|statSync|lstatSync|readFile|readdir)\b|from\s+['"](?:node:)?fs(?:\/promises)?['"]/;

/**
 * Map only tests that read non-imported source files via `node:fs` to `src/**`,
 * keeping the ~96% pure import-graph unit tests eligible for warm Blacksmith
 * selective skipping on incremental `src/` edits.
 */
function buildFsReadingDependencies(rootDir: string): Record<string, string[]> {
  const deps: Record<string, string[]> = {
    'e2e/**/*.test.ts': ['e2e/**'],
    'modules/**/*.test.ts': ['src/**', 'modules/**', 'plugins/**', 'scripts/**'],
    'plugins/**/*.test.ts': ['src/**', 'modules/**', 'plugins/**', 'scripts/**'],
    'scripts/**/*.test.ts': [
      'src/**',
      'modules/**',
      'plugins/**',
      'scripts/**',
      'tools/**',
      'metro.config.js',
    ],
  };
  const stack = [join(rootDir, 'src')];
  while (stack.length > 0) {
    const dir = stack.pop();
    if (!dir) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (/\.test\.[cm]?[jt]sx?$/.test(entry.name)) {
        if (FS_READ_TEST_RE.test(readFileSync(fullPath, 'utf8'))) {
          deps[relative(rootDir, fullPath).replaceAll('\\', '/')] = ['src/**'];
        }
      }
    }
  }
  return deps;
}

const configRootDir = fileURLToPath(new URL('.', import.meta.url));
const KWF_TRANSFORM_CACHE_ROOT = '/cache/kwf-transforms';
// Native KWF tasks bind an OverlayFS transform cache at the fixed root below
// and set KWF_NATIVE=1 only after the mount is active and writable. The root
// fsModuleCachePath is inherited by both projects (Vitest falls back to the
// root cache and keeps the workspace metadata file there) unless one overrides it.
function resolveKwfTransformCacheDir(): string | undefined {
  if (process.env.KWF_NATIVE !== '1') return undefined;
  const configured = process.env.KWF_TRANSFORM_CACHE_DIR ?? KWF_TRANSFORM_CACHE_ROOT;
  if (typeof configured !== 'string' || !isAbsolute(configured)) return undefined;
  const root = resolve(configured);
  const familyDir = join(root, 'mobile');
  try {
    const rootStats = lstatSync(root);
    if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) return undefined;
    accessSync(root, constants.W_OK | constants.X_OK);
    try {
      const familyStats = lstatSync(familyDir);
      if (familyStats.isSymbolicLink() || !familyStats.isDirectory()) return undefined;
      accessSync(familyDir, constants.W_OK | constants.X_OK);
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') {
        return undefined;
      }
    }
    return familyDir;
  } catch {
    return undefined;
  }
}
const kwfTransformCacheDir = resolveKwfTransformCacheDir();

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
            ...buildFsReadingDependencies(configRootDir),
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
