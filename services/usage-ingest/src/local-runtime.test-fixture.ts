import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type RequestListener } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  unstable_readConfig,
  unstable_startWorker,
  type Unstable_Config as Config,
} from 'wrangler';
import {
  STS_STAND_IN_BROKER_KEY,
  devOptions,
  startStsStandIn,
  stsService,
} from './sts-stand-in.test-fixture';

type ServiceConfig = Pick<Config, 'compatibility_date' | 'compatibility_flags' | 'vars'>;

export type StructuredLog = { level?: string; message?: string };

export type LocalWorkerEntrypoint = Awaited<
  ReturnType<
    NonNullable<
      Awaited<ReturnType<typeof unstable_startWorker>>['raw']['runtimes'][number]['mf']
    >['getWorker']
  >
>;

export type LocalUsageRuntime = {
  entrypoint: LocalWorkerEntrypoint;
  logs: StructuredLog[];
};

/** The local writer destination URL for a loopback port. */
export function localWriterUrl(port: number | string): string {
  const host = devOptions('').server?.hostname;
  if (!host) throw new Error('Expected local writer host');
  return `http://${host}:${port}/api/internal/usage/record`;
}

export type LocalUsageRuntimeOptions = {
  name: string;
  stsName: string | null;
  writer?: RequestListener;
  mainSource?: (indexPath: string) => string;
  vars?: Record<string, string | undefined>;
  run: (runtime: LocalUsageRuntime) => Promise<void>;
};

export async function withLocalUsageRuntime(options: LocalUsageRuntimeOptions) {
  const directory = await mkdtemp(join(tmpdir(), `usage-${options.name}-`));
  const registry = join(directory, 'registry');
  const { stsName } = options;
  const writer = options.writer ? createServer(options.writer) : undefined;
  const dev = devOptions(registry);
  const writerHost = dev.server?.hostname;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>> | undefined;
  let sts: Awaited<ReturnType<typeof startStsStandIn>> | undefined;
  const logs: StructuredLog[] = [];
  try {
    let writerUrl: string | undefined;
    if (writer) {
      if (!writerHost) throw new Error('Expected local writer host');
      await new Promise<void>((resolve, reject) => {
        writer.once('error', reject);
        writer.listen(0, writerHost, resolve);
      });
      const address = writer.address();
      if (!address || typeof address === 'string') throw new Error('Expected loopback writer');
      writerUrl = localWriterUrl(address.port);
    }
    // Type-aware lint resolves wrangler's config as `error` outside *.test.ts files.
    // oxlint-disable-next-line typescript/no-unsafe-assignment
    const { compatibility_date, compatibility_flags, vars }: ServiceConfig = unstable_readConfig({
      config: fileURLToPath(new URL('../wrangler.jsonc', import.meta.url).href),
    });
    const config = join(directory, 'wrangler.json');
    const indexPath = fileURLToPath(new URL('./index.ts', import.meta.url).href);
    let main = indexPath;
    if (options.mainSource) {
      main = join(directory, 'entry.ts');
      await writeFile(main, options.mainSource(indexPath));
    }
    await writeFile(
      config,
      JSON.stringify({
        name: options.name,
        main,
        compatibility_date,
        compatibility_flags,
        vars: {
          ...vars,
          // Production refuses non-public writer destinations.
          STS_ENVIRONMENT: 'development',
          STS_BROKER_CALLER_HMAC_KEY: STS_STAND_IN_BROKER_KEY,
          ...(writerUrl === undefined ? {} : { USAGE_WRITER_URL: writerUrl }),
          ...options.vars,
        },
        ...(stsName === null ? {} : { services: [stsService(stsName)] }),
      })
    );
    if (stsName !== null) sts = await startStsStandIn(stsName, registry);
    worker = await unstable_startWorker({
      config,
      dev: {
        ...dev,
        structuredLogsHandler: (log: unknown) => {
          logs.push(log as StructuredLog);
        },
      },
    });
    // ready only waits for Wrangler's proxy, so observe the production Worker before using its runtime.
    const warmup = await worker.fetch('http://usage-ingest.test/');
    if (warmup.status !== 404) {
      throw new Error(`Expected 404 warmup response, received ${warmup.status}`);
    }
    // Wrangler's direct queue helper targets its proxy rather than the Worker runtime.
    const runtime = worker.raw.runtimes.find(runtime => runtime.mf)?.mf;
    if (!runtime) throw new Error('Expected local workerd runtime');
    const entrypoint = await runtime.getWorker();
    await options.run({ entrypoint, logs });
  } finally {
    try {
      await worker?.dispose();
    } finally {
      try {
        await sts?.dispose();
      } finally {
        try {
          if (writer) {
            writer.closeAllConnections();
            if (writer.listening) {
              await new Promise<void>((resolve, reject) =>
                writer.close(error => (error ? reject(error) : resolve()))
              );
            }
          }
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
      }
    }
  }
}
