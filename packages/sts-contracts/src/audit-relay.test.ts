import { describe, expect, it, vi } from 'vitest';
import {
  AuditBatchSchema,
  AuditBatchTooLargeError,
  AuditEventSchema,
  decodeAuditBatch,
  encodeAuditBatch,
  encodePrevalidatedAuditBatchJson,
  type AuditBatch,
  type AuditEvent,
} from './audit';
import {
  AUDIT_RELAY_ALL_SIGNAL_EVENTS,
  AUDIT_RELAY_BATCH_EVENTS,
  AUDIT_RELAY_HOLE_SWEEP_EVENT,
  AUDIT_RELAY_HOLE_SWEEP_FIELDS,
  AUDIT_RELAY_HOLE_SWEEP_ZERO_FIELDS,
  AUDIT_RELAY_SIGNAL_EVENTS,
  AUDIT_RELAY_TERMINAL_SIGNAL_EVENTS,
  AuditEventInvalidError,
  AuditEventTooLargeError,
  assertRelayable,
  assertRelayableSerialized,
  relayAudit,
  type AuditRelayStore,
  type AuditRow,
} from './audit-relay';

function auditEvent(attributes: Record<string, string | string[]>): AuditEvent {
  return AuditEventSchema.parse({
    specversion: '1.0',
    id: crypto.randomUUID(),
    source: 'kilo:sts:production',
    type: 'ai.kilo.sts.bundle.delivered',
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    data: {
      classUid: 6003,
      activityId: 2,
      outcome: 'success',
      actor: { kind: 'workload', id: 'o11y' },
      attributes,
    },
  });
}

