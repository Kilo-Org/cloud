import { readFileSync } from 'node:fs';
// The worker runtime's global `URL` is not the Node one `fileURLToPath` takes,
// so import Node's explicitly to keep the two types identical.
import { fileURLToPath, URL } from 'node:url';
import { isVersionBelow } from '@kilocode/app-shared/app-version';
import {
  MAX_PROCEDURE_LENGTH,
  MAX_PROCEDURES_PER_SAMPLE,
} from '@kilocode/app-shared/observability';
import type { BundleBinding } from '@kilocode/secrets-client';
import { KILO_API_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { signKiloToken } from '@kilocode/worker-utils/kilo-token';
import { createUtsFixture, type UtsFixture } from '@kilocode/worker-uts-auth/testing';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  handleLatencyIngest,
  MAX_BATCH_SAMPLES,
  MAX_PAYLOAD_BYTES,
  MAX_VERSION_LENGTH,
  type LatencyIngestDeps,
} from './ingest.js';
import worker, { type LatencyIngestEnv } from './index.js';

const ENDPOINT = 'https://latency.kiloapps.io/v1/latency';
const NEXTAUTH_SECRET = 'synthetic-latency-secret-0123456789abcdef';
const legacyBearer = async (userId: string) =>
  (
    await signKiloToken({
      userId,
      pepper: null,
      secret: NEXTAUTH_SECRET,
      expiresInSeconds: 300,
      audience: KILO_API_AUDIENCE,
    })
  ).token;
const BEARER = await legacyBearer('user-latency');
/** A second valid legacy token, minted for objects that rotate the bearer. */
const OTHER_BEARER = await legacyBearer('user-latency-2');

/** The worker config that carries the deployed `MIN_APP_VERSION` var. */
const WRANGLER_JSONC = fileURLToPath(new URL('../wrangler.jsonc', import.meta.url));
/** The app config that carries the version the store build reports. */
const APP_CONFIG_TS = fileURLToPath(new URL('../../../apps/mobile/app.config.ts', import.meta.url));

/**
 * Read the value a deploy would ship. The JSONC file has comments and trailing
 * commas, so a targeted extraction is more robust than a JSON.parse of the raw
 * source; the regex fails loudly if the key is ever renamed.
 */
function readMinAppVersion(): string {
  const source = readFileSync(WRANGLER_JSONC, 'utf8');
  const match = /"MIN_APP_VERSION"\s*:\s*"([^"]+)"/.exec(source);
  if (!match) throw new Error(`MIN_APP_VERSION not found in ${WRANGLER_JSONC}`);
  return match[1];
}

function readAppVersion(): string {
  const source = readFileSync(APP_CONFIG_TS, 'utf8');
  const match = /\bversion:\s*'([^']+)'/.exec(source);
  if (!match) throw new Error(`version not found in ${APP_CONFIG_TS}`);
  return match[1];
}

function sample(overrides: Record<string, unknown> = {}) {
  return {
    requestId: 'req-1',
    procedures: ['user.getMe'],
    ttfbMs: 12,
    totalMs: 34,
    status: 200,
    ok: true,
    ...overrides,
  };
}

function makeDeps(overrides: Partial<LatencyIngestDeps> = {}) {
  const lines: Record<string, unknown>[] = [];
  const keys: string[] = [];
  const deps: LatencyIngestDeps = {
    rateLimiter: {
      limit: async ({ key }) => {
        keys.push(key);
        return {
          success: true,
        };
      },
    },
    minAppVersion: '1.0.12',
    log: line => lines.push(line),
    environment: 'development',
    feed: undefined,
    readNextAuthSecret: async () => NEXTAUTH_SECRET,
    waitUntil: () => {},
    ...overrides,
  };
  return { deps, lines, keys };
}

/** Per-sample ingest lines (`type: 'client_latency'`). */
function sampleLines(lines: Record<string, unknown>[]) {
  return lines.filter(line => line.type === 'client_latency');
}

/** The one per-request duration line the handler now always emits. */
function durationLines(lines: Record<string, unknown>[]) {
  return lines.filter(line => typeof line.route === 'string');
}

/**
 * POST the endpoint. `search` is appended to the URL so a test can prove a
 * query string never reaches the duration line.
 */
