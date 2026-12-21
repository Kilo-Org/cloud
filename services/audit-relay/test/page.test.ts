import type { BundleBinding } from '@kilocode/secrets-client';
import type { BundleResult } from '@kilocode/sts-contracts';
import { afterEach, expect, it, vi } from 'vitest';
import readme from '../README.md?raw';
import { HOLE_RUNBOOK, PAGE_DEADLINE_MS, pageArchiveHole } from '../src/page';
import { pageSlack } from '../src/relay/slack';
import { SLACK_WEBHOOK, axiomOk, env, pageTexts, recordingFetch } from './helpers';

const hole = { fromSeq: 2, toSeq: 6, firstSeenAtMs: Date.parse('2026-11-25T18:00:00Z') };

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('states the exact range, first observation, read-only next step, and existing runbook link', async () => {
  const http = recordingFetch(axiomOk);
  vi.stubGlobal('fetch', http.impl);
  expect(await pageArchiveHole(env, 'sts:production:tokens:0', hole)).toBe(true);
  expect(pageTexts(http.requests)).toEqual([
    `bot: audit stream sts:production:tokens:0: seq 2..6 missing from the archive for at least 24 hours (first seen 2026-11-25T18:00:00.000Z) — next: preserve retained copies and open an incident with the producer and audit-relay owners. Check queue and archive metadata only; do not replay, rewrite, delete or disclose retained bytes. — runbook: ${HOLE_RUNBOOK}`,
  ]);
  expect(readme).toContain(`<a id="${HOLE_RUNBOOK.split('#')[1]}"></a>`);
});

it.each([
  ['production', 'O11Y_SLACK_WEBHOOK_PAGE'],
  ['development', 'AUDIT_RELAY_SLACK_WEBHOOK_PAGE'],
] as const)('uses the paging key in %s', async (environment, name) => {
  const STS: BundleBinding = {
    async getBundle() {
      return {
        status: 'ok',
        workload: 'audit-relay',
        environment,
        stale: false,
        secrets: { [name]: { value: SLACK_WEBHOOK, version: 1 } },
        missing: [],
        etag: `"${'a'.repeat(20)}"`,
        fetchedAt: new Date().toISOString(),
      };
    },
  };
  const http = recordingFetch(axiomOk);
  vi.stubGlobal('fetch', http.impl);
  const bindings = {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    STS,
    AUDIT_ENVIRONMENT: environment,
  };
  expect(await pageArchiveHole(bindings, 'sts:tokens', hole)).toBe(true);
  expect(http.requests).toHaveLength(1);
});

it('resolves an unrecognized environment to the production paging key', async () => {
  const name = 'O11Y_SLACK_WEBHOOK_PAGE';
  const STS: BundleBinding = {
    async getBundle() {
      return {
        status: 'ok',
        workload: 'audit-relay',
        environment: 'production',
        stale: false,
        secrets: { [name]: { value: SLACK_WEBHOOK, version: 1 } },
        missing: [],
        etag: `"${'a'.repeat(20)}"`,
        fetchedAt: new Date().toISOString(),
      };
    },
  };
  const http = recordingFetch(axiomOk);
  vi.stubGlobal('fetch', http.impl);
  const bindings = {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    STS,
    AUDIT_ENVIRONMENT: 'staging',
  };
  expect(await pageArchiveHole(bindings, 'sts:tokens', hole)).toBe(true);
  expect(http.requests).toHaveLength(1);
});

it('does not post when the secret becomes available after the deadline', async () => {
  vi.useFakeTimers();
  const reached = Promise.withResolvers<void>();
  const loaded = Promise.withResolvers<BundleResult>();
  const STS: BundleBinding = {
    getBundle() {
      reached.resolve();
      return loaded.promise;
    },
  };
  const http = recordingFetch(axiomOk);
  vi.stubGlobal('fetch', http.impl);
  const attempt = pageArchiveHole(
    {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      STS,
      AUDIT_ENVIRONMENT: 'production',
    },
    'sts:production:tokens:0',
    hole
  );
  await reached.promise;
  await vi.advanceTimersByTimeAsync(PAGE_DEADLINE_MS);
  expect(await attempt).toBe(false);
  loaded.resolve({
    status: 'ok',
    workload: 'audit-relay',
    environment: 'production',
    stale: false,
    secrets: { O11Y_SLACK_WEBHOOK_PAGE: { value: SLACK_WEBHOOK, version: 1 } },
    missing: [],
    etag: `"${'a'.repeat(20)}"`,
    fetchedAt: new Date().toISOString(),
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(http.requests).toEqual([]);
});

it('clears the webhook timer once the receiver answers', async () => {
  vi.useFakeTimers();
  const http = recordingFetch(axiomOk);
  expect(await pageSlack(SLACK_WEBHOOK, 'test page', http.impl)).toBe(true);
  expect(http.requests).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(0);
});
