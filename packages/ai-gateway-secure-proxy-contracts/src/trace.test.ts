import { describe, expect, it } from 'vitest';
import {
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

describe('queue trace carrier', () => {
  it('serializes a trace context into queue fields', () => {
    expect(toQueueTraceCarrier(undefined)).toEqual({});
    expect(
      toQueueTraceCarrier({
        traceparent: VALID_TRACEPARENT,
        traceId: TRACE_ID,
      })
    ).toEqual({ trace_context: { traceparent: VALID_TRACEPARENT } });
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

  it.each([
    ['absent', undefined],
    ['null', null],
    ['an array', [VALID_TRACEPARENT]],
    ['a string', VALID_TRACEPARENT],
    ['a malformed traceparent', { traceparent: 'not-a-traceparent' }],
    ['a non-string traceparent', { traceparent: 123 }],
  ] as const)('parses %s as undefined', (_description, raw) => {
    expect(parseQueueTraceContext(raw)).toBeUndefined();
  });

  it('parses valid queue fields and drops a malformed tracestate', () => {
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
    expect(
      parseQueueTraceContext({
        traceparent: VALID_TRACEPARENT,
        tracestate: 'evil=1\r\nX-Injected: yes',
      })
    ).toEqual({ traceparent: VALID_TRACEPARENT, traceId: TRACE_ID });
  });
});