function post(body: unknown, headers: Record<string, string> = {}, search = '') {
  return new Request(`${ENDPOINT}${search}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${BEARER}`,
      'x-kilo-app-version': '1.0.12',
      'x-kilo-app-platform': 'ios',
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('handleLatencyIngest routing and auth', () => {
  it('returns 404 on another path without logging the caller-supplied pathname', async () => {
    const { deps, lines } = makeDeps();
    const request = new Request('https://latency.kiloapps.io/v1/other?token=super-secret', {
      method: 'POST',
      headers: { authorization: `Bearer ${BEARER}`, 'x-kilo-app-version': '1.0.12' },
      body: JSON.stringify({ samples: [sample()] }),
    });

    const response = await handleLatencyIngest(request, deps);

    expect(response.status).toBe(404);
    expect(sampleLines(lines)).toHaveLength(0);
    expect(durationLines(lines)).toMatchObject([
      { route: 'unmatched', method: 'POST', status: 404, outcome: 'not_found' },
    ]);
    // The route is an allow-listed constant, so the requested pathname (which
    // an unauthenticated caller controls) never reaches the line.
    expect(JSON.stringify(durationLines(lines))).not.toContain('/v1/other');
    expect(JSON.stringify(durationLines(lines))).not.toContain('super-secret');
  });

  it('returns 401 without a bearer authorization header', async () => {
    const { deps, lines } = makeDeps();
    const request = new Request(ENDPOINT, {
      method: 'POST',
      headers: { 'x-kilo-app-version': '1.0.12' },
      body: JSON.stringify({ samples: [sample()] }),
    });

    const response = await handleLatencyIngest(request, deps);

    expect(response.status).toBe(401);
    expect(sampleLines(lines)).toHaveLength(0);
    expect(durationLines(lines)).toMatchObject([
      { route: '/v1/latency', method: 'POST', status: 401, outcome: 'unauthorized' },
    ]);
  });

  it('returns 403 when the app version is missing', async () => {
    const { deps, lines } = makeDeps();
    const request = post({ samples: [sample()] }, { 'x-kilo-app-version': '' });

    const response = await handleLatencyIngest(request, deps);

    expect(response.status).toBe(403);
    expect(durationLines(lines)).toMatchObject([
      { route: '/v1/latency', method: 'POST', status: 403, outcome: 'version_rejected' },
    ]);
  });

  it('returns 403 when the app version is malformed', async () => {
    const { deps, lines } = makeDeps();
    const request = post({ samples: [sample()] }, { 'x-kilo-app-version': 'not-a-version' });

    const response = await handleLatencyIngest(request, deps);

    expect(response.status).toBe(403);
    expect(durationLines(lines)).toMatchObject([{ status: 403, outcome: 'version_rejected' }]);
  });

  it('returns 403 when the app version is below the minimum', async () => {
    const { deps, lines } = makeDeps();
    const request = post({ samples: [sample()] }, { 'x-kilo-app-version': '1.0.11' });

    const response = await handleLatencyIngest(request, deps);

    expect(response.status).toBe(403);
    expect(durationLines(lines)).toMatchObject([{ status: 403, outcome: 'version_rejected' }]);
  });

  it('returns 429 when the limiter rejects the session', async () => {
    const { deps, lines } = makeDeps({
      rateLimiter: { limit: async () => ({ success: false }) },
    });

    const response = await handleLatencyIngest(post({ samples: [sample()] }), deps);

    expect(response.status).toBe(429);
    expect(sampleLines(lines)).toHaveLength(0);
    expect(durationLines(lines)).toMatchObject([
      { route: '/v1/latency', method: 'POST', status: 429, outcome: 'rate_limited' },
    ]);
  });

  it('still emits exactly one duration line when a dependency rejects', async () => {
    const { deps, lines } = makeDeps({
      rateLimiter: {
        limit: async () => {
          throw new Error('rate limiter unavailable');
        },
      },
    });

    await expect(handleLatencyIngest(post({ samples: [sample()] }), deps)).rejects.toThrow(
      'rate limiter unavailable'
    );

    expect(sampleLines(lines)).toHaveLength(0);
    expect(durationLines(lines)).toMatchObject([
      { route: '/v1/latency', method: 'POST', status: 500, outcome: 'internal_error' },
    ]);
  });
});

describe('handleLatencyIngest body validation', () => {
  it('returns 400 on unparseable JSON', async () => {
    const { deps, lines } = makeDeps();

    const response = await handleLatencyIngest(post('{"samples":['), deps);

    expect(response.status).toBe(400);
    expect(sampleLines(lines)).toHaveLength(0);
    expect(durationLines(lines)).toMatchObject([
      { route: '/v1/latency', method: 'POST', status: 400, outcome: 'invalid_body' },
    ]);
  });

  it('returns 400 on a schema mismatch', async () => {
    const { deps, lines } = makeDeps();
    const request = post({ samples: [{ ...sample(), ttfbMs: '12' }] });

    const response = await handleLatencyIngest(request, deps);

    expect(response.status).toBe(400);
    expect(durationLines(lines)).toMatchObject([{ status: 400, outcome: 'invalid_body' }]);
  });

  it('rejects invalid sample identifiers before logging any client line', async () => {
    const invalidSamples = [
      sample({ requestId: 'r'.repeat(65) }),
      sample({ requestId: 'bad id' }),
      sample({ requestId: 'bad/id' }),
      sample({
        procedures: Array.from(
          { length: MAX_PROCEDURES_PER_SAMPLE + 1 },
          (_, index) => `p${index}`
        ),
      }),
      sample({ procedures: ['p'.repeat(MAX_PROCEDURE_LENGTH + 1)] }),
      sample({ procedures: ['user/getMe'] }),
      sample({ procedures: ['user.get Me'] }),
    ];

    for (const invalid of invalidSamples) {
      const { deps, lines } = makeDeps();
      const response = await handleLatencyIngest(post({ samples: [invalid] }), deps);

      expect(response.status).toBe(400);
      expect(sampleLines(lines)).toHaveLength(0);
      expect(durationLines(lines)).toMatchObject([
        { route: '/v1/latency', method: 'POST', status: 400, outcome: 'invalid_body' },
      ]);
    }
  });

  it('returns 400 on an unknown extra key', async () => {
    const { deps } = makeDeps();
    const request = post({ samples: [sample()], userId: 'should-not-be-accepted' });

    const response = await handleLatencyIngest(request, deps);

    expect(response.status).toBe(400);
  });

  it('returns 413 over the batch sample cap', async () => {
    const { deps, lines } = makeDeps();
    const samples = Array.from({ length: MAX_BATCH_SAMPLES + 1 }, (_, index) =>
      sample({ requestId: `req-${index}` })
    );

    const response = await handleLatencyIngest(post({ samples }), deps);

    expect(response.status).toBe(413);
    expect(sampleLines(lines)).toHaveLength(0);
    expect(durationLines(lines)).toMatchObject([{ status: 413, outcome: 'payload_too_large' }]);
  });

  it('returns 413 over the payload byte cap', async () => {
    const { deps, lines } = makeDeps();
    const request = post({
      samples: [sample({ procedures: ['x'.repeat(MAX_PAYLOAD_BYTES)] })],
    });

    const response = await handleLatencyIngest(request, deps);

    expect(response.status).toBe(413);
    expect(durationLines(lines)).toMatchObject([{ status: 413, outcome: 'payload_too_large' }]);
  });

  it('aborts the body read as soon as the cap is exceeded', async () => {
    const { deps, lines } = makeDeps();
    const totalChunks = 256;
    let pulled = 0;
    // Chunked transfer encoding: no content-length, so the pre-check is
    // skipped and only the read loop can bound the buffering.
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled >= totalChunks) {
          controller.close();
          return;
        }
        pulled += 1;
        controller.enqueue(new Uint8Array(1024));
      },
    });
    const request = new Request(ENDPOINT, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${BEARER}`,
        'x-kilo-app-version': '1.0.12',
        'content-type': 'application/json',
      },
      body,
      // Node's fetch requires an explicit duplex mode for a streamed body.
      duplex: 'half',
    } as RequestInit);

    const response = await handleLatencyIngest(request, deps);

    expect(response.status).toBe(413);
    expect(sampleLines(lines)).toHaveLength(0);
    expect(durationLines(lines)).toMatchObject([{ status: 413, outcome: 'payload_too_large' }]);
    expect(pulled).toBeLessThan(totalChunks);
  });

  it('answers 413 instead of rejecting when the client aborts mid-read', async () => {
    const { deps, lines } = makeDeps();
    // A stream that errors makes `reader.read()` reject, which unguarded would
    // escape `handleLatencyIngest` and fail the Worker with a 500.
    const body = new ReadableStream<Uint8Array>({
      pull() {
        throw new Error('client aborted');
      },
    });
    const request = new Request(ENDPOINT, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${BEARER}`,
        'x-kilo-app-version': '1.0.12',
        'content-type': 'application/json',
      },
      body,
      duplex: 'half',
    } as RequestInit);

    const response = await handleLatencyIngest(request, deps);

    expect(response.status).toBe(413);
    expect(sampleLines(lines)).toHaveLength(0);
    expect(durationLines(lines)).toMatchObject([{ status: 413, outcome: 'payload_too_large' }]);
  });

  it('releases the body stream lock when the cap is exceeded', async () => {
    const { deps } = makeDeps();
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(1024));
      },
    });
    const request = new Request(ENDPOINT, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${BEARER}`,
        'x-kilo-app-version': '1.0.12',
        'content-type': 'application/json',
      },
      body,
      duplex: 'half',
    } as RequestInit);

    const response = await handleLatencyIngest(request, deps);

    expect(response.status).toBe(413);
    expect(body.locked).toBe(false);
  });

  it('answers 413 instead of rejecting when cancel rejects over the cap', async () => {
    const { deps, lines } = makeDeps();
    // This stream always has more data, so the read loop takes the over-cap
    // path; its `cancel` rejects, the second rejection the guard must swallow.
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(1024));
      },
      cancel() {
        throw new Error('cancel failed');
      },
    });
    const request = new Request(ENDPOINT, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${BEARER}`,
        'x-kilo-app-version': '1.0.12',
        'content-type': 'application/json',
      },
      body,
      duplex: 'half',
    } as RequestInit);

    const response = await handleLatencyIngest(request, deps);

    expect(response.status).toBe(413);
    expect(sampleLines(lines)).toHaveLength(0);
    expect(durationLines(lines)).toMatchObject([{ status: 413, outcome: 'payload_too_large' }]);
  });
});

