import { describe, expect, it } from 'vitest';
import {
  decodeWrapperTunnelFrame,
  encodePreviewTunnelFrame,
  PREVIEW_TUNNEL_DATA_MAX_BYTES,
  PREVIEW_TUNNEL_FRAME_HEADER_BYTES,
  PREVIEW_TUNNEL_WINDOW_BYTES,
} from './preview-tunnel-protocol.js';
import {
  CreditGate,
  InboundBody,
  PREVIEW_TUNNEL_CREDIT_THRESHOLD_BYTES,
  pumpBody,
} from './preview-tunnel-stream.js';

type InboundBodyInternals = {
  buffer: Uint8Array | null;
  single: Uint8Array | null;
};

function internals(body: InboundBody): InboundBodyInternals {
  return body as unknown as InboundBodyInternals;
}

function expectBytesEqual(actual: Uint8Array, expected: Uint8Array): void {
  expect(actual.byteLength).toBe(expected.byteLength);
  let firstDifference = -1;
  for (let index = 0; index < expected.byteLength; index += 1) {
    if (actual[index] !== expected[index]) {
      firstDifference = index;
      break;
    }
  }
  expect(firstDifference).toBe(-1);
}

describe('CreditGate', () => {
  it('starts with one window and waits for a grant', async () => {
    const gate = new CreditGate();
    await gate.take(PREVIEW_TUNNEL_WINDOW_BYTES);
    let taken = false;
    const waiting = gate.take(10).then(() => {
      taken = true;
    });
    await Promise.resolve();
    expect(taken).toBe(false);
    expect(gate.grant(10)).toBe(true);
    await waiting;
    expect(taken).toBe(true);
  });

  it('accepts a zero grant and refuses a grant over the window', async () => {
    const gate = new CreditGate();
    expect(gate.grant(0)).toBe(true);
    expect(gate.grant(1)).toBe(false);
    await gate.take(100);
    expect(gate.grant(100)).toBe(true);
    expect(gate.grant(1)).toBe(false);
  });

  it('rejects a waiting take when it fails', async () => {
    const gate = new CreditGate();
    await gate.take(PREVIEW_TUNNEL_WINDOW_BYTES);
    const waiting = gate.take(1);
    gate.fail(new Error('tunnel closed'));
    await expect(waiting).rejects.toThrow('tunnel closed');
  });
});

