import { describe, expect, it } from 'vitest';
import {
  extractQueueTraceContext,
  parseQueueTraceContext,
  parseTraceContext,
  parseTraceparent,
  toQueueTraceCarrier,
  traceHeaders,
  traceLogFields,
  validateTracestate,
} from './trace';

const VALID_TRACEPARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';

describe('parseTraceparent', () => {
  it('accepts a canonical W3C traceparent', () => {
    expect(parseTraceparent(VALID_TRACEPARENT)).toEqual({
      traceparent: VALID_TRACEPARENT,
      traceId: TRACE_ID,
    });
  });

  it.each([
    ['absent', undefined],
    ['null', null],
    ['empty', ''],
    ['version ff', 'ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01'],
    ['all-zero trace id', '00-00000000000000000000000000000000-00f067aa0ba902b7-01'],
    ['all-zero parent id', '00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01'],
    ['uppercase hex', '00-4BF92F3577B34DA6A3CE929D0E0E4736-00f067aa0ba902b7-01'],
    ['missing flags', '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7'],
    ['oversized field', `00-${TRACE_ID}-00f067aa0ba902b7-01-00`],
    ['non-hex', 'zz-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01'],
    ['not a traceparent', 'not-a-traceparent'],
  ] as const)('rejects %s', (_description, value) => {
    expect(parseTraceparent(value)).toBeUndefined();
  });
});

describe('validateTracestate', () => {
  it.each([
    ['a single entry', 'congo=t61rcWkgMzE'],
    ['multiple entries', 'congo=t61rcWkgMzE,rojo=00f067aa0ba902b7'],
    ['512 printable ASCII bytes', 'a'.repeat(512)],
    ['space (0x20)', 'vendor=a b'],
    ['tilde (0x7e)', 'vendor=~'],
  ])('accepts %s', (_description, value) => {
    expect(validateTracestate(value)).toBe(value);
  });

  it('enforces the exact printable-ASCII boundaries', () => {
    expect(validateTracestate('vendor=a b')).toBe('vendor=a b');
    expect(validateTracestate('vendor=~')).toBe('vendor=~');
    expect(validateTracestate('vendor=a\u001fb')).toBeUndefined();
    expect(validateTracestate('vendor=a\u007fb')).toBeUndefined();
  });

  it.each([
    ['absent', undefined],
    ['null', null],
    ['empty', ''],
    ['513 bytes', 'a'.repeat(513)],
    ['CRLF injection', 'evil=1\r\nX-Injected: yes'],
    ['control character', 'evil=1\u0000'],
    ['non-ASCII', 'vendor=值的'],
    ['tab', 'vendor=\t1'],
    ['unit separator (0x1f)', 'vendor=a\u001fb'],
    ['DEL (0x7f)', 'vendor=a\u007fb'],
  ] as const)('rejects %s', (_description, value) => {
    expect(validateTracestate(value)).toBeUndefined();
  });
});

describe('parseTraceContext', () => {
  function headers(values: Record<string, string>) {
    return {
      get(name: string) {
        return values[name] ?? null;
      },
    };
  }

  it('returns valid traceparent and tracestate', () => {
    expect(
      parseTraceContext(
        headers({ traceparent: VALID_TRACEPARENT, tracestate: 'congo=t61rcWkgMzE' })
      )
    ).toEqual({
      traceparent: VALID_TRACEPARENT,
      tracestate: 'congo=t61rcWkgMzE',
      traceId: TRACE_ID,
    });
  });

  it('drops a malformed tracestate while preserving a valid traceparent', () => {
    expect(
      parseTraceContext(
        headers({ traceparent: VALID_TRACEPARENT, tracestate: 'evil=1\r\nX-Injected: yes' })
      )
    ).toEqual({ traceparent: VALID_TRACEPARENT, traceId: TRACE_ID });
  });

  it('drops the whole context when traceparent is malformed', () => {
    expect(
      parseTraceContext(
        headers({
          traceparent: 'ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
          tracestate: 'congo=t61rcWkgMzE',
        })
      )
    ).toBeUndefined();
  });

  it('returns undefined when traceparent is absent', () => {
    expect(parseTraceContext(headers({ tracestate: 'congo=t61rcWkgMzE' }))).toBeUndefined();
  });
});

describe('trace serialization and log fields', () => {
  it('serializes validated trace headers only', () => {
    const context = parseTraceContext(
      new Headers({ traceparent: VALID_TRACEPARENT, tracestate: 'congo=t61rcWkgMzE' })
    );
    expect(traceHeaders(context)).toEqual({
      traceparent: VALID_TRACEPARENT,
      tracestate: 'congo=t61rcWkgMzE',
    });
    expect(traceHeaders(undefined)).toEqual({});
  });

  it('logs only the trace id', () => {
    const context = parseTraceContext(new Headers({ traceparent: VALID_TRACEPARENT }));
    expect(traceLogFields(context)).toEqual({ traceId: TRACE_ID });
    expect(traceLogFields(undefined)).toEqual({});
  });
});

