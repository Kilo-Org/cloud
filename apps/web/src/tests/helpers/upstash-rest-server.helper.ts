import { createServer, type Server } from 'node:http';
import { z } from 'zod';

const commandAtomSchema = z.union([z.string(), z.number()]).transform(String);
const singleCommandSchema = z.array(commandAtomSchema);
const pipelineCommandSchema = z.array(singleCommandSchema);

export type UpstashRestEntry = {
  value: string;
  ex: number | null;
};

export type UpstashRestTestServer = {
  store: Map<string, UpstashRestEntry>;
  close(): Promise<void>;
};

/**
 * Starts an in-process HTTP server implementing the Upstash Redis REST wire
 * format (single commands and `/pipeline`, plus `Upstash-Encoding: base64`)
 * and points `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` at it so
 * tests exercise the real `getRedisClient()` (`automaticDeserialization: false`).
 */
export async function startUpstashRestTestServer(
  token = 'test-upstash-token'
): Promise<UpstashRestTestServer> {
  const store = new Map<string, UpstashRestEntry>();

  const execute = (command: string[]): { result: string | null } | { error: string } => {
    const op = command[0]?.toUpperCase();
    if (op === 'SET') {
      const [, key, value, flag, ttl] = command;
      const ex = flag?.toUpperCase() === 'EX' && ttl !== undefined ? Number(ttl) : null;
      store.set(key, { value, ex });
      return { result: 'OK' };
    }
    if (op === 'GET') {
      return { result: store.get(command[1])?.value ?? null };
    }
    if (op === 'GETDEL') {
      const key = command[1];
      const value = store.get(key)?.value ?? null;
      store.delete(key);
      return { result: value };
    }
    return { error: `unsupported command ${op ?? ''}` };
  };

  const encodeResponse = (
    reply: { result: string | null } | { error: string },
    useBase64: boolean
  ): { result: string | null } | { error: string } => {
    if ('error' in reply || !useBase64 || reply.result === null || reply.result === 'OK') {
      return reply;
    }
    return { result: Buffer.from(reply.result, 'utf8').toString('base64') };
  };

  const server: Server = createServer((req, res) => {
    void (async () => {
      try {
        if (req.headers.authorization !== `Bearer ${token}`) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'UNAUTHORIZED' }));
          return;
        }
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
        }
        const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const useBase64 = req.headers['upstash-encoding'] === 'base64';

        if (req.url === '/pipeline') {
          const commands = pipelineCommandSchema.parse(body);
          const replies = commands.map(command => encodeResponse(execute(command), useBase64));
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(replies));
          return;
        }

        const reply = execute(singleCommandSchema.parse(body));
        res.writeHead('error' in reply ? 400 : 200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(encodeResponse(reply, useBase64)));
      } catch (error) {
        if (!res.writableEnded) {
          const message = error instanceof Error ? error.message : 'invalid request';
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: message }));
        }
      }
    })();
  });

  const listening = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', () => listening.resolve());
  await listening.promise;

  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Expected TCP address for Upstash REST test server');
  }

  const previousUrl = process.env.UPSTASH_REDIS_REST_URL;
  const previousToken = process.env.UPSTASH_REDIS_REST_TOKEN;
  process.env.UPSTASH_REDIS_REST_URL = `http://127.0.0.1:${address.port}`;
  process.env.UPSTASH_REDIS_REST_TOKEN = token;

  return {
    store,
    async close() {
      if (previousUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
      else process.env.UPSTASH_REDIS_REST_URL = previousUrl;
      if (previousToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
      else process.env.UPSTASH_REDIS_REST_TOKEN = previousToken;
      const closed = Promise.withResolvers<void>();
      server.close(() => closed.resolve());
      await closed.promise;
    },
  };
}
