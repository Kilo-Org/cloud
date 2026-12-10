import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AuditEventSchema } from '@kilocode/sts-contracts';
import { unstable_startWorker } from 'wrangler';
import { afterEach, expect, it } from 'vitest';
import { z } from 'zod';

// Runs STS's token signer and key-set route in local workerd, where each request has its own
// context and Durable Object storage can persist across a restart of the runtime.

type LocalWorker = {
  ready: Promise<void>;
  fetch(url: string): Promise<{ json(): Promise<unknown> }>;
  dispose(): Promise<void>;
};

const CONFIG = fileURLToPath(new URL('../fixtures/runtime/wrangler.jsonc', import.meta.url).href);

/** workerd's warning when a promise is settled after the request that created it ended. */
const CROSS_REQUEST_WARNING = /different request context/;

let workers: LocalWorker[] = [];
let directories: string[] = [];

async function start(
  persist: string | false,
  logs: string[] = [],
  profile: 'development' | 'production' = 'development'
): Promise<LocalWorker> {
  const worker = await unstable_startWorker({
    config: CONFIG,
    ...(profile === 'production'
      ? {
          bindings: {
            STS_ENVIRONMENT: { type: 'plain_text', value: 'production' },
            STS_ISSUER: { type: 'plain_text', value: 'https://sts.kiloapps.io' },
          },
        }
      : {}),
    dev: {
      persist,
      server: { port: 0 },
      inspector: false,
      watch: false,
      logLevel: 'error',
      structuredLogsHandler: (log: { message: string }) => logs.push(log.message),
    },
  });
  await worker.ready;
  workers.push(worker);
  return worker;
}

afterEach(async () => {
  await Promise.all(workers.map(worker => worker.dispose()));
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
  workers = [];
  directories = [];
});

it('keeps the signing key across a restart of the runtime with persisted storage', async () => {
  const persist = mkdtempSync(join(tmpdir(), 'sts-token-signer-'));
  directories.push(persist);

  const first = await start(persist);
  const before = (await (await first.fetch('http://probe.test/token-kid')).json()) as {
    kid: string | null;
  };
  expect(before.kid).toMatch(/^[A-Za-z0-9_-]{43}$/);
  await first.dispose();
  workers = [];

  const second = await start(persist);
  const after = await (await second.fetch('http://probe.test/token-kid')).json();
  expect(after).toEqual(before);
}, 60_000);

it('reads the key set on a cold isolate with one Durable Object call', async () => {
  const persist = mkdtempSync(join(tmpdir(), 'sts-token-key-set-'));
  directories.push(persist);

  // The first runtime builds the key-set document from the four shards and stores it.
  const first = await start(persist);
  const before = await (await first.fetch('http://probe.test/token-kid')).json();
  expect(await (await first.fetch('http://probe.test/key-set-calls')).json()).toEqual({
    keySetRead: 1,
    shardGetJwks: 4,
  });
  await first.dispose();
  workers = [];

  // A new runtime: a cold isolate and cold objects. Its read is one call to the key-set object,
  // which answers from its stored document without calling a shard.
  const second = await start(persist);
  const after = await (await second.fetch('http://probe.test/token-kid')).json();
  expect(after).toEqual(before);
  expect(await (await second.fetch('http://probe.test/key-set-calls')).json()).toEqual({
    keySetRead: 1,
    shardGetJwks: 0,
  });
}, 60_000);

it('answers two cold key-set requests and two cold mint calls each from work of its own', async () => {
  const logs: string[] = [];
  const worker = await start(false, logs);
  const answers = (await (await worker.fetch('http://probe.test/cold-tokens')).json()) as Array<{
    status: number | string;
    kids: string[];
  }>;
  expect(answers.map(answer => answer.status)).toEqual([200, 200, 'ok', 'ok']);
  // Both key-set answers list one key per signer shard; both mints signed under one of them.
  const [first, second, ...mints] = answers;
  expect(new Set(first.kids).size).toBe(4);
  expect(second.kids).toEqual(first.kids);
  for (const mint of mints) expect(first.kids).toContain(mint.kids[0]);
  expect(logs.filter(message => CROSS_REQUEST_WARNING.test(message))).toEqual([]);
}, 60_000);

it('does not let a bound caller read the mint authority over RPC', async () => {
  const worker = await start(false);
  const answer = (await (await worker.fetch('http://probe.test/mint-authority')).json()) as {
    reachable: boolean;
    error: string | null;
  };
  expect(answer.reachable).toBe(false);
  // The method does not exist on the entrypoint (not a failure to serialize its answer).
  expect(answer.error).toBe('The RPC receiver does not implement the method "mintAuthority".');
}, 60_000);

