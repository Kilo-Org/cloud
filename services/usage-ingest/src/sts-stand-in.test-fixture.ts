import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { unstable_startWorker } from 'wrangler';

/** The prefix of every token the stand-in issues; never a real credential. */
export const STS_STAND_IN_TOKEN = 'sts-stand-in-token';
export const STS_STAND_IN_BROKER_KEY = 'synthetic-usage-ingest-runtime-broker-key';

/**
 * The opaque token the stand-in issues for one requested audience and scope. It records the
 * request in the token, so a test reads from the writer's `Authorization` header which audience and
 * scope the Worker asked STS for.
 */
export function stsStandInToken(audience: string, scope: string): string {
  return `${STS_STAND_IN_TOKEN}|${audience}|${scope}`;
}

/**
 * A test harness worker entry for the STS service that the committed wrangler.jsonc binds in
 * `env` (queue-budget.test.ts pins both names). Add it beside the committed config. Its
 * `SecretsBroker` issues `stsStandInToken(audience, scope)`, which the queue writer's own STS token
 * client accepts as its mint.
 */
export function stsStandIn() {
  return {
    config: {
      name: 'sts',
      main: fileURLToPath(new URL('./sts-stand-in.runtime-fixture.ts', import.meta.url).href),
      compatibility_date: '2026-09-18',
      vars: { STAND_IN_TOKEN: STS_STAND_IN_TOKEN },
    },
  };
}

/** The `services` entry a Worker uses to reach the stand-in under `name`. */
export function stsService(name: string) {
  return { binding: 'STS', service: name, entrypoint: 'SecretsBroker' };
}

/**
 * Dev options for a Worker that must reach another Worker started in a separate
 * `unstable_startWorker` call. Both calls pass the same dev-registry directory, so Wrangler
 * connects the service binding across them.
 */
export function devOptions(
  registry: string
): NonNullable<Parameters<typeof unstable_startWorker>[0]['dev']> {
  return {
    remote: false,
    persist: false,
    registry,
    server: { hostname: '127.0.0.1', port: 0 },
    inspector: false,
    watch: false,
  };
}

/**
 * Starts the same `SecretsBroker` stand-in as its own local Worker for tests that deliver queue
 * batches straight through `raw.runtimes`, which the multi-Worker test harness does not expose.
 * Wait for the dev-registry entry so a consumer's first mint does not race the registration.
 */
export async function startStsStandIn(name: string, registry: string) {
  const directory = await mkdtemp(join(tmpdir(), 'sts-stand-in-'));
  const config = join(directory, 'wrangler.json');
  await writeFile(
    config,
    JSON.stringify({
      name,
      main: fileURLToPath(new URL('./sts-stand-in.runtime-fixture.ts', import.meta.url).href),
      compatibility_date: '2026-09-18',
      vars: { STAND_IN_TOKEN: STS_STAND_IN_TOKEN },
    })
  );
  const worker = await unstable_startWorker({ config, dev: devOptions(registry) });
  let disposed = false;
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    try {
      await worker.dispose();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  };
  try {
    await worker.ready;
    for (let attempt = 0; ; attempt++) {
      const entries = await readdir(registry).catch((): string[] => []);
      if (entries.includes(name)) break;
      if (attempt === 100) throw new Error(`STS stand-in ${name} did not register`);
      await delay(50);
    }
  } catch (error) {
    await dispose();
    throw error;
  }
  return { dispose };
}