describe('handleLatencyIngest accepted batches', () => {
  it('accepts UUID and fallback request ids and dot-separated procedure paths', async () => {
    const { deps, lines } = makeDeps();
    const samples = [
      sample({
        requestId: '2f1c0d3e-4a5b-6789:00.11_a',
        procedures: ['organization.members.list', 'agent_session.read'],
      }),
      sample({ requestId: 'req-abc-123', procedures: [] }),
    ];

    const response = await handleLatencyIngest(post({ samples }), deps);

    expect(response.status).toBe(204);
    expect(sampleLines(lines)).toMatchObject([
      {
        requestId: '2f1c0d3e-4a5b-6789:00.11_a',
        procedures: ['organization.members.list', 'agent_session.read'],
      },
      { requestId: 'req-abc-123', procedures: [] },
    ]);
  });

  it('returns 204 and logs one line per sample', async () => {
    const { deps, lines } = makeDeps();
    const samples = [sample(), sample({ requestId: 'req-2', procedures: ['activeSessions.list'] })];

    const response = await handleLatencyIngest(post({ samples }), deps);

    expect(response.status).toBe(204);
    expect(sampleLines(lines)).toHaveLength(2);
    expect(lines[0]).toMatchObject({
      type: 'client_latency',
      client: 'mobile',
      requestId: 'req-1',
      procedures: ['user.getMe'],
      batchSize: 2,
      ttfbMs: 12,
      totalMs: 34,
      status: 200,
      ok: true,
    });
    expect(lines[1]).toMatchObject({ requestId: 'req-2', batchSize: 2 });
    expect(durationLines(lines)).toMatchObject([
      {
        route: '/v1/latency',
        method: 'POST',
        status: 204,
        outcome: 'ok',
        platform: 'ios',
        version: '1.0.12',
      },
    ]);
  });

  it('emits one duration line per request and strips the query string', async () => {
    const { deps, lines } = makeDeps();

    const response = await handleLatencyIngest(
      post({ samples: [sample()] }, {}, '?requestId=leak&token=super-secret'),
      deps
    );

    expect(response.status).toBe(204);
    expect(durationLines(lines)).toHaveLength(1);
    const duration = durationLines(lines)[0];
    expect(duration).toMatchObject({
      route: '/v1/latency',
      method: 'POST',
      status: 204,
      outcome: 'ok',
    });
    expect(typeof duration.durationMs).toBe('number');
    expect(JSON.stringify(duration)).not.toContain('?');
    expect(JSON.stringify(duration)).not.toContain('requestId=leak');
    expect(JSON.stringify(duration)).not.toContain('super-secret');
    // The key set is exhaustive: the only request-derived fields are the
    // sanitized platform and the validated version, and nothing else rides
    // along.
    expect(Object.keys(duration).sort()).toEqual([
      'durationMs',
      'method',
      'outcome',
      'platform',
      'route',
      'status',
      'version',
    ]);
  });

  it('never logs the bearer or a userId', async () => {
    const { deps, lines } = makeDeps();

    const response = await handleLatencyIngest(post({ samples: [sample()] }), deps);

    expect(response.status).toBe(204);
    expect(JSON.stringify(lines)).not.toContain(BEARER);
    for (const line of lines) {
      expect(line).not.toHaveProperty('userId');
    }
  });

  it('accepts an empty batch with 204 and only the duration line', async () => {
    const { deps, lines } = makeDeps();

    const response = await handleLatencyIngest(post({ samples: [] }), deps);

    expect(response.status).toBe(204);
    expect(sampleLines(lines)).toHaveLength(0);
    expect(durationLines(lines)).toMatchObject([
      { route: '/v1/latency', method: 'POST', status: 204, outcome: 'ok' },
    ]);
  });
});

