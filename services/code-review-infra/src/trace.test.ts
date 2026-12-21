import { describe, expect, it } from 'vitest';
import {
  parseTraceContext,
  parseTraceparent,
  traceHeaders,
  traceLogFields,
  validateTracestate,
  withTraceHeaders,
} from './trace';

const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const PARENT_ID = '00f067aa0ba902b7';
const VALID_TRACEPARENT = `00-${TRACE_ID}-${PARENT_ID}-01`;
const VALID_TRACESTATE = 'rojo=00f067aa0ba902b7,congo=t61rcWkgMzE';

function headers(values: Record<string, string>): Headers {
  return new Headers(values);
}

describe('parseTraceparent', () => {
  it('accepts a canonical W3C traceparent and extracts its trace id', () => {
    expect(parseTraceparent(VALID_TRACEPARENT)).toEqual({
      traceparent: VALID_TRACEPARENT,
      traceId: TRACE_ID,
    });
  });

  it.each([
    ['an invalid version', `ff-${TRACE_ID}-${PARENT_ID}-01`],
    ['a zero trace id', `00-${'0'.repeat(32)}-${PARENT_ID}-01`],
    ['a zero parent id', `00-${TRACE_ID}-${'0'.repeat(16)}-01`],
    ['a short trace id', `00-${TRACE_ID.slice(1)}-${PARENT_ID}-01`],
    ['a short parent id', `00-${TRACE_ID}-${PARENT_ID.slice(1)}-01`],
    ['uppercase hex', `00-${TRACE_ID.toUpperCase()}-${PARENT_ID}-01`],
    ['non-hex characters', `00-${'g'.repeat(32)}-${PARENT_ID}-01`],
    ['a malformed flags field', `00-${TRACE_ID}-${PARENT_ID}-1`],
    ['trailing fields', `${VALID_TRACEPARENT}-extra`],
    ['an empty value', ''],
  ])('rejects %s', (_label, value) => {
    expect(parseTraceparent(value)).toBeUndefined();
  });

  it('rejects absent values', () => {
    expect(parseTraceparent(null)).toBeUndefined();
    expect(parseTraceparent(undefined)).toBeUndefined();
  });
});

describe('validateTracestate', () => {
  it('accepts bounded printable ASCII', () => {
    expect(validateTracestate(VALID_TRACESTATE)).toBe(VALID_TRACESTATE);
    const maxLength = 'a'.repeat(512);
    expect(validateTracestate(maxLength)).toBe(maxLength);
  });

  it.each([
    ['empty', ''],
    ['a CR', 'rojo=1\r'],
    ['a LF', 'rojo=1\n'],
    ['a control character', 'rojo=1\u0000'],
    ['a non-ASCII character', 'rojo=1\u00e9'],
    ['513 bytes', 'a'.repeat(513)],
  ])('drops %s', (_label, value) => {
    expect(validateTracestate(value)).toBeUndefined();
  });
});

describe('parseTraceContext', () => {
  it('extracts traceparent and tracestate together', () => {
    expect(
      parseTraceContext(headers({ traceparent: VALID_TRACEPARENT, tracestate: VALID_TRACESTATE }))
    ).toEqual({
      traceparent: VALID_TRACEPARENT,
      tracestate: VALID_TRACESTATE,
      traceId: TRACE_ID,
    });
  });

  it('drops the whole context when traceparent is malformed', () => {
    expect(
      parseTraceContext(
        headers({
          traceparent: `ff-${TRACE_ID}-${PARENT_ID}-01`,
          tracestate: VALID_TRACESTATE,
        })
      )
    ).toBeUndefined();
  });

  it('drops only a malformed tracestate while keeping a valid traceparent', () => {
    const rawHeaders = {
      get: (name: string) =>
        name === 'traceparent'
          ? VALID_TRACEPARENT
          : name === 'tracestate'
            ? 'rojo=1\r\ninjected=1'
            : null,
    };
    expect(parseTraceContext(rawHeaders)).toEqual({
      traceparent: VALID_TRACEPARENT,
      traceId: TRACE_ID,
    });
  });

  it('ignores tracestate without a valid traceparent', () => {
    expect(parseTraceContext(headers({ tracestate: VALID_TRACESTATE }))).toBeUndefined();
  });
});

describe('outbound trace helpers', () => {
  const context = {
    traceparent: VALID_TRACEPARENT,
    tracestate: VALID_TRACESTATE,
    traceId: TRACE_ID,
  };

  it('serializes only the headers present in the context', () => {
    expect(traceHeaders(context)).toEqual({
      traceparent: VALID_TRACEPARENT,
      tracestate: VALID_TRACESTATE,
    });
    expect(traceHeaders({ traceparent: VALID_TRACEPARENT, traceId: TRACE_ID })).toEqual({
      traceparent: VALID_TRACEPARENT,
    });
  });

  it('merges trace headers without overriding auth or content headers', () => {
    const original = {
      Authorization: 'Bearer token',
      'Content-Type': 'application/json',
      traceparent: 'original',
    };
    expect(withTraceHeaders(original, context)).toEqual({
      Authorization: 'Bearer token',
      'Content-Type': 'application/json',
      traceparent: VALID_TRACEPARENT,
      tracestate: VALID_TRACESTATE,
    });
    expect(original.traceparent).toBe('original');
  });

  it('leaves headers untouched without a context', () => {
    const original = { Authorization: 'Bearer token' };
    expect(withTraceHeaders(original, undefined)).toBe(original);
  });

  it('emits bounded log correlation fields', () => {
    expect(traceLogFields(context)).toEqual({ traceId: TRACE_ID });
    expect(traceLogFields(undefined)).toEqual({});
  });
});