describe('toQueueTraceCarrier', () => {
  it('returns an empty object when untraced', () => {
    expect(toQueueTraceCarrier(undefined)).toEqual({});
  });

  it('includes traceparent and omits tracestate when absent', () => {
    expect(toQueueTraceCarrier({ traceparent: VALID_TRACEPARENT, traceId: TRACE_ID })).toEqual({
      trace_context: { traceparent: VALID_TRACEPARENT },
    });
  });

  it('includes both traceparent and tracestate when present', () => {
    expect(
      toQueueTraceCarrier({
        traceparent: VALID_TRACEPARENT,
        tracestate: 'congo=t61rcWkgMzE',
        traceId: TRACE_ID,
      })
    ).toEqual({
      trace_context: {
        traceparent: VALID_TRACEPARENT,
        tracestate: 'congo=t61rcWkgMzE',
      },
    });
  });
});

describe('parseQueueTraceContext', () => {
  it('parses a valid carrier', () => {
    expect(
      parseQueueTraceContext({
        traceparent: VALID_TRACEPARENT,
        tracestate: 'congo=t61rcWkgMzE',
      })
    ).toEqual({
      traceparent: VALID_TRACEPARENT,
      tracestate: 'congo=t61rcWkgMzE',
      traceId: TRACE_ID,
    });
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['array', []],
    ['string', 'x'],
    ['missing traceparent', {}],
    ['non-string traceparent', { traceparent: 42 }],
    ['malformed traceparent', { traceparent: 'not-a-traceparent' }],
  ])('returns undefined for %s', (_description, raw) => {
    expect(parseQueueTraceContext(raw)).toBeUndefined();
  });

  it('drops a malformed tracestate while preserving a valid traceparent', () => {
    expect(
      parseQueueTraceContext({
        traceparent: VALID_TRACEPARENT,
        tracestate: 'evil=1\r\nX-Injected: yes',
      })
    ).toEqual({ traceparent: VALID_TRACEPARENT, traceId: TRACE_ID });
  });
});

describe('extractQueueTraceContext', () => {
  it('extracts and strips trace_context while preserving other keys', () => {
    const body = {
      trace_context: { traceparent: VALID_TRACEPARENT, tracestate: 'congo=t61rcWkgMzE' },
      kind: 'tagged',
      unknown: 'kept',
    };
    expect(extractQueueTraceContext(body)).toEqual({
      body: { kind: 'tagged', unknown: 'kept' },
      trace: {
        traceparent: VALID_TRACEPARENT,
        tracestate: 'congo=t61rcWkgMzE',
        traceId: TRACE_ID,
      },
    });
  });

  it('strips a malformed own trace_context without leaving it on the body', () => {
    expect(extractQueueTraceContext({ trace_context: 'bad', other: 1 })).toEqual({
      body: { other: 1 },
      trace: undefined,
    });
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['string', 'value'],
    ['number', 42],
    ['array', ['x']],
    ['object without trace_context', { kind: 'tagged' }],
  ])('returns the original %s body unchanged', (_description, body) => {
    const result = extractQueueTraceContext(body);
    expect(result.body).toBe(body);
    expect(result.trace).toBeUndefined();
  });

  it('does not extract an inherited trace_context property', () => {
    const body = Object.create({ trace_context: { traceparent: VALID_TRACEPARENT } }) as object;
    const result = extractQueueTraceContext(body);
    expect(result.body).toBe(body);
    expect(result.trace).toBeUndefined();
  });

  it('leaves own-kind envelopes untouched when skipTagged is set', () => {
    const body = { kind: 'tagged', trace_context: { traceparent: VALID_TRACEPARENT } };
    const result = extractQueueTraceContext(body, { skipTagged: true });
    expect(result.body).toBe(body);
    expect(result.trace).toBeUndefined();
  });

  it('extracts from an own-kind envelope by default', () => {
    const body = { kind: 'tagged', trace_context: { traceparent: VALID_TRACEPARENT } };
    expect(extractQueueTraceContext(body, { skipTagged: false })).toEqual({
      body: { kind: 'tagged' },
      trace: { traceparent: VALID_TRACEPARENT, traceId: TRACE_ID },
    });
  });

  it('extracts when kind is inherited even with skipTagged set', () => {
    const body = Object.assign(Object.create({ kind: 'tagged' }) as object, {
      trace_context: { traceparent: VALID_TRACEPARENT },
    });
    expect(extractQueueTraceContext(body, { skipTagged: true })).toEqual({
      body: {},
      trace: { traceparent: VALID_TRACEPARENT, traceId: TRACE_ID },
    });
  });
});