describe('handleLatencyIngest client dimensions', () => {
  it('logs a known platform once per request', async () => {
    const { deps, lines } = makeDeps();

    const response = await handleLatencyIngest(
      post(
        { samples: [sample(), sample({ requestId: 'req-2' })] },
        {
          'x-kilo-app-platform': 'android',
        }
      ),
      deps
    );

    expect(response.status).toBe(204);
    expect(durationLines(lines)).toMatchObject([{ platform: 'android', version: '1.0.12' }]);
    for (const line of sampleLines(lines)) {
      expect(line).not.toHaveProperty('platform');
      expect(line).not.toHaveProperty('version');
    }
  });

  it('records an unrecognized platform as unknown and still ingests', async () => {
    const { deps, lines } = makeDeps();

    const response = await handleLatencyIngest(
      post({ samples: [sample()] }, { 'x-kilo-app-platform': 'watchOS' }),
      deps
    );

    expect(response.status).toBe(204);
    expect(durationLines(lines)).toMatchObject([{ status: 204, platform: 'unknown' }]);
  });

  it('records a missing platform header as unknown', async () => {
    const { deps, lines } = makeDeps();
    const request = new Request(ENDPOINT, {
      method: 'POST',
      headers: { authorization: `Bearer ${BEARER}`, 'x-kilo-app-version': '1.0.12' },
      body: JSON.stringify({ samples: [sample()] }),
    });

    const response = await handleLatencyIngest(request, deps);

    expect(response.status).toBe(204);
    expect(durationLines(lines)).toMatchObject([{ platform: 'unknown' }]);
  });

  it('does not copy an unrecognized platform value into the line', async () => {
    const { deps, lines } = makeDeps();
    const overlong = 'x'.repeat(4096);

    const response = await handleLatencyIngest(
      post({ samples: [sample()] }, { 'x-kilo-app-platform': overlong }),
      deps
    );

    expect(response.status).toBe(204);
    expect(durationLines(lines)).toMatchObject([{ platform: 'unknown' }]);
    expect(JSON.stringify(lines)).not.toContain(overlong);
  });

  it('rejects a version longer than the cap and logs nothing caller-supplied', async () => {
    const { deps, lines } = makeDeps();
    const overlong = `1.0.${'1'.repeat(MAX_VERSION_LENGTH)}`;

    const response = await handleLatencyIngest(
      post({ samples: [sample()] }, { 'x-kilo-app-version': overlong }),
      deps
    );

    expect(response.status).toBe(403);
    expect(sampleLines(lines)).toHaveLength(0);
    expect(durationLines(lines)).toMatchObject([
      { status: 403, outcome: 'version_rejected', platform: null, version: null },
    ]);
    expect(JSON.stringify(lines)).not.toContain(overlong);
  });

  it('accepts a version of exactly the cap length', async () => {
    const { deps, lines } = makeDeps();
    const atCap = `1.0.${'1'.repeat(MAX_VERSION_LENGTH - 4)}`;

    expect(atCap).toHaveLength(MAX_VERSION_LENGTH);
    const response = await handleLatencyIngest(
      post({ samples: [sample()] }, { 'x-kilo-app-version': atCap }),
      deps
    );

    expect(response.status).toBe(204);
    expect(durationLines(lines)).toMatchObject([{ version: atCap }]);
  });
});