describe('InboundBody', () => {
  it('batches consumed credit until half the window is reached', async () => {
    const consumed: number[] = [];
    const body = new InboundBody({ onConsumed: bytes => consumed.push(bytes), onCancel: () => {} });
    const half = PREVIEW_TUNNEL_CREDIT_THRESHOLD_BYTES;
    expect(half).toBe(PREVIEW_TUNNEL_WINDOW_BYTES / 2);
    const reader = body.stream.getReader();
    expect(body.push(new Uint8Array(half))).toBe(true);
    for (let read = 0; read < 2; read += 1) {
      const next = await reader.read();
      if (next.done) throw new Error('Expected body data');
      expect(next.value.byteLength).toBe(PREVIEW_TUNNEL_DATA_MAX_BYTES);
    }
    expect(consumed).toEqual([half]);
    expect(body.push(new Uint8Array(100))).toBe(true);
    body.end();
    expect((await reader.read()).value?.byteLength).toBe(100);
    expect((await reader.read()).done).toBe(true);
    expect(consumed).toEqual([half]);
  });

  it('hands a single queued frame straight to the reader without a receive ring', async () => {
    const body = new InboundBody({ onConsumed: () => {}, onCancel: () => {} });
    const backing = new Uint8Array(1024 * 1024).fill(7);
    const input = backing.subarray(100, 164);
    expect(body.push(input)).toBe(true);
    input[0] = 1;
    expect(internals(body).buffer).toBeNull();
    const single = internals(body).single;
    expect(single).not.toBeNull();
    expect(single!.byteLength).toBe(64);
    expect(single!.buffer.byteLength).toBe(64);
    const next = await body.stream.getReader().read();
    expect(next.value).toBe(single);
    expect(next.value![0]).toBe(7);
    expect(internals(body).single).toBeNull();
  });

  it('adopts a near-sized decoded data frame without copying its payload', async () => {
    const body = new InboundBody({ onConsumed: () => {}, onCancel: () => {} });
    const payload = new Uint8Array(PREVIEW_TUNNEL_DATA_MAX_BYTES);
    payload[0] = 1;
    payload[payload.length - 1] = 2;
    const encoded = encodePreviewTunnelFrame({ type: 'data', stream: 1, bytes: payload });
    const decoded = decodeWrapperTunnelFrame(encoded);
    if (!decoded.ok || decoded.frame.type !== 'data') throw new Error('Expected DATA frame');
    const frameBytes = decoded.frame.bytes;
    expect(frameBytes.buffer.byteLength - frameBytes.byteLength).toBe(
      PREVIEW_TUNNEL_FRAME_HEADER_BYTES
    );
    expect(body.push(frameBytes)).toBe(true);
    const single = internals(body).single;
    expect(single).toBe(frameBytes);
    expect(single?.buffer).toBe(frameBytes.buffer);
    expectBytesEqual(single!, payload);
    const next = await body.stream.getReader().read();
    expect(next.value).toBe(frameBytes);
    expectBytesEqual(next.value!, payload);
    expect(internals(body).single).toBeNull();
  });

  it('coalesces an adopted frame with a following frame', async () => {
    const body = new InboundBody({ onConsumed: () => {}, onCancel: () => {} });
    const firstPayload = new Uint8Array([1, 2, 3, 4]);
    const secondPayload = new Uint8Array([5, 6, 7]);
    const first = decodeWrapperTunnelFrame(
      encodePreviewTunnelFrame({ type: 'data', stream: 1, bytes: firstPayload })
    );
    if (!first.ok || first.frame.type !== 'data') throw new Error('Expected DATA frame');
    expect(body.push(first.frame.bytes)).toBe(true);
    expect(internals(body).single).toBe(first.frame.bytes);
    const second = decodeWrapperTunnelFrame(
      encodePreviewTunnelFrame({ type: 'data', stream: 1, bytes: secondPayload })
    );
    if (!second.ok || second.frame.type !== 'data') throw new Error('Expected DATA frame');
    expect(body.push(second.frame.bytes)).toBe(true);
    expect(internals(body).single).toBeNull();
    body.end();
    const next = await new Response(body.stream).arrayBuffer();
    expectBytesEqual(new Uint8Array(next), Uint8Array.from([...firstPayload, ...secondPayload]));
  });

  it('grows the receive ring geometrically and linearizes wrapped bytes', async () => {
    const body = new InboundBody({ onConsumed: () => {}, onCancel: () => {} });
    const first = new Uint8Array(60_000).fill(1);
    const second = new Uint8Array(PREVIEW_TUNNEL_DATA_MAX_BYTES).fill(2);
    expect(body.push(first)).toBe(true);
    expect(body.push(second)).toBe(true);
    expect(internals(body).buffer?.byteLength).toBe(131_072);
    const reader = body.stream.getReader();
    const head = await reader.read();
    expect(head.value?.byteLength).toBe(PREVIEW_TUNNEL_DATA_MAX_BYTES);
    const third = new Uint8Array(60_000).fill(3);
    expect(body.push(third)).toBe(true);
    expect(body.buffered).toBe(120_000);
    const fourth = new Uint8Array(20_000).fill(4);
    expect(body.push(fourth)).toBe(true);
    expect(body.buffered).toBe(140_000);
    expect(internals(body).buffer?.byteLength).toBe(PREVIEW_TUNNEL_WINDOW_BYTES);
    body.end();
    const actual = new Uint8Array(205_536);
    let offset = 0;
    for (const part of [head.value!, ...(await readAll(reader))]) {
      expect(part.byteLength).toBeLessThanOrEqual(PREVIEW_TUNNEL_DATA_MAX_BYTES);
      actual.set(part, offset);
      offset += part.byteLength;
    }
    const expected = new Uint8Array(actual.length);
    expected.set(first, 0);
    expected.set(second, first.byteLength);
    expected.set(third, first.byteLength + second.byteLength);
    expected.set(fourth, first.byteLength + second.byteLength + third.byteLength);
    expect(offset).toBe(expected.byteLength);
    expectBytesEqual(actual, expected);
  });

  it.each(['end', 'fail', 'cancel'] as const)(
    'clears pending credit on %s without a trailing grant',
    async action => {
      const consumed: number[] = [];
      const body = new InboundBody({
        onConsumed: bytes => consumed.push(bytes),
        onCancel: () => {},
      });
      expect(body.push(new Uint8Array(PREVIEW_TUNNEL_CREDIT_THRESHOLD_BYTES))).toBe(true);
      const reader = body.stream.getReader();
      const head = await reader.read();
      expect(head.value?.byteLength).toBe(PREVIEW_TUNNEL_DATA_MAX_BYTES);
      expect(consumed).toEqual([]);
      if (action === 'end') {
        body.end();
        const rest = await readAll(reader);
        expect(rest.reduce((sum, part) => sum + part.byteLength, 0)).toBe(
          PREVIEW_TUNNEL_CREDIT_THRESHOLD_BYTES - PREVIEW_TUNNEL_DATA_MAX_BYTES
        );
      } else if (action === 'fail') {
        body.fail(new Error('tunnel closed'));
      } else {
        await reader.cancel();
      }
      expect(consumed).toEqual([]);
    }
  );

  it('coalesces a window of tiny decoded frames into bounded output chunks', async () => {
    const consumed: number[] = [];
    const body = new InboundBody({ onConsumed: bytes => consumed.push(bytes), onCancel: () => {} });
    const expected = Uint8Array.from(
      { length: PREVIEW_TUNNEL_WINDOW_BYTES },
      (_, index) => index % 251
    );
    const template = encodePreviewTunnelFrame({
      type: 'data',
      stream: 1,
      bytes: new Uint8Array([0]),
    });
    for (const byte of expected) {
      template[template.byteLength - 1] = byte;
      // Each decoded frame is a single-use view of its own message buffer.
      const decoded = decodeWrapperTunnelFrame(template.slice());
      if (!decoded.ok || decoded.frame.type !== 'data' || !body.push(decoded.frame.bytes)) {
        throw new Error('A DATA frame within the receive window must be accepted');
      }
    }
    expect(body.buffered).toBe(PREVIEW_TUNNEL_WINDOW_BYTES);
    expect(consumed).toEqual([]);
    body.end();
    const reader = body.stream.getReader();
    const actual = new Uint8Array(expected.length);
    let offset = 0;
    let chunks = 0;
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      actual.set(next.value, offset);
      offset += next.value.length;
      chunks += 1;
    }
    expectBytesEqual(actual, expected);
    expect(offset).toBe(expected.length);
    expect(chunks).toBeLessThanOrEqual(PREVIEW_TUNNEL_WINDOW_BYTES / PREVIEW_TUNNEL_DATA_MAX_BYTES);
    expect(consumed).toEqual([]);
  });

  it('preserves unread and consumed bytes when receive storage wraps', async () => {
    const body = new InboundBody({ onConsumed: () => {}, onCancel: () => {} });
    const initial = new Uint8Array(PREVIEW_TUNNEL_WINDOW_BYTES / 2 + 17).fill(1);
    body.push(initial);
    const reader = body.stream.getReader();
    const first = await reader.read();
    if (first.done) throw new Error('Expected body data');
    const refill = new Uint8Array(
      PREVIEW_TUNNEL_WINDOW_BYTES - initial.length + first.value.length
    ).fill(2);
    for (let offset = 0; offset < refill.length; offset += PREVIEW_TUNNEL_DATA_MAX_BYTES) {
      expect(body.push(refill.subarray(offset, offset + PREVIEW_TUNNEL_DATA_MAX_BYTES))).toBe(true);
    }
    expect(body.push(new Uint8Array(1))).toBe(false);
    body.end();
    const remaining: Uint8Array[] = [];
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      remaining.push(next.value);
    }
    expectBytesEqual(first.value, new Uint8Array(first.value.length).fill(1));
    const actual = new Uint8Array(PREVIEW_TUNNEL_WINDOW_BYTES);
    let offset = 0;
    for (const part of remaining) {
      actual.set(part, offset);
      offset += part.length;
    }
    expect(offset).toBe(actual.length);
    expectBytesEqual(
      actual.subarray(0, initial.length - first.value.length),
      initial.subarray(first.value.length)
    );
    expectBytesEqual(actual.subarray(initial.length - first.value.length), refill);
  });

  it('holds one window and refuses data over it', () => {
    const body = new InboundBody({ onConsumed: () => {}, onCancel: () => {} });
    expect(body.push(new Uint8Array(PREVIEW_TUNNEL_WINDOW_BYTES))).toBe(true);
    expect(body.push(new Uint8Array(1))).toBe(false);
    expect(body.buffered).toBe(PREVIEW_TUNNEL_WINDOW_BYTES);
  });

  it('errors the reader on failure, so a drop never looks like a clean end', async () => {
    const body = new InboundBody({ onConsumed: () => {}, onCancel: () => {} });
    body.push(new Uint8Array(10));
    body.fail(new Error('tunnel closed'));
    expect(body.buffered).toBe(0);
    await expect(body.stream.getReader().read()).rejects.toThrow('tunnel closed');
  });

  it('keeps an ended body complete when the tunnel closes later', async () => {
    const body = new InboundBody({ onConsumed: () => {}, onCancel: () => {} });
    body.push(new Uint8Array(10));
    body.end();
    body.fail(new Error('tunnel closed'));
    expect((await new Response(body.stream).arrayBuffer()).byteLength).toBe(10);
  });

  it('drops queued data and reports a cancel', async () => {
    let cancelled = false;
    const body = new InboundBody({
      onConsumed: () => {},
      onCancel: () => {
        cancelled = true;
      },
    });
    body.push(new Uint8Array(10));
    await body.stream.cancel();
    expect(cancelled).toBe(true);
    expect(body.buffered).toBe(0);
  });

  it('discards an ended body when the caller requires discard', async () => {
    const body = new InboundBody({ onConsumed: () => {}, onCancel: () => {} });
    body.push(new Uint8Array(10));
    body.end();
    body.fail(new Error('authorization expired'), true);
    expect(body.buffered).toBe(0);
    await expect(body.stream.getReader().read()).rejects.toThrow('authorization expired');
  });

  it('delivers synchronously when beforeRead allows and waits when it returns a promise', async () => {
    let calls = 0;
    const deferred = Promise.withResolvers<string | null>();
    const body = new InboundBody({
      onConsumed: () => {},
      onCancel: () => {},
      beforeRead: () => {
        calls += 1;
        return calls === 1 ? null : deferred.promise;
      },
      onAuthorizationFailure: () => {},
    });
    body.push(new Uint8Array([1]));
    const reader = body.stream.getReader();
    expect((await reader.read()).value).toEqual(new Uint8Array([1]));
    expect(calls).toBe(1);

    body.push(new Uint8Array([2]));
    const read = reader.read();
    await Promise.resolve();
    expect(calls).toBe(2);
    deferred.resolve(null);
    expect((await read).value).toEqual(new Uint8Array([2]));
  });

  it('rejects synchronously from beforeRead and reports the authorization failure', async () => {
    const reasons: string[] = [];
    const body = new InboundBody({
      onConsumed: () => {},
      onCancel: () => {},
      beforeRead: () => 'Session revoked',
      onAuthorizationFailure: reason => reasons.push(reason),
    });
    body.push(new Uint8Array([1]));
    await expect(body.stream.getReader().read()).rejects.toThrow('Session revoked');
    expect(reasons).toEqual(['Session revoked']);
    expect(body.buffered).toBe(0);
  });

  it('does not deliver bytes when cancelled while a pre-read check is pending', async () => {
    const deferred = Promise.withResolvers<string | null>();
    const body = new InboundBody({
      onConsumed: () => {},
      onCancel: () => {},
      beforeRead: () => deferred.promise,
      onAuthorizationFailure: () => {},
    });
    body.push(new Uint8Array([1]));
    const reader = body.stream.getReader();
    const read = reader.read();
    await Promise.resolve();
    await reader.cancel();
    deferred.resolve(null);
    const outcome = await read.then(
      next => (next.done ? 'done' : 'value'),
      () => 'rejected'
    );
    expect(outcome).not.toBe('value');
    expect(body.buffered).toBe(0);
  });
});

