import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import pg from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IdentityStoreError, type WaitUntil } from '../../src/db/client';
import {
  REFUSAL_AUDIT_INTERVAL_MS,
  REFUSAL_AUDIT_WINDOWS_MAX,
  auditTokenRefusal,
  tokenRefusalAccess,
  type TokenRefusal,
  type TokenRefusals,
} from '../../src/oauth/refusals';

type RecordedQuery = { text: string; values: readonly unknown[] };

const connectionString = 'unused';

function waitUntilCollector(): { context: WaitUntil; promises: Promise<unknown>[] } {
  const promises: Promise<unknown>[] = [];
  return { context: { waitUntil: promise => void promises.push(promise) }, promises };
}

function queryParts(arg: unknown, values?: readonly unknown[]): RecordedQuery {
  if (typeof arg === 'string') return { text: arg, values: values ?? [] };
  const config = arg as { text?: string; values?: readonly unknown[] };
  return { text: config.text ?? '', values: config.values ?? values ?? [] };
}

function parsedObjects(queries: RecordedQuery[]): Record<string, unknown>[] {
  const objects: Record<string, unknown>[] = [];
  for (const query of queries) {
    for (const value of query.values) {
      if (typeof value !== 'string') continue;
      try {
        const parsed: unknown = JSON.parse(value);
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          objects.push(parsed as Record<string, unknown>);
        }
      } catch {
        // Not a JSON parameter.
      }
    }
  }
  return objects;
}

function auditAttributes(queries: RecordedQuery[]): Record<string, unknown> | undefined {
  const envelope = parsedObjects(queries).find(object => object.specversion === '1.0');
  const data = envelope?.data as Record<string, unknown> | undefined;
  return data?.attributes as Record<string, unknown> | undefined;
}

function refusal(clientKind: 'first_party' | 'confidential_web' | 'third_party', clientId: string) {
  return {
    grantType: 'refresh_token',
    clientKind,
    reason: 'unsupported_grant_type',
    clientId,
  };
}

function mockClient(record: (arg: unknown, values?: readonly unknown[]) => void): void {
  vi.spyOn(pg.Client.prototype, 'connect').mockResolvedValue(undefined);
  vi.spyOn(pg.Client.prototype, 'end').mockResolvedValue(undefined);
  vi.spyOn(pg.Client.prototype, 'query').mockImplementation(((
    arg: unknown,
    values?: readonly unknown[]
  ) => {
    record(arg, values);
    return Promise.resolve({ command: 'INSERT', rowCount: 1, rows: [], fields: [] });
  }) as never);
}

afterEach(() => {
  vi.restoreAllMocks();
});