describe('handleLatencyIngest rate-limit key', () => {
  it('keys the limiter on the trusted edge client, not the caller-supplied bearer', async () => {
    const { deps, keys } = makeDeps();

    await handleLatencyIngest(
      post({ samples: [sample()] }, { 'cf-connecting-ip': '203.0.113.7' }),
      deps
    );
    await handleLatencyIngest(
      post(
        { samples: [sample()] },
        { 'cf-connecting-ip': '203.0.113.7', authorization: `Bearer ${OTHER_BEARER}` }
      ),
      deps
    );
    await handleLatencyIngest(
      post({ samples: [sample()] }, { 'cf-connecting-ip': '198.51.100.9' }),
      deps
    );

    expect(keys).toEqual(['client:203.0.113.7', 'client:203.0.113.7', 'client:198.51.100.9']);
    // A rotated bearer does not mint a fresh bucket for the same client.
    expect(keys[0]).not.toContain(BEARER);
  });

  it('falls back to one shared bucket when the edge header is absent', async () => {
    const { deps, keys } = makeDeps();

    await handleLatencyIngest(post({ samples: [sample()] }), deps);
    await handleLatencyIngest(
      post({ samples: [sample()] }, { authorization: `Bearer ${OTHER_BEARER}` }),
      deps
    );

    expect(keys).toEqual(['client:unknown', 'client:unknown']);
  });
});

