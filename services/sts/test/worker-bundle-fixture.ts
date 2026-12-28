import type { BundleResult } from '@kilocode/sts-contracts';

export function testBundle(workload: string, values: Record<string, string | undefined>) {
  const secrets: Record<string, { value: string; version: number }> = {};
  const missing: string[] = [];
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) missing.push(name);
    else secrets[name] = { value, version: 1 };
  }
  return {
    status: 'ok',
    workload,
    environment: 'production',
    etag: '"test-bundle-fixture"',
    stale: false,
    fetchedAt: '2026-01-01T00:00:00.000Z',
    secrets,
    missing,
  } satisfies BundleResult;
}

export function testStsWorker(workload: string, values: Record<string, string>) {
  return {
    serviceBindings: { STS: { name: 'sts-test', entrypoint: 'SecretsBroker' } },
    workers: [
      {
        name: 'sts-test',
        modules: true as const,
        script: `
          import { WorkerEntrypoint } from 'cloudflare:workers';
          export class SecretsBroker extends WorkerEntrypoint {
            getBundle() { return ${JSON.stringify(testBundle(workload, values))}; }
          }
        `,
      },
    ],
  };
}
