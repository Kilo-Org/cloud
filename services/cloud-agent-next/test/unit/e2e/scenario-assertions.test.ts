import { describe, expect, it } from 'vitest';

import {
  assertMessageLifecycle,
  assertReaderCannotDeriveNonce,
  isExpectedTrpcRejection,
  parseFileReadEcho,
} from '../../e2e/scenario-assertions.js';
import type { StreamConnection } from '../../e2e/client.js';

type TestEvent = { streamEventType: string; messageId?: string };

function streamWith(events: TestEvent[]): StreamConnection {
  return {
    events: events.map(event => ({
      streamEventType: event.streamEventType,
      data: event.messageId === undefined ? {} : { messageId: event.messageId },
    })),
  } as unknown as StreamConnection;
}

const MESSAGE = 'msg_lifecycle';

describe('isExpectedTrpcRejection', () => {
  const wrongOwner = { procedure: 'answerQuestion', statuses: [403, 404] };

  it('accepts an allowed status for the named procedure', () => {
    expect(
      isExpectedTrpcRejection(
        new Error('tRPC answerQuestion failed: 403 Forbidden — FORBIDDEN: not the owner'),
        wrongOwner
      )
    ).toBe(true);
    expect(
      isExpectedTrpcRejection(
        new Error('tRPC answerQuestion failed: 404 Not Found — NOT_FOUND: question not found'),
        wrongOwner
      )
    ).toBe(true);
  });

  it('rejects a disallowed status for the named procedure', () => {
    expect(
      isExpectedTrpcRejection(
        new Error('tRPC answerQuestion failed: 500 Internal Server Error — INTERNAL_SERVER_ERROR'),
        wrongOwner
      )
    ).toBe(false);
    expect(
      isExpectedTrpcRejection(new Error('tRPC getSession failed: 403 Forbidden — FORBIDDEN'), {
        procedure: 'getSession',
        statuses: [404],
      })
    ).toBe(false);
  });

  it('rejects a rejection for a different procedure', () => {
    expect(
      isExpectedTrpcRejection(
        new Error('tRPC getSession failed: 404 Not Found — NOT_FOUND: session not found'),
        wrongOwner
      )
    ).toBe(false);
  });

  it('rejects deadline, abort and network errors', () => {
    expect(
      isExpectedTrpcRejection(
        new Error('scenario deadline exceeded during wrong owner answer'),
        wrongOwner
      )
    ).toBe(false);
    const abort = new Error('The operation was aborted');
    abort.name = 'AbortError';
    expect(isExpectedTrpcRejection(abort, wrongOwner)).toBe(false);
    expect(isExpectedTrpcRejection(new Error('fetch failed'), wrongOwner)).toBe(false);
    expect(isExpectedTrpcRejection(new Error('socket hang up'), wrongOwner)).toBe(false);
    expect(isExpectedTrpcRejection('tRPC answerQuestion failed: 403 Forbidden', wrongOwner)).toBe(
      false
    );
  });

  it('requires the expected prefix rather than a message fragment', () => {
    expect(
      isExpectedTrpcRejection(
        new Error('upstream said tRPC answerQuestion failed: 403 Forbidden — wrapped'),
        wrongOwner
      )
    ).toBe(false);
  });
});