describe('handleLatencyIngest bearer admission', () => {
  const SCOPE = 'latency-ingest:telemetry.write';
  // One fixture per environment: the handler's module-level gate keeps one verifier per
  // environment for the isolate, so a second key set under the same environment is unknown.
  let fixture: UtsFixture;
  beforeAll(async () => {
    fixture = await createUtsFixture('development');
  });
  const utsToken = (claims: Record<string, unknown> = {}) =>
    fixture.mint({ aud: 'latency-ingest', scope: SCOPE, sub: 'user-uts', ...claims });

  afterEach(() => {
    fixture.setAvailable(true);
  });

  it('accepts a UTS telemetry.write token and ingests the batch', async () => {
    const { deps, lines } = makeDeps({ environment: 'development', feed: fixture.feed });

    const response = await handleLatencyIngest(
      post({ samples: [sample()] }, { authorization: `Bearer ${await utsToken()}` }),
      deps
    );

    expect(response.status).toBe(204);
    expect(sampleLines(lines)).toHaveLength(1);
    expect(fixture.calls.bootstrap).toBeGreaterThan(0);
  });

  it('accepts a legacy Kilo JWT', async () => {
    const { deps, lines } = makeDeps({ environment: 'development', feed: fixture.feed });

    const response = await handleLatencyIngest(post({ samples: [sample()] }), deps);

    expect(response.status).toBe(204);
    expect(sampleLines(lines)).toHaveLength(1);
  });

  it('refuses an invalid or missing bearer with 401', async () => {
    const { deps } = makeDeps({ environment: 'development', feed: fixture.feed });
    for (const request of [
      post({ samples: [sample()] }, { authorization: 'Bearer not-a-jwt' }),
      new Request(ENDPOINT, {
        method: 'POST',
        headers: { 'x-kilo-app-version': '1.0.12' },
        body: JSON.stringify({ samples: [sample()] }),
      }),
      post({ samples: [sample()] }, { authorization: 'Basic invalid' }),
    ]) {
      expect((await handleLatencyIngest(request, deps)).status).toBe(401);
    }
  });

  it('refuses a UTS token for another scope', async () => {
    const { deps } = makeDeps({ environment: 'development', feed: fixture.feed });
    const token = await utsToken({ scope: 'latency-ingest:telemetry.read' });

    const response = await handleLatencyIngest(
      post({ samples: [sample()] }, { authorization: `Bearer ${token}` }),
      deps
    );

    expect(response.status).toBe(401);
  });

  it('answers 503 while the revocation feed is unavailable', async () => {
    // A production fixture: no other test in this file builds that environment's verifier, so
    // this request is the cold one that must observe the unavailable feed.
    const unavailable = await createUtsFixture('production');
    const { deps } = makeDeps({ environment: 'production', feed: unavailable.feed });
    const token = await unavailable.mint({ aud: 'latency-ingest', scope: SCOPE, sub: 'user-uts' });

    unavailable.setAvailable(false);
    const response = await handleLatencyIngest(
      post({ samples: [sample()] }, { authorization: `Bearer ${token}` }),
      deps
    );

    expect(response.status).toBe(503);
  });

  it('answers 401 when the UTS configuration is incomplete', async () => {
    const { deps } = makeDeps({ environment: 'development', feed: undefined });

    const response = await handleLatencyIngest(
      post({ samples: [sample()] }, { authorization: `Bearer ${await utsToken()}` }),
      deps
    );

    expect(response.status).toBe(401);
  });

  it('answers 503 when the legacy signing secret is unavailable', async () => {
    const { deps } = makeDeps({ readNextAuthSecret: async () => undefined });

    const response = await handleLatencyIngest(post({ samples: [sample()] }), deps);

    expect(response.status).toBe(503);
  });

  it('answers 503 when the legacy signing secret is empty', async () => {
    const { deps } = makeDeps({ readNextAuthSecret: async () => '' });

    const response = await handleLatencyIngest(post({ samples: [sample()] }), deps);

    expect(response.status).toBe(503);
  });

  it('attributes a thrown signing-secret read error without logging the raw message', async () => {
    const { deps, lines } = makeDeps({
      readNextAuthSecret: async () => {
        throw new TypeError(`read failed for ${NEXTAUTH_SECRET}`);
      },
    });

    const response = await handleLatencyIngest(post({ samples: [sample()] }), deps);

    expect(response.status).toBe(503);
    expect(lines).toContainEqual({
      type: 'secret_read_error',
      secret: 'NEXTAUTH_SECRET',
      errorClass: 'TypeError',
    });
    expect(durationLines(lines)).toEqual([
      expect.objectContaining({
        route: '/v1/latency',
        status: 503,
        outcome: 'auth_unavailable',
      }),
    ]);
    const serialized = JSON.stringify(lines);
    expect(serialized).not.toContain(NEXTAUTH_SECRET);
    expect(serialized).not.toContain('read failed');
  });

  it('bounds an unexpected secret-read error class without logging a custom error name', async () => {
    const { deps, lines } = makeDeps({
      readNextAuthSecret: async () => {
        const error = new Error(`read failed for ${NEXTAUTH_SECRET}`);
        error.name = `Secret-${NEXTAUTH_SECRET}`;
        throw error;
      },
    });

    const response = await handleLatencyIngest(post({ samples: [sample()] }), deps);

    expect(response.status).toBe(503);
    expect(lines).toContainEqual({
      type: 'secret_read_error',
      secret: 'NEXTAUTH_SECRET',
      errorClass: 'Error',
    });
    expect(durationLines(lines)).toEqual([
      expect.objectContaining({
        route: '/v1/latency',
        status: 503,
        outcome: 'auth_unavailable',
      }),
    ]);
    const serialized = JSON.stringify(lines);
    expect(serialized).not.toContain(NEXTAUTH_SECRET);
    expect(serialized).not.toContain('read failed');
  });
});

