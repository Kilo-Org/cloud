import { describe, expect, it } from 'vitest';
import InternalReadProxyContract from './internal-read-proxy-contract.json';
import {
  INTERNAL_READ_PROXY_DB_DEFAULT_TIMEOUT_MS,
  INTERNAL_READ_PROXY_DB_MAX_ROWS,
  INTERNAL_READ_PROXY_DB_MAX_TIMEOUT_MS,
  INTERNAL_READ_PROXY_DB_MIN_TIMEOUT_MS,
  INTERNAL_READ_PROXY_MAX_REQUEST_BODY_BYTES,
  INTERNAL_READ_PROXY_PATHS,
  InternalReadProxyDbQueryRequestSchema,
} from './internal-read-proxy';
import {
  InternalReadProxyAeSqlRequestSchema,
  INTERNAL_READ_PROXY_AE_ALLOWED_DATASETS,
} from './internal-read-proxy-analytics-engine';
import {
  InternalReadProxyAxiomAplRequestSchema,
  INTERNAL_READ_PROXY_AXIOM_ALLOWED_DATASETS,
  INTERNAL_READ_PROXY_AXIOM_MAX_SPAN_MS,
} from './internal-read-proxy-axiom';
import { PosthogFlagIdSchema, PosthogFlagsListRequestSchema } from './internal-read-proxy-posthog';
import {
  PYLON_MAX_WINDOW_DAYS,
  PYLON_MESSAGES_DEFAULT_LIMIT,
  PYLON_MESSAGES_MAX_LIMIT,
  PYLON_SEARCH_DEFAULT_LIMIT,
  PYLON_SEARCH_MAX_LIMIT,
  PylonCursorSchema,
  PylonIssuesMessagesRequestSchema,
  PylonIssuesSearchRequestSchema,
} from './internal-read-proxy-pylon';
import {
  INTERNAL_READ_PROXY_R2_DEFAULT_GET_LENGTH,
  INTERNAL_READ_PROXY_R2_MAX_GET_LENGTH,
  InternalReadProxyR2GetRequestSchema,
  InternalReadProxyR2ListRequestSchema,
} from './internal-read-proxy-r2';
import { SentryCursorSchema, SentryIssuesListRequestSchema } from './internal-read-proxy-sentry';

const DAY_MS = 24 * 60 * 60 * 1000;
const START = '2026-01-01T00:00:00Z';
const BOUNDS = InternalReadProxyContract.bounds;

