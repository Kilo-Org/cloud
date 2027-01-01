import { createServer, type Socket } from 'node:net';
import pg from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { alterLoginPassword, directClientConfig } from '../../src/rotation/postgres';

const LOGIN = 'uts_app_a';

type QueryBehavior = 'hang' | 'ready' | 'reset' | { error: string };

type Stub = {
  port: number;
  queries: string[];
  setQueryBehavior: (behavior: QueryBehavior) => void;
  close: () => Promise<void>;
};

const AUTH_OK = Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0]);
const READY_FOR_QUERY = Buffer.from([0x5a, 0, 0, 0, 5, 0x49]);

function errorResponse(code: string, message: string, severity = 'ERROR'): Buffer {
  const fields = Buffer.concat([
    Buffer.from('S'),
    Buffer.from(severity),
    Buffer.from([0]),
    Buffer.from('C'),
    Buffer.from(code),
    Buffer.from([0]),
    Buffer.from('M'),
    Buffer.from(message),
    Buffer.from([0, 0]),
  ]);
  const header = Buffer.alloc(5);
  header[0] = 0x45;
  header.writeInt32BE(4 + fields.length, 1);
  return Buffer.concat([header, fields]);
}

function commandComplete(tag: string): Buffer {
  const body = Buffer.from(`${tag}\0`);
  const header = Buffer.alloc(5);
  header[0] = 0x43;
  header.writeInt32BE(4 + body.length, 1);
  return Buffer.concat([header, body]);
}

/**
 * A local PostgreSQL wire-protocol stub. Odd connections reject the pending password (28P01);
 * even connections accept the current password without needing it, then answer queries with the
 * selected behavior. `allowHalfOpen` keeps a successful close half-open to model a blackholed peer.
 */
