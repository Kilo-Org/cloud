import type { BundleBinding } from '@kilocode/secrets-client';
import type { SessionIngestSecretName } from './secrets';

export function testSts(
  values: Partial<Record<SessionIngestSecretName, string | (() => Promise<string>)>>
): BundleBinding {
  return {
    async getBundle() {
      const secrets: Record<string, { value: string; version: number }> = {};
      for (const [name, value] of Object.entries(values)) {
        secrets[name] = { value: typeof value === 'string' ? value : await value(), version: 1 };
      }
      return {
        status: 'ok',
        workload: 'session-ingest',
        environment: 'production',
        etag: '"session-ingest-fixture"',
        stale: false,
        fetchedAt: '2026-01-01T00:00:00.000Z',
        secrets,
        missing: [],
      };
    },
  };
}
