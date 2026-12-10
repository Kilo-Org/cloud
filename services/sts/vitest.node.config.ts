import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [
    {
      name: 'yaml-text',
      transform(code, id) {
        if (!id.endsWith('.yaml')) return null;
        return { code: `export default ${JSON.stringify(code)};`, map: null };
      },
    },
  ],
  test: {
    environment: 'node',
    // The repo suites share one PostgreSQL cluster and one set of cluster-wide roles
    // (`kilocode_app`, `kilocode_web`, `kilo_lease_issuer`), so two files must never run at
    // once.
    fileParallelism: false,
    include: ['test/repo/**/*.test.ts', 'test/runtime/**/*.test.ts', 'test/proof/**/*.test.ts'],
  },
});
