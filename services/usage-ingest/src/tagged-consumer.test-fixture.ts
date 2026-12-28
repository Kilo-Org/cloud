import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type RequestListener } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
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
import { usage } from './usage.test-fixture';

type ServiceConfig = Pick<Config, 'compatibility_date' | 'compatibility_flags' | 'vars'>;

type Runtime = {
  deliver: (...bodies: unknown[]) => ReturnType<Entrypoint['queue']>;
  logs: unknown[];
};

type Entrypoint = Awaited<
  ReturnType<
    NonNullable<
      Awaited<ReturnType<typeof unstable_startWorker>>['raw']['runtimes'][number]['mf']
    >['getWorker']
  >
>;

export async function withTaggedConsumerRuntime(
  name: string,
  handleWrite: RequestListener,
  run: (runtime: Runtime) => Promise<void>
) {
  const writer = createServer(handleWrite);
  const directory = await mkdtemp(join(tmpdir(), `usage-${name}-`));
  const registry = join(directory, 'registry');
  const stsName = `usage-${name}-sts`;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>> | undefined;
  let sts: Awaited<ReturnType<typeof startStsStandIn>> | undefined;
  const logs: unknown[] = [];
  try {
    await new Promise<void>((resolve, reject) => {
      writer.once('error', reject);
      writer.listen(0, '127.0.0.1', resolve);
    });
    const address = writer.address();
    if (!address || typeof address === 'string') throw new Error('Expected loopback writer');
    // Type-aware lint resolves wrangler's config as `error` outside *.test.ts files.
    // oxlint-disable-next-line typescript/no-unsafe-assignment
    const { compatibility_date, compatibility_flags, vars }: ServiceConfig = unstable_readConfig({
      config: fileURLToPath(new URL('../wrangler.jsonc', import.meta.url).href),
    });
    const config = join(directory, 'wrangler.json');
    await writeFile(
      config,
      JSON.stringify({
        name: `usage-${name}-runtime`,
        main: fileURLToPath(new URL('./index.ts', import.meta.url).href),
        compatibility_date,
        compatibility_flags,
        vars: {
          ...vars,
          // A loopback writer is a local destination: the production environment refuses it.
          STS_ENVIRONMENT: 'development',
          STS_BROKER_CALLER_HMAC_KEY: STS_STAND_IN_BROKER_KEY,
          USAGE_WRITER_URL: `http://127.0.0.1:${address.port}/api/internal/usage/record`,
          USAGE_WRITER_PROTECTION_BYPASS: 'synthetic-bypass-secret',
        },
        services: [stsService(stsName)],
      })
    );
    sts = await startStsStandIn(stsName, registry);
    worker = await unstable_startWorker({
      config,
      dev: { ...devOptions(registry), structuredLogsHandler: (log: unknown) => logs.push(log) },
    });
    expect((await worker.fetch('http://usage-ingest.test/')).status).toBe(404);
    const runtime = worker.raw.runtimes.find(runtime => runtime.mf)?.mf;
    if (!runtime) throw new Error('Expected local workerd runtime');
    const entrypoint = await runtime.getWorker();
    const deliver = (...bodies: unknown[]) =>
      entrypoint.queue(
        'local-usage',
        bodies.map((body, index) => ({
          id: `queue-${index}`,
          timestamp: new Date(),
          attempts: 1,
          body,
        }))
      );
    await run({ deliver, logs });
  } finally {
    try {
      await worker?.dispose();
    } finally {
      await sts?.dispose();
      writer.closeAllConnections();
      if (writer.listening) {
        await new Promise<void>((resolve, reject) =>
          writer.close(error => (error ? reject(error) : resolve()))
        );
      }
      await rm(directory, { recursive: true, force: true });
    }
  }
}

export type TaggedConsumerSpec = {
  slug: string;
  label: string;
  kind: string;
  targetPath: string;
  record: { id: string };
  message: unknown;
  admissionReason: string;
  rejectedBodies: readonly unknown[];
  mixedBodies: readonly unknown[];
  mixedAcks: readonly string[];
  mixedCalls: readonly { path: string; body: unknown; source: string }[];
  sensitiveValues: readonly (string | null | undefined)[];
};

type ConsumerReply = 'recorded' | 'duplicate' | 'admission' | 'wrong_echo' | 'missing_echo';

