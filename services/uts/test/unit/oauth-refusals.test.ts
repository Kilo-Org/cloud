import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import pg from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IdentityStoreError, type WaitUntil } from '../../src/db/client';
import { tokenRefusalAccess } from '../../src/oauth/refusals';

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

function refusal(clientKind: 'first_party' | 'third_party', clientId: string) {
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
    const attributes = objects.find(object => 'grantType' in object);
    const digest = createHash('sha256').update(input.clientId).digest('base64url');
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
    let attributes = parsedObjects(queries).find(object => 'grantType' in object);
    expect(attributes?.clientId).toBe(raw);

    queries.length = 0;
    const long = 'b'.repeat(513);
    await write('development', refusal('first_party', long));
    await Promise.all(promises);
    attributes = parsedObjects(queries).find(object => 'grantType' in object);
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