it('bounds the Vercel provider path at the real token route and fails closed', async () => {
  const logs: string[] = [];
  // Vercel deployments are served in production only.
  const worker = await start(false, logs, 'production');
  type MintObservation = {
    status: number;
    retryAfter: string | null;
    bodyRetryAfter: number | null;
    result: string;
    issued: boolean;
    elapsedMs: number;
    calls: { discovery: number; jwks: number; aborted: number; other: number; signer: number };
  };
  const probe = async (fault: string) => {
    const response = await worker.fetch(`http://probe.test/vercel-mint?fault=${fault}`);
    const observations = (await response.json()) as MintObservation[];
    console.info('vercel mint fixture', fault, JSON.stringify(observations));
    for (const observation of observations) {
      expect(observation.calls).toMatchObject({ discovery: 0, other: 0 });
    }
    return observations;
  };
  const issued = { status: 200, result: 'ok', retryAfter: null, issued: true };

  const [cold, warm] = await probe('discovery-slow');
  expect(cold).toMatchObject({ ...issued, calls: { jwks: 1, signer: 1 } });
  expect(warm).toMatchObject({ ...issued, calls: { jwks: 1, signer: 2 } });
  const [discoveryUnavailable] = await probe('discovery-unavailable');
  expect(discoveryUnavailable).toMatchObject({ ...issued, calls: { jwks: 1, signer: 1 } });

  for (const fault of ['jwks-503', 'jwks-network']) {
    const [recovered] = await probe(fault);
    expect(recovered).toMatchObject({ ...issued, calls: { jwks: 2, aborted: 0, signer: 1 } });
  }
  for (const fault of ['jwks-slow-headers', 'jwks-slow-body']) {
    const [slow] = await probe(fault);
    expect(slow).toMatchObject({ ...issued, calls: { jwks: 2, aborted: 1, signer: 1 } });
    expect(slow.elapsedMs).toBeGreaterThanOrEqual(1_400);
    expect(slow.elapsedMs).toBeLessThan(4_000);
  }

  const [terminal] = await probe('jwks-timeout');
  expect(terminal).toMatchObject({
    status: 503,
    result: 'unavailable',
    retryAfter: '30',
    bodyRetryAfter: 30,
    issued: false,
    calls: { jwks: 2, aborted: 2, signer: 0 },
  });
  expect(terminal.elapsedMs).toBeGreaterThanOrEqual(3_900);
  expect(terminal.elapsedMs).toBeLessThan(4_700);

  const [networkTerminal] = await probe('jwks-network-terminal');
  expect(networkTerminal).toMatchObject({
    status: 503,
    result: 'unavailable',
    retryAfter: '30',
    bodyRetryAfter: 30,
    issued: false,
    calls: { jwks: 2, aborted: 0, signer: 0 },
  });
  expect(networkTerminal.elapsedMs).toBeLessThan(4_000);

  for (const [fault, jwks] of [
    ['bad-signature', 1],
    ['bad-issuer', 0],
  ] as const) {
    const [refused] = await probe(fault);
    expect(refused).toMatchObject({
      status: 401,
      result: 'identity_rejected',
      retryAfter: null,
      issued: false,
      calls: { jwks, signer: 0 },
    });
  }

  const [signer] = await probe('signer-timeout');
  expect(signer).toMatchObject({
    status: 503,
    result: 'unavailable',
    retryAfter: '10',
    bodyRetryAfter: 10,
    issued: false,
    calls: { jwks: 1, signer: 1 },
  });
  // The delayed mint would issue its token at 6 s; a response before then, and this unavailable
  // result, is the 5 s deadline. Without the deadline the route issues at 6 s instead.
  expect(signer.elapsedMs).toBeGreaterThanOrEqual(4_900);
  expect(signer.elapsedMs).toBeLessThan(5_500);
  expect(logs.filter(message => CROSS_REQUEST_WARNING.test(message))).toEqual([]);
}, 60_000);

it('exchanges a Google attestation using the shipped policy, audits it, and fails closed', async () => {
  const worker = await start(false, [], 'production');
  const response = await worker.fetch('http://probe.test/gcp-mint');
  const observation = await response.json();
  const workload = 'kwf-bot-token-refresh';
  const audience = 'uts';
  const scope = 'uts:bot-token.mint';
  expect(observation).toMatchObject({
    unavailable: { status: 503, result: 'unavailable', retryAfter: '30', entries: [] },
    issued: {
      status: 200,
      result: 'ok',
      entries: [
        {
          status: 'issued',
          audience,
          scope,
          claims: {
            iss: 'https://sts.kiloapps.io',
            client_id: workload,
            env: 'production',
            aud: audience,
            scope,
          },
        },
      ],
    },
    expiring: {
      status: 200,
      result: 'ok',
      entries: [{ status: 'denied', audience, scope, reason: 'attestation_expiring' }],
    },
    badSignature: { status: 401, result: 'identity_rejected', entries: [] },
    expiredDuringRead: { status: 401, result: 'identity_rejected', entries: [], bodyRead: true },
    urls: Array(2).fill('https://www.googleapis.com/oauth2/v3/certs'),
  });
  const proof = z
    .object({
      issued: z.object({
        attestationExp: z.number(),
        entries: z.tuple([
          z.object({
            expiresAt: z.number(),
            jti: z.uuid(),
            claims: z.object({ exp: z.number(), jti: z.uuid() }),
          }),
        ]),
      }),
      audit: z.array(AuditEventSchema).length(1),
    })
    .parse(observation);
  const {
    attestationExp,
    entries: [issued],
  } = proof.issued;
  expect(issued.expiresAt).toBe(attestationExp);
  expect(issued.claims).toEqual({ exp: attestationExp, jti: issued.jti });
  expect(proof.audit).toMatchObject([
    {
      type: 'ai.kilo.sts.token.issued',
      data: {
        actor: { kind: 'workload', id: workload },
        attributes: {
          workload,
          environment: 'production',
          identity: 'gcp',
          audiences: [audience],
          scopes: [scope],
          jtis: [issued.jti],
          expiresAt: attestationExp,
          attestationCapped: true,
        },
      },
    },
  ]);
}, 60_000);