async function readAll(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<Uint8Array[]> {
  const chunks: Uint8Array[] = [];
  for (;;) {
    const next = await reader.read();
    if (next.done) return chunks;
    chunks.push(next.value);
  }
}

describe('pumpBody', () => {
  it('sends data frames of at most 64 KiB within the credit', async () => {
    const gate = new CreditGate();
    const sent: number[] = [];
    const source = new Response(new Uint8Array(PREVIEW_TUNNEL_WINDOW_BYTES + 100_000)).body;
    if (source === null) throw new Error('no body');
    const pumping = pumpBody(source, gate, chunk => sent.push(chunk.byteLength));
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(sent.reduce((sum, bytes) => sum + bytes, 0)).toBeLessThanOrEqual(
      PREVIEW_TUNNEL_WINDOW_BYTES
    );
    expect(Math.max(...sent)).toBeLessThanOrEqual(PREVIEW_TUNNEL_DATA_MAX_BYTES);
    gate.grant(PREVIEW_TUNNEL_WINDOW_BYTES);
    await pumping;
    expect(sent.reduce((sum, bytes) => sum + bytes, 0)).toBe(PREVIEW_TUNNEL_WINDOW_BYTES + 100_000);
  });

  it('cancels the source when the gate fails', async () => {
    const gate = new CreditGate();
    await gate.take(PREVIEW_TUNNEL_WINDOW_BYTES);
    let cancelled = false;
    const source = new ReadableStream<Uint8Array>({
      pull: controller => controller.enqueue(new Uint8Array(10)),
      cancel: () => {
        cancelled = true;
      },
    });
    const pumping = pumpBody(source, gate, () => {});
    gate.fail(new Error('tunnel closed'));
    await expect(pumping).rejects.toThrow('tunnel closed');
    expect(cancelled).toBe(true);
  });
});
