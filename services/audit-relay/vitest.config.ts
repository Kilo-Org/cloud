import { accessSync, constants, existsSync, statfsSync } from 'node:fs';
import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

const WARM_VITE_CACHE_ROOT = '/home/runner/actions-runner/_work/.kwf-jest-cache';
function resolveWarmCacheDir(): string | undefined {
  const isWarmSpot =
    process.env.KWF_WARM_RUNNER === '1' ||
    (process.env.RUNNER_NAME?.startsWith('kwf-spot-') ?? false);
  if (!isWarmSpot || !existsSync(WARM_VITE_CACHE_ROOT)) return undefined;
  try {
    accessSync(WARM_VITE_CACHE_ROOT, constants.W_OK);
    const fsStats = statfsSync(WARM_VITE_CACHE_ROOT);
    if (fsStats.blocks > 0 && fsStats.bavail / fsStats.blocks <= 0.2) return undefined;
    return `${WARM_VITE_CACHE_ROOT}/vite-audit-relay`;
  } catch {
    return undefined;
  }
}
const warmCacheDir = resolveWarmCacheDir();

export default defineConfig({
  ...(warmCacheDir ? { cacheDir: warmCacheDir } : {}),
  plugins: [cloudflareTest({ wrangler: { configPath: './wrangler.test.jsonc' } })],
  test: {
    testTimeout: 15_000,
    include: ['test/**/*.test.ts'],
    deps: {
      optimizer: {
        ssr: {
          enabled: true,
          include: ['zod'],
        },
      },
    },
  },
});