export function describeTaggedConsumerRuntime(spec: TaggedConsumerSpec): void {
  const { slug, label, kind, targetPath, record, message, admissionReason, sensitiveValues } = spec;

  it(`routes tagged ${label} messages through workerd and keeps untagged LLM dispositions`, async () => {
    const calls: { path: string | undefined; body: unknown; source: unknown }[] = [];
    let reply: ConsumerReply = 'recorded';
    const handleWrite: RequestListener = async (request, response) => {
      let body = '';
      for await (const chunk of request as AsyncIterable<Uint8Array>) {
        body += Buffer.from(chunk).toString('utf8');
      }
      const event = JSON.parse(body) as {
        id?: unknown;
        core?: { id?: unknown; created_at?: unknown };
      };
      calls.push({
        path: request.url,
        body: event,
        source: request.headers['x-usage-write-source'],
      });
      response.setHeader('content-type', 'application/json');
      if (request.url === '/api/internal/usage/record') {
        response.end(
          JSON.stringify({
            status: 'recorded',
            result: {
              usageId: event.core?.id,
              createdAt: event.core?.created_at,
              newMicrodollarsUsed: 1,
            },
          })
        );
      } else if (request.url !== targetPath) {
        response.end(JSON.stringify({ status: 'recorded', usageId: event.id }));
      } else if (reply === 'admission') {
        response.statusCode = 429;
        response.end(JSON.stringify({ error: 'Usage writer overloaded', reason: admissionReason }));
      } else if (reply === 'wrong_echo') {
        response.end(
          JSON.stringify({ status: 'recorded', usageId: '7b2d3f4a-5c6e-4f7a-9b8c-0d1e2f3a4b5c' })
        );
      } else if (reply === 'missing_echo') {
        response.end(JSON.stringify({ status: 'recorded' }));
      } else {
        response.end(JSON.stringify({ status: reply, usageId: event.id }));
      }
    };
    await withTaggedConsumerRuntime(slug, handleWrite, async ({ deliver, logs }) => {
      const taggedCall = { path: targetPath, body: record, source: 'queue' };

      for (const nextReply of ['recorded', 'duplicate'] as const) {
        reply = nextReply;
        const result = await deliver(message);
        expect(result.outcome).toBe('ok');
        expect(result.explicitAcks).toEqual(['queue-0']);
        expect(result.retryMessages).toEqual([]);
        expect(calls.at(-1)).toEqual(taggedCall);
      }

      reply = 'admission';
      const admission = await deliver(message);
      expect(admission.outcome).toBe('exception');
      expect(admission.explicitAcks).toEqual([]);
      expect(admission.retryMessages.map(message => message.msgId)).toEqual(['queue-0']);
      expect(admission.retryMessages[0].delaySeconds).toBeGreaterThanOrEqual(1);
      expect(admission.retryMessages[0].delaySeconds).toBeLessThanOrEqual(4);
      expect(calls.at(-1)).toEqual(taggedCall);

      for (const nextReply of ['wrong_echo', 'missing_echo'] as const) {
        reply = nextReply;
        const result = await deliver(message);
        expect(result.outcome).toBe('ok');
        expect(result.explicitAcks).toEqual([]);
        expect(result.retryMessages.map(message => message.msgId)).toEqual(['queue-0']);
        expect(result.retryMessages[0].delaySeconds).toBeGreaterThanOrEqual(60);
        expect(result.retryMessages[0].delaySeconds).toBeLessThanOrEqual(120);
        expect(calls.at(-1)).toEqual(taggedCall);
      }

      const writesBeforeRejected = calls.length;
      for (const body of spec.rejectedBodies) {
        const result = await deliver(body);
        expect(result.outcome).toBe('ok');
        expect(result.explicitAcks).toEqual([]);
        expect(result.retryMessages.map(message => message.msgId)).toEqual(['queue-0']);
        expect(result.retryMessages[0].delaySeconds).toBeGreaterThanOrEqual(60);
        expect(result.retryMessages[0].delaySeconds).toBeLessThanOrEqual(120);
      }
      expect(calls).toHaveLength(writesBeforeRejected);

      reply = 'recorded';
      const mixed = await deliver(...spec.mixedBodies);
      expect(mixed.outcome).toBe('ok');
      expect(mixed.explicitAcks.toSorted()).toEqual(spec.mixedAcks.toSorted());
      expect(mixed.retryMessages).toEqual([]);
      expect(
        calls
          .slice(-spec.mixedBodies.length)
          .toSorted((a, b) => String(a.path).localeCompare(String(b.path)))
      ).toEqual(spec.mixedCalls);

      const processing = logs
        .map(log => JSON.stringify(log))
        .filter(log => log.includes('usage_ingest_processing'));
      const llmProcessing = processing.filter(log => log.includes(usage.core.id));
      expect(llmProcessing).toHaveLength(1);
      expect(llmProcessing[0]).not.toContain('usage_kind');
      expect(llmProcessing[0]).toContain('event_age_ms');
      expect(processing.filter(log => log.includes(record.id))).toHaveLength(6);
      expect(
        processing.filter(log => log.includes(record.id)).every(log => log.includes(kind))
      ).toBe(true);
      const serialized = JSON.stringify(logs);
      for (const sensitive of [
        'synthetic-writer-secret',
        'synthetic-bypass-secret',
        ...sensitiveValues,
      ]) {
        if (sensitive) expect(serialized).not.toContain(sensitive);
      }
    });
  }, 30_000);
}