async function createStub(options: {
  failOddAuth?: boolean;
  query?: QueryBehavior;
  blackholeConnect?: boolean;
  allowHalfOpen?: boolean;
}): Promise<Stub> {
  const sockets = new Set<Socket>();
  const queries: string[] = [];
  let connectionNumber = 0;
  let queryBehavior: QueryBehavior = options.query ?? 'ready';

  const replyToQuery = (socket: Socket, query: string): void => {
    queries.push(query);
    if (queryBehavior === 'hang') return;
    if (queryBehavior === 'reset') {
      if (typeof socket.resetAndDestroy === 'function') socket.resetAndDestroy();
      else socket.destroy();
      return;
    }
    if (typeof queryBehavior === 'object') {
      socket.write(errorResponse(queryBehavior.error, 'injected failure'));
      socket.write(READY_FOR_QUERY);
      return;
    }
    socket.write(commandComplete('ALTER ROLE'));
    socket.write(READY_FOR_QUERY);
  };

  const server = createServer({ allowHalfOpen: options.allowHalfOpen ?? false }, socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    let buffer = Buffer.alloc(0);
    let startupDone = false;

    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!startupDone) {
        if (buffer.length < 4) return;
        const length = buffer.readInt32BE(0);
        if (buffer.length < length) return;
        const code = length >= 8 ? buffer.readInt32BE(4) : 0;
        buffer = buffer.subarray(length);
        if (length === 8 && code === 80877103) {
          socket.write('N');
          return;
        }
        startupDone = true;
        connectionNumber += 1;
        if (options.blackholeConnect) return;
        if ((options.failOddAuth ?? true) && connectionNumber % 2 === 1) {
          socket.write(errorResponse('28P01', 'password authentication failed', 'FATAL'));
          socket.end();
          return;
        }
        socket.write(Buffer.concat([AUTH_OK, READY_FOR_QUERY]));
        return;
      }

      while (buffer.length >= 5) {
        const type = buffer[0];
        const length = buffer.readInt32BE(1);
        if (length < 4 || buffer.length < 1 + length) break;
        const message = buffer.subarray(0, 1 + length);
        buffer = buffer.subarray(1 + length);
        if (type === 0x51) {
          replyToQuery(socket, message.subarray(5, message.length - 1).toString('utf8'));
        }
      }
    });
  });

  const listening = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', listening.resolve);
  await listening.promise;
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no stub port');

  return {
    port: address.port,
    queries,
    setQueryBehavior: behavior => {
      queryBehavior = behavior;
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

async function within<T>(promise: Promise<T>, ms = 1500): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`operation exceeded ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

const FAST = { connectTimeoutMs: 500, queryTimeoutMs: 80, closeTimeoutMs: 80 };
const RELAXED = { ...FAST, queryTimeoutMs: 500 };

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the direct PostgreSQL rotation session bounds', () => {
  it('configures bounded connection, query, statement, and lock timeouts with verified TLS', () => {
    const remote = directClientConfig(
      { host: 'db.example.test', port: 5432, database: 'postgres' },
      LOGIN
    );
    expect(remote.ssl).toEqual({ rejectUnauthorized: true });
    expect(remote.connectionTimeoutMillis).toBe(10_000);
    expect(remote.query_timeout).toBe(10_000);
    expect(remote.statement_timeout).toBe(10_000);
    expect(remote.lock_timeout).toBe(10_000);

    const loopback = directClientConfig(
      { host: '127.0.0.1', port: 5432, database: 'postgres' },
      LOGIN
    );
    expect(loopback.ssl).toBe(false);
    expect(loopback.lock_timeout).toBe(remote.lock_timeout);

    const overridden = directClientConfig(
      { host: 'db.example.test', port: 5432, database: 'postgres' },
      LOGIN,
      { connectTimeoutMs: 750, queryTimeoutMs: 125, closeTimeoutMs: 90 }
    );
    expect(overridden.connectionTimeoutMillis).toBe(750);
    expect(overridden.query_timeout).toBe(125);
    expect(overridden.statement_timeout).toBe(10_000);
    expect(overridden.lock_timeout).toBe(10_000);
    expect(overridden.ssl).toEqual({ rejectUnauthorized: true });

    for (const invalid of [0, -5, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const normalized = directClientConfig(
        { host: '127.0.0.1', port: 5432, database: 'postgres' },
        LOGIN,
        { connectTimeoutMs: invalid, queryTimeoutMs: invalid, closeTimeoutMs: invalid }
      );
      expect(normalized.connectionTimeoutMillis).toBe(1);
      expect(normalized.query_timeout).toBe(1);
    }
    const fractional = directClientConfig(
      { host: '127.0.0.1', port: 5432, database: 'postgres' },
      LOGIN,
      { connectTimeoutMs: 12.9, queryTimeoutMs: 34.9 }
    );
    expect(fractional.connectionTimeoutMillis).toBe(12);
    expect(fractional.query_timeout).toBe(34);
  });

  it('passes timeout overrides to the pg client created by alterLoginPassword', async () => {
    const stub = await createStub({ query: 'ready' });
    const OriginalClient = pg.Client;
    const configs: pg.ClientConfig[] = [];
    const constructorSpy = vi.spyOn(pg, 'Client').mockImplementation(function (
      ...args: ConstructorParameters<typeof pg.Client>
    ) {
      configs.push((args[0] as pg.ClientConfig | undefined) ?? {});
      return new OriginalClient(...args);
    });
    try {
      const result = await within(
        alterLoginPassword(
          { host: '127.0.0.1', port: stub.port, database: 'postgres' },
          LOGIN,
          'current-password',
          'pending-password',
          { connectTimeoutMs: 750, queryTimeoutMs: 125, closeTimeoutMs: 90 }
        )
      );
      expect(result).toEqual({ status: 'altered' });
      expect(configs).toHaveLength(2);
      for (const config of configs) {
        expect(config.connectionTimeoutMillis).toBe(750);
        expect(config.query_timeout).toBe(125);
        expect(config.statement_timeout).toBe(10_000);
        expect(config.lock_timeout).toBe(10_000);
      }
    } finally {
      constructorSpy.mockRestore();
      await stub.close();
    }
  });

  it('bounds a blackholed connect without waiting for pg defaults', async () => {
    const stub = await createStub({ blackholeConnect: true });
    try {
      const result = await within(
        alterLoginPassword(
          { host: '127.0.0.1', port: stub.port, database: 'postgres' },
          LOGIN,
          'current-password',
          'pending-password',
          FAST
        )
      );
      expect(result).toEqual({ status: 'unreachable', detail: 'connection failed' });
    } finally {
      await stub.close();
    }
  });

  it('bounds a blackholed ALTER query and sends SET LOCAL statement/lock timeouts', async () => {
    const stub = await createStub({ query: 'hang' });
    try {
      const result = await within(
        alterLoginPassword(
          { host: '127.0.0.1', port: stub.port, database: 'postgres' },
          LOGIN,
          'current-password',
          'pending-password',
          FAST
        )
      );
      expect(result).toEqual({ status: 'unreachable', detail: 'alter failed' });
      expect(stub.queries).toHaveLength(1);
      const query = stub.queries[0] ?? '';
      expect(query).toContain('BEGIN READ WRITE');
      expect(query).toContain('SET LOCAL statement_timeout =');
      expect(query).toContain('SET LOCAL lock_timeout =');
      expect(query).toContain('ALTER ROLE CURRENT_USER PASSWORD');
    } finally {
      await stub.close();
    }
  });

  it('handles an asynchronous socket reset while a session is open', async () => {
    const stub = await createStub({ query: 'reset' });
    const on = vi.spyOn(pg.Client.prototype, 'on');
    try {
      const result = await within(
        alterLoginPassword(
          { host: '127.0.0.1', port: stub.port, database: 'postgres' },
          LOGIN,
          'current-password',
          'pending-password',
          FAST
        )
      );
      expect(result).toEqual({ status: 'unreachable', detail: 'alter failed' });
      expect(on.mock.calls.some(([event]) => event === 'error')).toBe(true);
    } finally {
      await stub.close();
    }
  });

  it('treats a socket EPIPE during ALTER ROLE as retryable unreachable', async () => {
    const stub = await createStub({ query: 'ready' });
    vi.spyOn(pg.Client.prototype, 'query').mockRejectedValue(
      Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })
    );
    try {
      const result = await within(
        alterLoginPassword(
          { host: '127.0.0.1', port: stub.port, database: 'postgres' },
          LOGIN,
          'current-password',
          'pending-password',
          RELAXED
        )
      );
      expect(result).toEqual({ status: 'unreachable', detail: 'alter failed' });
    } finally {
      await stub.close();
    }
  });

  it.each(['55P03', '57014'])('treats SQLSTATE %s as retryable unreachable', async code => {
    const stub = await createStub({ query: { error: code } });
    try {
      const result = await within(
        alterLoginPassword(
          { host: '127.0.0.1', port: stub.port, database: 'postgres' },
          LOGIN,
          'current-password',
          'pending-password',
          RELAXED
        )
      );
      expect(result).toEqual({ status: 'unreachable', detail: `SQLSTATE ${code}` });
    } finally {
      await stub.close();
    }
  });

  it('force-destroys a half-open socket whose close exceeds its deadline', async () => {
    const stub = await createStub({ query: 'ready', allowHalfOpen: true });
    const ends: pg.Client[] = [];
    const originalEnd = pg.Client.prototype.end;
    vi.spyOn(pg.Client.prototype, 'end').mockImplementation(function (
      this: pg.Client,
      ...args: Parameters<typeof originalEnd>
    ) {
      ends.push(this);
      return originalEnd.apply(this, args);
    });
    try {
      const result = await within(
        alterLoginPassword(
          { host: '127.0.0.1', port: stub.port, database: 'postgres' },
          LOGIN,
          'current-password',
          'pending-password',
          { connectTimeoutMs: 500, queryTimeoutMs: 500, closeTimeoutMs: 80 }
        )
      );
      expect(result).toEqual({ status: 'altered' });
      expect(ends).toHaveLength(2);
      const currentClient = ends[1];
      expect(currentClient).toBeDefined();
      expect(currentClient).not.toBe(ends[0]);
      const stream = (
        currentClient as unknown as {
          connection?: { stream?: { destroyed?: boolean } };
        }
      ).connection?.stream;
      expect(stream?.destroyed).toBe(true);
    } finally {
      await stub.close();
    }
  });

  it('releases a single-flight admission guard after a stalled query times out', async () => {
    const stub = await createStub({ query: 'hang' });
    let running = false;
    const run = async (options: {
      connectTimeoutMs: number;
      queryTimeoutMs: number;
      closeTimeoutMs: number;
    }): Promise<{ status: string } | null> => {
      if (running) return null;
      running = true;
      try {
        return await within(
          alterLoginPassword(
            { host: '127.0.0.1', port: stub.port, database: 'postgres' },
            LOGIN,
            'current-password',
            'pending-password',
            options
          )
        );
      } finally {
        running = false;
      }
    };
    try {
      expect(await run(FAST)).toEqual({ status: 'unreachable', detail: 'alter failed' });
      expect(running).toBe(false);

      stub.setQueryBehavior('ready');
      const second = await run(RELAXED);
      expect(second).toEqual({ status: 'altered' });
    } finally {
      await stub.close();
    }
  });

  it('force-destroys the client stream when client.close rejects', async () => {
    const stub = await createStub({ query: 'ready' });
    const ends: pg.Client[] = [];
    vi.spyOn(pg.Client.prototype, 'end').mockImplementation(function (this: pg.Client) {
      ends.push(this);
      return Promise.reject(new Error('injected close failure'));
    });
    try {
      const result = await within(
        alterLoginPassword(
          { host: '127.0.0.1', port: stub.port, database: 'postgres' },
          LOGIN,
          'current-password',
          'pending-password',
          RELAXED
        )
      );
      expect(result).toEqual({ status: 'altered' });
      expect(ends).toHaveLength(2);
      const currentClient = ends[1];
      expect(currentClient).toBeDefined();
      const stream = (
        currentClient as unknown as {
          connection?: { stream?: { destroyed?: boolean } };
        }
      ).connection?.stream;
      expect(stream?.destroyed).toBe(true);
    } finally {
      await stub.close();
    }
  });
});