function iso(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 19)}Z`;
}

function repeats(pattern: string): number {
  const match = /\{1,(\d+)\}/.exec(pattern);
  if (!match) throw new Error(`expected a bounded quantifier in ${pattern}`);
  return Number(match[1]);
}

describe('internal-read-proxy shared contract parity', () => {
  it('derives every route path from the shared JSON contract', () => {
    expect(INTERNAL_READ_PROXY_PATHS).toEqual(InternalReadProxyContract.paths);
  });

  it('keeps the Pylon cursor schema in parity with the shared cursor pattern', () => {
    const pattern = new RegExp(InternalReadProxyContract.cursors.pylon);
    const max = repeats(InternalReadProxyContract.cursors.pylon);
    const samples = ['', 'a', 'A0+/=_~.%-', 'a b', 'a!b', 'x'.repeat(max), 'x'.repeat(max + 1)];
    for (const sample of samples) {
      expect(PylonCursorSchema.safeParse(sample).success).toBe(pattern.test(sample));
    }
  });

  it('keeps the Sentry cursor schema in parity with the shared cursor pattern', () => {
    const pattern = new RegExp(InternalReadProxyContract.cursors.sentry);
    const max = repeats(InternalReadProxyContract.cursors.sentry);
    const samples = [
      '0:10:0',
      '0:10:1',
      '0:10:2',
      'a:1:0',
      '0:10',
      `${'1'.repeat(max)}:${'2'.repeat(max)}:0`,
      `${'1'.repeat(max + 1)}:${'2'.repeat(max)}:0`,
    ];
    for (const sample of samples) {
      expect(SentryCursorSchema.safeParse(sample).success).toBe(pattern.test(sample));
    }
  });

  it('keeps exported Pylon and R2 constants equal to the shared bounds', () => {
    expect(PYLON_MAX_WINDOW_DAYS).toBe(BOUNDS.pylon.maxWindowDays);
    expect(PYLON_SEARCH_DEFAULT_LIMIT).toBe(BOUNDS.pylon.searchDefaultLimit);
    expect(PYLON_SEARCH_MAX_LIMIT).toBe(BOUNDS.pylon.searchMaxLimit);
    expect(PYLON_MESSAGES_DEFAULT_LIMIT).toBe(BOUNDS.pylon.messagesDefaultLimit);
    expect(PYLON_MESSAGES_MAX_LIMIT).toBe(BOUNDS.pylon.messagesMaxLimit);
    expect(INTERNAL_READ_PROXY_R2_DEFAULT_GET_LENGTH).toBe(BOUNDS.r2.defaultGetLength);
    expect(INTERNAL_READ_PROXY_R2_MAX_GET_LENGTH).toBe(BOUNDS.r2.maxGetLength);
    expect(INTERNAL_READ_PROXY_AXIOM_MAX_SPAN_MS).toBe(BOUNDS.axiom.maxSpanMs);
  });

  it('keeps DB constants and schemas aligned with the shared bounds', () => {
    expect(INTERNAL_READ_PROXY_DB_MIN_TIMEOUT_MS).toBe(BOUNDS.db.minTimeoutMs);
    expect(INTERNAL_READ_PROXY_DB_DEFAULT_TIMEOUT_MS).toBe(BOUNDS.db.defaultTimeoutMs);
    expect(INTERNAL_READ_PROXY_DB_MAX_TIMEOUT_MS).toBe(BOUNDS.db.maxTimeoutMs);
    expect(INTERNAL_READ_PROXY_DB_MAX_ROWS).toBe(BOUNDS.db.maxRows);
    expect(INTERNAL_READ_PROXY_MAX_REQUEST_BODY_BYTES).toBe(BOUNDS.db.maxRequestBodyBytes);

    const base = { sql: 'SELECT 1' };
    expect(
      InternalReadProxyDbQueryRequestSchema.safeParse({
        ...base,
        timeoutMs: BOUNDS.db.maxTimeoutMs,
        maxRows: BOUNDS.db.maxRows,
      }).success
    ).toBe(true);
    expect(
      InternalReadProxyDbQueryRequestSchema.safeParse({
        ...base,
        timeoutMs: BOUNDS.db.maxTimeoutMs + 1,
      }).success
    ).toBe(false);
    expect(
      InternalReadProxyDbQueryRequestSchema.safeParse({ ...base, maxRows: BOUNDS.db.maxRows + 1 })
        .success
    ).toBe(false);
  });

  it('keeps Pylon window and limit bounds aligned with the shared bounds', () => {
    const startMs = Date.parse(START);
    const window = {
      startTime: START,
      endTime: iso(startMs + BOUNDS.pylon.maxWindowDays * DAY_MS),
    };
    expect(PylonIssuesSearchRequestSchema.safeParse(window).success).toBe(true);
    expect(
      PylonIssuesSearchRequestSchema.safeParse({
        startTime: START,
        endTime: iso(startMs + BOUNDS.pylon.maxWindowDays * DAY_MS + 1000),
      }).success
    ).toBe(false);

    const search = { startTime: START, endTime: iso(startMs + DAY_MS) };
    expect(
      PylonIssuesSearchRequestSchema.safeParse({
        ...search,
        limit: BOUNDS.pylon.searchMaxLimit,
      }).success
    ).toBe(true);
    expect(
      PylonIssuesSearchRequestSchema.safeParse({
        ...search,
        limit: BOUNDS.pylon.searchMaxLimit + 1,
      }).success
    ).toBe(false);

    expect(
      PylonIssuesMessagesRequestSchema.safeParse({
        issueId: '1',
        limit: BOUNDS.pylon.messagesMaxLimit,
      }).success
    ).toBe(true);
    expect(
      PylonIssuesMessagesRequestSchema.safeParse({
        issueId: '1',
        limit: BOUNDS.pylon.messagesMaxLimit + 1,
      }).success
    ).toBe(false);
  });

  it('keeps Sentry, R2, Axiom, Analytics Engine, and PostHog bounds aligned', () => {
    expect(SentryIssuesListRequestSchema.safeParse({ limit: BOUNDS.sentry.maxLimit }).success).toBe(
      true
    );
    expect(
      SentryIssuesListRequestSchema.safeParse({ limit: BOUNDS.sentry.maxLimit + 1 }).success
    ).toBe(false);

    const bucket = 'cloud-agent-runtime';
    expect(
      InternalReadProxyR2ListRequestSchema.safeParse({
        bucket,
        limit: BOUNDS.r2.listMaxLimit,
      }).success
    ).toBe(true);
    expect(
      InternalReadProxyR2ListRequestSchema.safeParse({
        bucket,
        limit: BOUNDS.r2.listMaxLimit + 1,
      }).success
    ).toBe(false);
    expect(
      InternalReadProxyR2GetRequestSchema.safeParse({
        bucket,
        key: 'obj',
        length: BOUNDS.r2.maxGetLength,
      }).success
    ).toBe(true);
    expect(
      InternalReadProxyR2GetRequestSchema.safeParse({
        bucket,
        key: 'obj',
        length: BOUNDS.r2.maxGetLength + 1,
      }).success
    ).toBe(false);

    const axiomBase = {
      apl: '["vercel"] | count',
      startTime: START,
      endTime: iso(Date.parse(START) + DAY_MS),
    };
    expect(
      InternalReadProxyAxiomAplRequestSchema.safeParse({
        ...axiomBase,
        maxRows: BOUNDS.axiom.maxRows,
        timeoutMs: BOUNDS.axiom.maxTimeoutMs,
      }).success
    ).toBe(true);
    expect(
      InternalReadProxyAxiomAplRequestSchema.safeParse({
        ...axiomBase,
        maxRows: BOUNDS.axiom.maxRows + 1,
      }).success
    ).toBe(false);
    expect(
      InternalReadProxyAxiomAplRequestSchema.safeParse({
        ...axiomBase,
        timeoutMs: BOUNDS.axiom.maxTimeoutMs + 1,
      }).success
    ).toBe(false);
    expect(
      InternalReadProxyAxiomAplRequestSchema.safeParse({
        ...axiomBase,
        endTime: iso(Date.parse(START) + BOUNDS.axiom.maxSpanMs),
      }).success
    ).toBe(true);
    expect(
      InternalReadProxyAxiomAplRequestSchema.safeParse({
        ...axiomBase,
        endTime: iso(Date.parse(START) + BOUNDS.axiom.maxSpanMs + 1000),
      }).success
    ).toBe(false);

    const aeBase = { sql: 'SELECT 1' };
    expect(
      InternalReadProxyAeSqlRequestSchema.safeParse({
        ...aeBase,
        maxRows: BOUNDS.analyticsEngine.maxRows,
        timeoutMs: BOUNDS.analyticsEngine.maxTimeoutMs,
      }).success
    ).toBe(true);
    expect(
      InternalReadProxyAeSqlRequestSchema.safeParse({
        ...aeBase,
        maxRows: BOUNDS.analyticsEngine.maxRows + 1,
      }).success
    ).toBe(false);
    expect(
      InternalReadProxyAeSqlRequestSchema.safeParse({
        ...aeBase,
        timeoutMs: BOUNDS.analyticsEngine.maxTimeoutMs + 1,
      }).success
    ).toBe(false);

    expect(
      PosthogFlagsListRequestSchema.safeParse({
        limit: BOUNDS.posthog.maxLimit,
        offset: BOUNDS.posthog.maxOffset,
      }).success
    ).toBe(true);
    expect(
      PosthogFlagsListRequestSchema.safeParse({ limit: BOUNDS.posthog.maxLimit + 1 }).success
    ).toBe(false);
    expect(
      PosthogFlagsListRequestSchema.safeParse({ offset: BOUNDS.posthog.maxOffset + 1 }).success
    ).toBe(false);
    expect(PosthogFlagIdSchema.safeParse(BOUNDS.posthog.minFlagId).success).toBe(true);
    expect(PosthogFlagIdSchema.safeParse(BOUNDS.posthog.minFlagId - 1).success).toBe(false);
    expect(PosthogFlagIdSchema.safeParse(BOUNDS.posthog.maxFlagId).success).toBe(true);
    expect(PosthogFlagIdSchema.safeParse(BOUNDS.posthog.maxFlagId + 1).success).toBe(false);

    // Sanity: the dataset allowlists remain runtime values from the contracts modules.
    expect(INTERNAL_READ_PROXY_AE_ALLOWED_DATASETS.length).toBeGreaterThan(0);
    expect(INTERNAL_READ_PROXY_AXIOM_ALLOWED_DATASETS.length).toBeGreaterThan(0);
  });
});
