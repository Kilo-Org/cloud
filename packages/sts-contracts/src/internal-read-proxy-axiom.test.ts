import { describe, expect, it } from 'vitest';
import {
  InternalReadProxyAxiomAplRequestSchema,
  InternalReadProxyAxiomAplResultSchema,
} from './internal-read-proxy-axiom';

const request = {
  apl: "['vercel'] | count",
  startTime: '2025-01-01T00:00:00Z',
  endTime: '2025-01-08T00:00:00Z',
};

describe('Axiom APL request contract', () => {
  it('accepts a seven-day UTC range and trims query text', () => {
    expect(
      InternalReadProxyAxiomAplRequestSchema.parse({ ...request, apl: ` ${request.apl}\n` })
    ).toEqual(request);
  });

  it.each([
    { endTime: request.startTime },
    { endTime: '2024-12-31T23:59:59Z' },
    { endTime: '2025-01-08T00:00:00.001Z' },
    { startTime: '2025-01-01' },
    { apl: '   ' },
    { apl: 'x'.repeat(16_385) },
    { maxRows: 1_001 },
    { maxRows: 1.25 },
    { timeoutMs: 999 },
    { timeoutMs: 30_001 },
    { origin: 'https://example.test' },
  ])('refuses invalid request fields (case %#)', fields => {
    expect(
      InternalReadProxyAxiomAplRequestSchema.safeParse({ ...request, ...fields }).success
    ).toBe(false);
  });
});

describe('Axiom APL result contract', () => {
  const result = {
    status: 'ok',
    columns: [{ name: 'data', type: 'dynamic' }],
    rows: [[{ context: [1, null, false] }]],
    rowCount: 1,
    truncated: false,
    isPartial: true,
    isEstimate: true,
    durationMs: 5,
  };

  it('accepts dynamic cells and standard service refusals', () => {
    expect(InternalReadProxyAxiomAplResultSchema.parse(result)).toEqual(result);
    expect(InternalReadProxyAxiomAplResultSchema.parse({ status: 'not_configured' })).toEqual({
      status: 'not_configured',
    });
  });

  it('refuses non-boolean estimate metadata', () => {
    expect(
      InternalReadProxyAxiomAplResultSchema.safeParse({ ...result, isEstimate: 'true' }).success
    ).toBe(false);
  });

  it('rejects a response with more than 200 columns even with no rows', () => {
    const columns = Array.from({ length: 201 }, (_, i) => ({ name: `field${i}`, type: 'string' }));
    const emptyResult = { ...result, rows: [], rowCount: 0 };
    expect(
      InternalReadProxyAxiomAplResultSchema.safeParse({ ...emptyResult, columns }).success
    ).toBe(false);
    expect(
      InternalReadProxyAxiomAplResultSchema.safeParse({
        ...emptyResult,
        columns: columns.slice(0, 200),
      }).success
    ).toBe(true);
  });

  it('refuses inconsistent row counts and widths', () => {
    expect(
      InternalReadProxyAxiomAplResultSchema.safeParse({ ...result, rowCount: 0 }).success
    ).toBe(false);
    expect(InternalReadProxyAxiomAplResultSchema.safeParse({ ...result, rows: [[]] }).success).toBe(
      false
    );
  });
});