const TEST_CTX = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

const ETAG = '"0123456789abcdef"';

function okBundle(secrets: Record<string, string>, missing: string[] = []) {
  return {
    status: 'ok' as const,
    workload: 'latency-ingest',
    environment: 'production' as const,
    etag: ETAG,
    stale: false,
    fetchedAt: '2026-11-27T00:00:00.000Z',
    secrets: Object.fromEntries(
      Object.entries(secrets).map(([name, value]) => [name, { value, version: 1 }])
    ),
    missing,
  };
}

/** A fresh binding per call: the client keeps one bundle per binding for the isolate. */
function stsBinding(reply: BundleBinding['getBundle'] = async () => okBundle({ NEXTAUTH_SECRET })) {
  const getBundle = vi.fn<BundleBinding['getBundle']>(reply);
  return { binding: { getBundle } satisfies BundleBinding, getBundle };
}

describe('worker entrypoint', () => {
  function env(overrides: Partial<LatencyIngestEnv> = {}): LatencyIngestEnv {
    return {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      MIN_APP_VERSION: '1.0.12',
      LATENCY_RATE_LIMITER: { limit: async () => ({ success: true }) },
      WORKER_ENV: 'production',
      STS: stsBinding().binding,
      ...overrides,
    } as unknown as LatencyIngestEnv;
  }

  it('answers GET /health', async () => {
    const response = await worker.fetch(
      new Request('https://latency.kiloapps.io/health'),
      env(),
      TEST_CTX
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      status: 'ok',
      service: 'latency-ingest',
    });
  });

  it('wires the env bindings and logs through the worker', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const response = await worker.fetch(post({ samples: [sample()] }), env(), TEST_CTX);

    expect(response.status).toBe(204);
    // One sample line plus the one per-request duration line.
    expect(log).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({
      type: 'client_latency',
      client: 'mobile',
      requestId: 'req-1',
    });
    expect(JSON.parse(String(log.mock.calls[1]?.[0]))).toMatchObject({
      route: '/v1/latency',
      method: 'POST',
      status: 204,
      outcome: 'ok',
    });
  });

  it('reads the legacy signing secret from the STS bundle', async () => {
    const sts = stsBinding();

    const response = await worker.fetch(
      post({ samples: [sample()] }),
      env({ STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key', STS: sts.binding }),
      TEST_CTX
    );

    expect(response.status).toBe(204);
    expect(sts.getBundle).toHaveBeenCalledOnce();
  });

  it('answers 503 without the STS binding even when a plain secret is present', async () => {
    const response = await worker.fetch(
      post({ samples: [sample()] }),
      env({ WORKER_ENV: 'production', STS: undefined, NEXTAUTH_SECRET }),
      TEST_CTX
    );

    expect(response.status).toBe(503);
  });

  it('attributes secret configuration failures with bounded reasons', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const cases: Array<{ overrides: Partial<LatencyIngestEnv>; reason: string }> = [
      {
        overrides: { WORKER_ENV: 'production', STS: undefined, NEXTAUTH_SECRET },
        reason: 'binding_missing',
      },
      {
        overrides: {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          STS: stsBinding(async () => okBundle({ NEXTAUTH_SECRET: '' })).binding,
        },
        reason: 'empty',
      },
      {
        overrides: { WORKER_ENV: 'development', STS: undefined, NEXTAUTH_SECRET: undefined },
        reason: 'not_configured',
      },
    ];

    for (const { overrides, reason } of cases) {
      log.mockClear();

      const response = await worker.fetch(post({ samples: [sample()] }), env(overrides), TEST_CTX);

      expect(response.status).toBe(503);
      const lines = log.mock.calls.map(([line]) => JSON.parse(String(line)));
      expect(lines).toContainEqual({
        type: 'secret_read_error',
        secret: 'NEXTAUTH_SECRET',
        errorClass: 'LatencyIngestSecretConfigError',
        secretReason: reason,
      });
      expect(JSON.stringify(lines)).not.toContain(NEXTAUTH_SECRET);
    }
  });

  it('answers 503 when the STS bundle does not serve the secret', async () => {
    const sts = stsBinding(async () => okBundle({}, ['NEXTAUTH_SECRET']));

    const response = await worker.fetch(
      post({ samples: [sample()] }),
      env({ STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key', STS: sts.binding }),
      TEST_CTX
    );

    expect(response.status).toBe(503);
  });

  it('answers 503 when the STS bundle carries an empty secret', async () => {
    const sts = stsBinding(async () => okBundle({ NEXTAUTH_SECRET: '' }));

    const response = await worker.fetch(
      post({ samples: [sample()] }),
      env({ STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key', STS: sts.binding }),
      TEST_CTX
    );

    expect(response.status).toBe(503);
  });

  it('answers 503 when STS denies the bundle request', async () => {
    const sts = stsBinding(async () => ({ status: 'denied', reason: 'unknown_workload' }));

    const response = await worker.fetch(
      post({ samples: [sample()] }),
      env({ STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key', STS: sts.binding }),
      TEST_CTX
    );

    expect(response.status).toBe(503);
  });

  it('attributes an STS denial and keeps the auth_unavailable duration line', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const sts = stsBinding(async () => ({ status: 'denied', reason: 'unknown_workload' }));

    const response = await worker.fetch(
      post({ samples: [sample()] }),
      env({ STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key', STS: sts.binding }),
      TEST_CTX
    );

    expect(response.status).toBe(503);
    const lines = log.mock.calls.map(([line]) => JSON.parse(String(line)));
    expect(lines).toContainEqual({
      type: 'secret_read_error',
      secret: 'NEXTAUTH_SECRET',
      errorClass: 'SecretUnavailableError',
      secretReason: 'denied',
      retryable: false,
      errorCode: 'denied',
    });
    expect(lines).toContainEqual(
      expect.objectContaining({
        route: '/v1/latency',
        method: 'POST',
        status: 503,
        outcome: 'auth_unavailable',
      })
    );
    expect(JSON.stringify(lines)).not.toContain(NEXTAUTH_SECRET);
  });

  it('reads the plain development secret without consulting STS', async () => {
    const sts = stsBinding();

    const response = await worker.fetch(
      post({ samples: [sample()] }),
      env({
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        WORKER_ENV: 'development',
        NEXTAUTH_SECRET,
        STS: sts.binding,
      }),
      TEST_CTX
    );

    expect(response.status).toBe(204);
    expect(sts.getBundle).not.toHaveBeenCalled();
  });
});

describe('MIN_APP_VERSION contract with the mobile app', () => {
  it('accepts the app version this tree builds', () => {
    const minAppVersion = readMinAppVersion();
    const appVersion = readAppVersion();

    expect(isVersionBelow(appVersion, minAppVersion)).toBe(false);
  });
});