describe('assertMessageLifecycle', () => {
  it('returns the ordered queued>sent>completed phases', () => {
    const stream = streamWith([
      { streamEventType: 'cloud.message.queued', messageId: MESSAGE },
      { streamEventType: 'cloud.message.sent', messageId: MESSAGE },
      { streamEventType: 'cloud.message.completed', messageId: MESSAGE },
    ]);
    expect(assertMessageLifecycle(stream, MESSAGE, 'turn')).toBe(
      'cloud.message.queued>cloud.message.sent>cloud.message.completed'
    );
  });

  it('rejects a failed lifecycle', () => {
    const stream = streamWith([
      { streamEventType: 'cloud.message.queued', messageId: MESSAGE },
      { streamEventType: 'cloud.message.failed', messageId: MESSAGE },
    ]);
    expect(() => assertMessageLifecycle(stream, MESSAGE, 'turn')).toThrow(/failed lifecycle/);
  });

  it('rejects a missing sent event', () => {
    const stream = streamWith([
      { streamEventType: 'cloud.message.queued', messageId: MESSAGE },
      { streamEventType: 'cloud.message.completed', messageId: MESSAGE },
    ]);
    expect(() => assertMessageLifecycle(stream, MESSAGE, 'turn')).toThrow(/no cloud.message.sent/);
  });

  it('rejects a missing completed event', () => {
    const stream = streamWith([
      { streamEventType: 'cloud.message.queued', messageId: MESSAGE },
      { streamEventType: 'cloud.message.sent', messageId: MESSAGE },
    ]);
    expect(() => assertMessageLifecycle(stream, MESSAGE, 'turn')).toThrow(
      /no cloud.message.completed after sent/
    );
  });

  it('rejects a missing queued event', () => {
    const stream = streamWith([
      { streamEventType: 'cloud.message.sent', messageId: MESSAGE },
      { streamEventType: 'cloud.message.completed', messageId: MESSAGE },
    ]);
    expect(() => assertMessageLifecycle(stream, MESSAGE, 'turn')).toThrow(
      /no cloud.message.queued/
    );
  });

  it('rejects queued arriving after sent', () => {
    const stream = streamWith([
      { streamEventType: 'cloud.message.sent', messageId: MESSAGE },
      { streamEventType: 'cloud.message.queued', messageId: MESSAGE },
      { streamEventType: 'cloud.message.completed', messageId: MESSAGE },
    ]);
    expect(() => assertMessageLifecycle(stream, MESSAGE, 'turn')).toThrow(
      /queued did not precede sent/
    );
  });

  it('ignores lifecycle events for other messages', () => {
    const stream = streamWith([
      { streamEventType: 'cloud.message.queued', messageId: 'msg_other' },
      { streamEventType: 'cloud.message.queued', messageId: MESSAGE },
      { streamEventType: 'cloud.message.sent', messageId: MESSAGE },
      { streamEventType: 'cloud.message.completed', messageId: MESSAGE },
    ]);
    expect(assertMessageLifecycle(stream, MESSAGE, 'turn')).toBe(
      'cloud.message.queued>cloud.message.sent>cloud.message.completed'
    );
  });
});

describe('parseFileReadEcho', () => {
  it('returns the body after the exact header line', () => {
    expect(parseFileReadEcho('file-read:shared.txt\nnonce-value', 'shared.txt')).toBe(
      'nonce-value'
    );
  });

  it('returns a multi-line body intact', () => {
    expect(parseFileReadEcho('file-read:a.txt\nfirst\nsecond\nthird', 'a.txt')).toBe(
      'first\nsecond\nthird'
    );
  });

  it('finds the header when it is not the first line and preserves trailing bytes', () => {
    expect(parseFileReadEcho('prefix\nfile-read:a.txt\nbody\n', 'a.txt')).toBe('body\n');
  });

  it('returns null when the exact header is absent', () => {
    expect(parseFileReadEcho('file-read:other.txt\nbody', 'a.txt')).toBeNull();
    expect(parseFileReadEcho('no echo here', 'a.txt')).toBeNull();
  });

  it('does not match a prefix of a longer path', () => {
    expect(parseFileReadEcho('file-read:shared.txt.bak\nbody', 'shared.txt')).toBeNull();
  });

  it('requires the exact header line without trailing whitespace', () => {
    expect(parseFileReadEcho('file-read:a.txt \nbody', 'a.txt')).toBeNull();
    expect(parseFileReadEcho('\tfile-read:a.txt\nbody', 'a.txt')).toBeNull();
  });
});

describe('assertReaderCannotDeriveNonce', () => {
  it('accepts a body equal to the writer-only nonce', () => {
    expect(() =>
      assertReaderCannotDeriveNonce({
        body: 'nonce-abc',
        expectedNonce: 'nonce-abc',
        readerVisible: 'nonce-from-shared.txt-rb1',
        label: 'read one',
      })
    ).not.toThrow();
  });

  it('rejects a body synthesized only from the reader path/tag', () => {
    const readerVisible = 'nonce-from-shared.txt-rb1';
    expect(() =>
      assertReaderCannotDeriveNonce({
        body: readerVisible,
        expectedNonce: 'nonce-abc',
        readerVisible,
        label: 'read one',
      })
    ).toThrow(/reader-derived value/);
  });

  it('rejects a body that is neither the nonce nor reader-derived', () => {
    expect(() =>
      assertReaderCannotDeriveNonce({
        body: 'something-else',
        expectedNonce: 'nonce-abc',
        readerVisible: 'nonce-from-shared.txt-rb1',
        label: 'read one',
      })
    ).toThrow(/expected the writer's private nonce/);
  });
});