function auditRecorder() {
  const written: TokenRefusal[] = [];
  const pending: Promise<unknown>[] = [];
  let now = 1_000_000;
  const refusals: TokenRefusals = {
    write: async (_environment, refusal) => {
      written.push(refusal);
    },
    background: work => {
      pending.push(work);
    },
    windows: new Map<string, number>(),
    now: () => now,
  };
  return {
    refusals,
    written,
    settled: () => Promise.all(pending),
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe('auditTokenRefusal', () => {
  it('shares one suppression window across distinct unverified third-party client URLs', async () => {
    const recorder = auditRecorder();
    for (const clientId of [
      'https://one.example.com/metadata.json',
      'https://two.example.com/metadata.json',
      'https://three.example.com/metadata.json',
    ]) {
      auditTokenRefusal(recorder.refusals, 'development', refusal('third_party', clientId));
    }
    await recorder.settled();

    expect(recorder.written.map(entry => entry.clientId)).toEqual([
      'https://one.example.com/metadata.json',
    ]);
    expect(recorder.refusals.windows.size).toBe(1);
  });

  it('keeps independent windows across distinct confidential web clients', async () => {
    const recorder = auditRecorder();
    for (const clientId of ['web-one.example', 'web-two.example']) {
      auditTokenRefusal(recorder.refusals, 'development', refusal('confidential_web', clientId));
      auditTokenRefusal(recorder.refusals, 'development', refusal('confidential_web', clientId));
    }
    await recorder.settled();

    expect(recorder.written.map(entry => entry.clientId)).toEqual([
      'web-one.example',
      'web-two.example',
    ]);
    expect(recorder.refusals.windows.size).toBe(2);
  });

  it('keeps independent windows across grant types, reasons, and first-party clients', async () => {
    const recorder = auditRecorder();
    const base = refusal('first_party', 'kilo-cli');
    auditTokenRefusal(recorder.refusals, 'development', base);
    auditTokenRefusal(recorder.refusals, 'development', base);
    auditTokenRefusal(recorder.refusals, 'development', {
      ...base,
      clientId: 'kilo-extension',
    });
    auditTokenRefusal(recorder.refusals, 'development', {
      ...base,
      grantType: 'authorization_code',
    });
    auditTokenRefusal(recorder.refusals, 'development', {
      ...base,
      reason: 'invalid_client',
    });
    auditTokenRefusal(
      recorder.refusals,
      'development',
      refusal('third_party', 'https://a.example')
    );
    auditTokenRefusal(recorder.refusals, 'development', {
      ...refusal('third_party', 'https://b.example'),
      grantType: 'authorization_code',
    });
    await recorder.settled();

    expect(recorder.written).toHaveLength(6);
    expect(recorder.written.map(entry => entry.clientId)).toEqual([
      'kilo-cli',
      'kilo-extension',
      'kilo-cli',
      'kilo-cli',
      'https://a.example',
      'https://b.example',
    ]);
  });

  it('allows a new denied row after the interval and refreshes its window order', async () => {
    const recorder = auditRecorder();
    const refusalInput = refusal('third_party', 'https://client.example.com/app');
    auditTokenRefusal(recorder.refusals, 'development', refusalInput);
    await recorder.settled();
    recorder.advance(REFUSAL_AUDIT_INTERVAL_MS - 1);
    auditTokenRefusal(recorder.refusals, 'development', refusalInput);
    expect(recorder.written).toHaveLength(1);

    recorder.advance(1);
    auditTokenRefusal(recorder.refusals, 'development', refusalInput);
    await recorder.settled();
    expect(recorder.written).toHaveLength(2);

    const other = {
      ...refusalInput,
      grantType: 'authorization_code',
    };
    auditTokenRefusal(recorder.refusals, 'development', other);
    await recorder.settled();
    const keys = [...recorder.refusals.windows.keys()];
    expect(keys).toHaveLength(2);
    recorder.advance(REFUSAL_AUDIT_INTERVAL_MS);
    auditTokenRefusal(recorder.refusals, 'development', refusalInput);
    await recorder.settled();
    expect([...recorder.refusals.windows.keys()]).toEqual([keys[1], keys[0]]);
  });

  it('does not let a third-party URL flood evict a live first-party window', async () => {
    const recorder = auditRecorder();
    const firstParty = refusal('first_party', 'kilo-cli');
    auditTokenRefusal(recorder.refusals, 'development', firstParty);
    for (let index = 0; index < REFUSAL_AUDIT_WINDOWS_MAX + 10; index++) {
      auditTokenRefusal(
        recorder.refusals,
        'development',
        refusal('third_party', `https://client-${index}.example.com/metadata.json`)
      );
    }
    await recorder.settled();
    auditTokenRefusal(recorder.refusals, 'development', firstParty);
    await recorder.settled();

    expect(recorder.written.filter(entry => entry.clientKind === 'first_party')).toHaveLength(1);
    expect(recorder.refusals.windows.size).toBe(2);
  });
});

describe('tokenRefusalAccess', () => {
  it('writes one INSERT without a transaction and preserves the event fields', async () => {
    const queries: RecordedQuery[] = [];
    mockClient((arg, values) => void queries.push(queryParts(arg, values)));
    const { context, promises } = waitUntilCollector();

    const input = refusal('third_party', 'https://client.example.com/app');
    await tokenRefusalAccess(connectionString, context)('development', input);
    await Promise.all(promises);

    expect(queries).toHaveLength(1);
    const [insert] = queries;
    expect(insert.text).toMatch(/insert\s+into\s+"uts"\."audit_events"/i);
    expect(insert.text).not.toMatch(/\b(begin|commit|rollback)\b/i);

    const objects = parsedObjects(queries);
    const envelope = objects.find(object => object.specversion === '1.0');
    const attributes = (envelope?.data as Record<string, unknown> | undefined)?.attributes;
    const digest = createHash('sha256').update(input.clientId).digest('base64url');
    expect(insert.text).not.toMatch(/jsonb_set|jsonb_strip_nulls|jsonb_build_object/);
    expect(insert.values).toHaveLength(4);
    expect(envelope).toMatchObject({
      type: 'ai.kilo.uts.token.denied',
      data: {
        classUid: 6003,
        activityId: 1,
        outcome: 'denied',
        outcomeDetail: 'unsupported_grant_type',
        actor: { kind: 'system', id: 'uts' },
      },
    });
    expect(attributes).toEqual({
      grantType: 'refresh_token',
      clientKind: 'third_party',
      clientId: `sha256:${digest}`,
      reason: 'unsupported_grant_type',
    });
    expect(insert.values).toContain('ai.kilo.uts.token.denied');
    expect(insert.values).toContain(null);
  });

  it('keeps raw first-party client ids up to 512 bytes and encodes longer ones with sha256', async () => {
    const queries: RecordedQuery[] = [];
    mockClient((arg, values) => void queries.push(queryParts(arg, values)));
    const { context, promises } = waitUntilCollector();
    const write = tokenRefusalAccess(connectionString, context);

    const raw = 'a'.repeat(512);
    await write('development', refusal('first_party', raw));
    await Promise.all(promises);
    let attributes = auditAttributes(queries);
    expect(attributes?.clientId).toBe(raw);

    queries.length = 0;
    const long = 'b'.repeat(513);
    await write('development', refusal('first_party', long));
    await Promise.all(promises);
    attributes = auditAttributes(queries);
    const digest = createHash('sha256').update(long).digest('base64url');
    expect(attributes?.clientId).toBe(`sha256:${digest}`);
  });

  it('computes the client reference before opening the client connection', async () => {
    const order: string[] = [];
    const long = 'c'.repeat(513);
    const byteLength = Buffer.byteLength;
    vi.spyOn(Buffer, 'byteLength').mockImplementation(((...args: unknown[]) => {
      if (args[0] === long) order.push('clientReference');
      return (byteLength as (...values: unknown[]) => number)(...args);
    }) as never);
    vi.spyOn(pg.Client.prototype, 'connect').mockImplementation(async () => {
      order.push('connect');
    });
    vi.spyOn(pg.Client.prototype, 'end').mockResolvedValue(undefined);
    vi.spyOn(pg.Client.prototype, 'query').mockResolvedValue({
      command: 'INSERT',
      rowCount: 1,
      rows: [],
      fields: [],
    } as never);
    const { context, promises } = waitUntilCollector();

    await tokenRefusalAccess(connectionString, context)(
      'development',
      refusal('first_party', long)
    );
    await Promise.all(promises);

    expect(order).toEqual(['clientReference', 'connect']);
  });

  it('maps a database error to IdentityStoreError and still closes the client in the background', async () => {
    const failure = Object.create(pg.DatabaseError.prototype) as pg.DatabaseError;
    Object.assign(failure, {
      code: '23514',
      constraint: 'audit_events_envelope',
      table: 'audit_events',
    });
    vi.spyOn(pg.Client.prototype, 'connect').mockResolvedValue(undefined);
    const end = vi.spyOn(pg.Client.prototype, 'end').mockResolvedValue(undefined);
    vi.spyOn(pg.Client.prototype, 'query').mockRejectedValue(failure as never);
    const { context, promises } = waitUntilCollector();

    const write = tokenRefusalAccess(connectionString, context)(
      'development',
      refusal('third_party', 'https://client.example.com/app')
    );
    const error = await write.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(IdentityStoreError);
    expect(error).toMatchObject({
      name: 'IdentityStoreError',
      failure: 'permanent',
      sqlState: '23514',
      constraint: 'audit_events_envelope',
      table: 'audit_events',
    });
    await Promise.all(promises);
    expect(end).toHaveBeenCalledTimes(1);
  });
});