function randomFiller(length: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function rows(count: number, fillerLength = 4): AuditRow[] {
  return Array.from({ length: count }, (_unused, index) => ({
    seq: index + 1,
    event: auditEvent({ filler: randomFiller(fillerLength) }),
  }));
}

function fakeStore(initial: AuditRow[]): { store: AuditRelayStore; watermark: () => number } {
  let watermark = 0;
  return {
    store: {
      nextRows: (afterSeq, limit) => initial.filter(row => row.seq > afterSeq).slice(0, limit),
      watermark: () => watermark,
      advanceWatermark: toSeq => {
        watermark = toSeq;
      },
    },
    watermark: () => watermark,
  };
}

function oversizedEvent(): AuditEvent {
  return auditEvent(
    Object.fromEntries(
      Array.from({ length: 300 }, (_unused, index) => [`k${index}`, randomFiller(300)])
    )
  );
}

function rawEvent(attributes: Record<string, string>) {
  return {
    specversion: '1.0',
    id: crypto.randomUUID(),
    source: 'kilo:sts:production',
    type: 'ai.kilo.sts.bundle.delivered',
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    data: {
      classUid: 6003,
      activityId: 2,
      outcome: 'success',
      actor: { kind: 'workload', id: 'o11y' },
      attributes,
    },
  } as const;
}

function jsonUtf8Bytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

function eventWithUtf8Bytes(targetBytes: number, atom = '中'): AuditEvent {
  const attributes: Record<string, string> = {};
  const fullValue = atom.repeat(Math.floor(512 / atom.length));
  const withFullAttributes = (count: number): Record<string, string> => {
    const result: Record<string, string> = {};
    for (let position = 0; position < count; position += 1) result[`k${position}`] = fullValue;
    return result;
  };
  const fullBytes = (count: number) => jsonUtf8Bytes(rawEvent(withFullAttributes(count)));

  let low = 0;
  let high = 1;
  while (fullBytes(high) <= targetBytes - 20) high *= 2;
  while (low + 1 < high) {
    const middle = Math.floor((low + high) / 2);
    if (fullBytes(middle) <= targetBytes - 20) low = middle;
    else high = middle;
  }

  Object.assign(attributes, withFullAttributes(low));
  let index = low;
  let actual = fullBytes(low);

  while (actual < targetBytes) {
    const key = `p${index}`;
    index += 1;
    const emptyBytes = jsonUtf8Bytes(rawEvent({ ...attributes, [key]: '' }));
    const overhead = emptyBytes - actual;
    const needed = targetBytes - actual;
    if (needed <= overhead) {
      attributes[key] = '';
      actual = emptyBytes;
      break;
    }
    attributes[key] = 'a'.repeat(Math.min(512, needed - overhead));
    actual = jsonUtf8Bytes(rawEvent(attributes));
  }

  return AuditEventSchema.parse(rawEvent(attributes));
}

async function measureWork<T>(
  event: AuditEvent,
  operation: () => Promise<T>
): Promise<{
  result: T;
  textEncoderEncodeCalls: number;
  compressionCalls: number;
  eventStringifyCalls: number;
  batchParseCalls: number;
}> {
  const encodeSpy = vi.spyOn(TextEncoder.prototype, 'encode');
  const OriginalCompressionStream = globalThis.CompressionStream;
  let compressionCalls = 0;
  vi.stubGlobal(
    'CompressionStream',
    new Proxy(OriginalCompressionStream, {
      construct(target, args) {
        compressionCalls += 1;
        return Reflect.construct(target, args);
      },
    })
  );
  const stringifySpy = vi.spyOn(JSON, 'stringify');
  const batchParseSpy = vi.spyOn(AuditBatchSchema, 'parse');
  try {
    const result = await operation();
    const eventStringifyCalls = stringifySpy.mock.calls.filter(call => {
      const value = call[0];
      if (value === event) return true;
      if (typeof value !== 'object' || value === null || !('events' in value)) return false;
      const events = (value as { events: unknown }).events;
      return (
        Array.isArray(events) &&
        events.some(
          item =>
            item === event ||
            (typeof item === 'object' &&
              item !== null &&
              'id' in item &&
              (item as { id: unknown }).id === event.id)
        )
      );
    }).length;
    return {
      result,
      textEncoderEncodeCalls: encodeSpy.mock.calls.length,
      compressionCalls,
      eventStringifyCalls,
      batchParseCalls: batchParseSpy.mock.calls.length,
    };
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
}

const encodeEvents = ({
  stream,
  fromSeq,
  toSeq,
  rows: events,
}: {
  stream: string;
  fromSeq: number;
  toSeq: number;
  rows: AuditEvent[];
}): Promise<Uint8Array> => encodeAuditBatch({ schemaVersion: 1, stream, fromSeq, toSeq, events });

describe('audit relay', () => {
  it('sends contiguous batches of at most 500 events and advances the watermark', async () => {
    const { store, watermark } = fakeStore(rows(600));
    const batches: AuditBatch[] = [];
    const sent = await relayAudit({
      store,
      stream: 'sts:production:bundle:o11y',
      encode: encodeEvents,
      send: async bytes => {
        batches.push(await decodeAuditBatch(bytes));
      },
    });

    expect(batches.map(batch => [batch.fromSeq, batch.toSeq])).toEqual([
      [1, 500],
      [501, 600],
    ]);
    expect(batches[0].stream).toBe('sts:production:bundle:o11y');
    expect(sent).toBe(600);
    expect(watermark()).toBe(600);
  });

  it('splits a batch the queue rejects as larger than 60 KB', async () => {
    const { store, watermark } = fakeStore(rows(500, 300));
    const batches: AuditBatch[] = [];
    const sent = await relayAudit({
      store,
      stream: 'sts:production:bundle:o11y',
      encode: encodeEvents,
      send: async bytes => {
        batches.push(await decodeAuditBatch(bytes));
      },
    });

    expect(batches.length).toBeGreaterThan(1);
    const covered: number[] = [];
    for (const batch of batches) {
      expect(batch.toSeq - batch.fromSeq + 1).toBe(batch.events.length);
      for (let seq = batch.fromSeq; seq <= batch.toSeq; seq += 1) covered.push(seq);
    }
    expect(covered).toEqual(Array.from({ length: 500 }, (_unused, index) => index + 1));
    expect(sent).toBe(500);
    expect(watermark()).toBe(500);
  });

  it('never skips an event: one that cannot fit alone stops the relay before it', async () => {
    const initial: AuditRow[] = [
      { seq: 1, event: auditEvent({ filler: randomFiller(32) }) },
      { seq: 2, event: oversizedEvent() },
      { seq: 3, event: auditEvent({ filler: randomFiller(32) }) },
    ];
    const { store, watermark } = fakeStore(initial);
    const batches: AuditBatch[] = [];
    await expect(
      relayAudit({
        store,
        stream: 'sts:production:bundle:o11y',
        encode: encodeEvents,
        send: async bytes => {
          batches.push(await decodeAuditBatch(bytes));
        },
      })
    ).rejects.toBeInstanceOf(AuditEventTooLargeError);

    expect(batches.map(batch => [batch.fromSeq, batch.toSeq])).toEqual([[1, 1]]);
    expect(watermark()).toBe(1);
  });

  it('refuses at append time an event that could not be relayed alone', async () => {
    await expect(
      encodeAuditBatch({
        schemaVersion: 1,
        stream: 'sts:production:bundle:o11y',
        fromSeq: 1,
        toSeq: 1,
        events: [oversizedEvent()],
      })
    ).rejects.toBeInstanceOf(AuditBatchTooLargeError);
    await expect(
      assertRelayable('sts:production:bundle:o11y', oversizedEvent())
    ).rejects.toBeInstanceOf(AuditEventTooLargeError);
    await expect(
      assertRelayable('sts:production:bundle:o11y', auditEvent({ filler: randomFiller(32) }))
    ).resolves.toBeUndefined();
  });

  it('relays raw string rows through encodePrevalidatedAuditBatchJson and decodes cleanly', async () => {
    const initial = rows(3);
    let watermark = 0;
    const sentBytes: Uint8Array[] = [];
    const sent = await relayAudit<string>({
      store: {
        nextRows: (afterSeq, limit) =>
          initial
            .filter(row => row.seq > afterSeq)
            .slice(0, limit)
            .map(row => ({ seq: row.seq, event: JSON.stringify(row.event) })),
        watermark: () => watermark,
        advanceWatermark: toSeq => {
          watermark = toSeq;
        },
      },
      stream: 'sts:production:bundle:o11y',
      encode: ({ stream, fromSeq, toSeq, rows: rawRows }) =>
        encodePrevalidatedAuditBatchJson({
          stream,
          fromSeq,
          toSeq,
          rawEventJsons: rawRows,
        }),
      send: async bytes => {
        sentBytes.push(bytes);
      },
    });

    expect(sent).toBe(3);
    expect(watermark).toBe(3);
    expect(sentBytes).toHaveLength(1);
    expect(await decodeAuditBatch(sentBytes[0])).toEqual({
      schemaVersion: 1,
      stream: 'sts:production:bundle:o11y',
      fromSeq: 1,
      toSeq: 3,
      events: initial.map(row => row.event),
    });
  });

  it('leaves the watermark when the queue is unreachable', async () => {
    const { store, watermark } = fakeStore(rows(3));
    await expect(
      relayAudit({
        store,
        stream: 'sts:production:bundle:o11y',
        encode: encodeEvents,
        send: async () => {
          throw new Error('queue unavailable');
        },
      })
    ).rejects.toThrow('queue unavailable');
    expect(watermark()).toBe(0);
  });

  it('accepts a guaranteed-fit multi-byte event without encoding or compressing', async () => {
    const stream = 'sts:production:bundle:o11y';
    const event = eventWithUtf8Bytes(55_000);
    const expected = JSON.stringify(event);
    const work = await measureWork(event, () =>
      assertRelayableSerialized(stream, event, { prevalidated: true })
    );

    expect(work.result).toBe(expected);
    expect(work.textEncoderEncodeCalls).toBe(0);
    expect(work.compressionCalls).toBe(0);
    expect(work.eventStringifyCalls).toBe(1);
    expect(work.batchParseCalls).toBe(0);
  });

  it('sizes large events by UTF-8 bytes, including surrogate pairs', async () => {
    const below = eventWithUtf8Bytes(49_900);
    const above = eventWithUtf8Bytes(50_100);
    const emoji = eventWithUtf8Bytes(50_100, '😀');

    expect(JSON.stringify(above).length).toBeLessThan(50_000);
    await expect(assertRelayableSerialized('INVALID STREAM', below)).resolves.toBe(
      JSON.stringify(below)
    );
    await expect(assertRelayableSerialized('INVALID STREAM', above)).rejects.toThrow();
    await expect(assertRelayableSerialized('INVALID STREAM', emoji)).rejects.toThrow();
  });

  it('probes the middle regime without revalidating or re-stringifying the event', async () => {
    const stream = 'sts:production:bundle:o11y';
    const event = eventWithUtf8Bytes(80_000);
    const expected = JSON.stringify(event);
    const work = await measureWork(event, () =>
      assertRelayableSerialized(stream, event, { prevalidated: true })
    );

    expect(work.result).toBe(expected);
    expect(work.textEncoderEncodeCalls).toBeLessThanOrEqual(1);
    expect(work.compressionCalls).toBe(1);
    expect(work.eventStringifyCalls).toBe(1);
    expect(work.batchParseCalls).toBe(0);
  });

  it('rejects an incompressible probe envelope that cannot fit 60 KB compressed', async () => {
    const stream = 'sts:production:bundle:o11y';
    const event = oversizedEvent();
    const work = await measureWork(event, async () => {
      try {
        await assertRelayableSerialized(stream, event, { prevalidated: true });
        return null;
      } catch (error) {
        return error;
      }
    });

    expect(work.result).toBeInstanceOf(AuditEventTooLargeError);
    expect(work.textEncoderEncodeCalls).toBeLessThanOrEqual(1);
    expect(work.compressionCalls).toBe(1);
    expect(work.eventStringifyCalls).toBe(1);
    expect(work.batchParseCalls).toBe(0);
  });

  it('rejects an event above the 1 MiB decompressed limit before encoding', async () => {
    const stream = 'sts:production:bundle:o11y';
    const event = eventWithUtf8Bytes(1_100_000);
    const work = await measureWork(event, async () => {
      try {
        await assertRelayableSerialized(stream, event, { prevalidated: true });
        return null;
      } catch (error) {
        return error;
      }
    });

    expect(work.result).toBeInstanceOf(AuditEventTooLargeError);
    expect(work.textEncoderEncodeCalls).toBe(0);
    expect(work.compressionCalls).toBe(0);
    expect(work.eventStringifyCalls).toBe(1);
    expect(work.batchParseCalls).toBe(0);
  });

  it('still refuses invalid events unless they were prevalidated', async () => {
    const stream = 'sts:production:bundle:o11y';
    const base = auditEvent({ filler: 'ok' });
    const invalid = {
      ...base,
      data: { ...base.data, attributes: { nested: { deep: true } } },
    } as unknown as AuditEvent;

    await expect(assertRelayableSerialized(stream, invalid)).rejects.toBeInstanceOf(
      AuditEventInvalidError
    );
    await expect(assertRelayableSerialized(stream, invalid, { prevalidated: true })).resolves.toBe(
      JSON.stringify(invalid)
    );
  });
});

describe('audit relay delete-gate contract', () => {
  it('pins the signal event wire names and window ordering', () => {
    expect(AUDIT_RELAY_SIGNAL_EVENTS).toEqual({
      deadLetterAxiomOwed: 'audit_relay.dead_letter_axiom_owed',
      sequenceHole: 'audit_relay.sequence_hole',
      holeCheckFailed: 'audit_relay.hole_check_failed',
      batchDeliveryLost: 'audit_relay.batch_delivery_lost',
      deadLetterArchived: 'audit_relay.dead_letter_archived',
      deadLetterBackupHeld: 'audit_relay.dead_letter_backup_held',
      custodyRegisterFailed: 'audit_relay.custody_register_failed',
    });
    expect(AUDIT_RELAY_TERMINAL_SIGNAL_EVENTS).toEqual([
      'audit_relay.dead_letter_axiom_owed',
      'audit_relay.sequence_hole',
      'audit_relay.hole_check_failed',
      'audit_relay.batch_delivery_lost',
      'audit_relay.dead_letter_archived',
      'audit_relay.dead_letter_backup_held',
    ]);
    expect(AUDIT_RELAY_ALL_SIGNAL_EVENTS).toEqual([
      ...AUDIT_RELAY_TERMINAL_SIGNAL_EVENTS,
      'audit_relay.custody_register_failed',
    ]);
    expect(AUDIT_RELAY_BATCH_EVENTS).toEqual({
      archived: 'audit_relay.batch_archived',
      duplicate: 'audit_relay.batch_duplicate',
    });
  });

  it('pins the hole-sweep event, field keys, and zero-checked order', () => {
    expect(AUDIT_RELAY_HOLE_SWEEP_EVENT).toBe('audit_relay.hole_sweep');
    expect(AUDIT_RELAY_HOLE_SWEEP_FIELDS).toEqual({
      failures: 'failures',
      hotCopyParked: 'hot_copy_parked',
      deadLetterAxiomOwed: 'dead_letter_axiom_owed',
      directAxiomPending: 'direct_axiom_pending',
      incompleteScans: 'incomplete_scans',
      sequenceHoles: 'sequence_holes',
      stsBundleStreams: 'sts_bundle_streams',
    });
    expect(AUDIT_RELAY_HOLE_SWEEP_ZERO_FIELDS).toEqual([
      'failures',
      'hot_copy_parked',
      'dead_letter_axiom_owed',
      'direct_axiom_pending',
      'incomplete_scans',
      'sequence_holes',
    ]);
  });
});
