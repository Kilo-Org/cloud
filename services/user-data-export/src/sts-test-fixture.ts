import type { UserDataExportSecretName } from './secrets';
import type { ExportEnv } from './worker';

export function testSts(
  values: Partial<Record<UserDataExportSecretName, string>>
): NonNullable<ExportEnv['STS']> {
  return {
    async getBundle() {
      return {
        status: 'ok',
        workload: 'user-data-export',
        environment: 'production',
        etag: '"user-data-export-fixture"',
        stale: false,
        fetchedAt: '2026-01-01T00:00:00.000Z',
        secrets: Object.fromEntries(
          Object.entries(values).map(([name, value]) => [name, { value, version: 1 }])
        ),
        missing: [],
      };
    },
    async mintTokens() {
      throw new Error('unexpected service token mint');
    },
  };
}
