import { INTERNAL_READ_PROXY_PATHS } from '@kilocode/sts-contracts';
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { readConfig, tokenLedgerStub, type Env } from '../../src/env';
import { handleRequest, type HandlerDeps } from '../../src/index';
import { fakeAuthDeps } from './fake-auth';

const config = readConfig(env);
const CACHE_CAPACITY = 512;

const okQuery = () => ({
  status: 'ok' as const,
  columns: [{ name: 'n', dataTypeId: 23 }],
  rows: [[1]],
  rowCount: 1,
  truncated: false,
  durationMs: 1,
});

describe('token metadata cache recency', () => {
  it('keeps a recently used token cached across more than 512 distinct token insertions', async () => {
    // Keep the simulated clock aligned with real time: the concurrency lease deadline is checked
    // against Date.now() during execution, so a minute-truncated past timestamp can trip a
    // spurious timeout depending on where the test lands within the current minute.
    const baseNow = Date.now();
    const authDeps = fakeAuthDeps({}, 'admin-token-meta-cache');
    const dbLedger = tokenLedgerStub(env, config, 'db');

    const minted: string[] = [];
    for (let i = 0; i < CACHE_CAPACITY + 1; i += 1) {
      const subject = `lru-subject-${i}`;
      const res = await dbLedger.mint({
        subject,
        service: 'db',
        name: `Lru ${i}`,
        ttlDays: 7,
        permissionGeneration: 1,
        nowMs: baseNow,
      });
      if (res.status !== 'minted') throw new Error(`expected minted, got ${res.status}`);
      minted.push(res.token);
    }
    const hot = minted[0];
    const leastRecentlyUsed = minted[1];
    const incoming = minted[CACHE_CAPACITY];
    if (hot === undefined || leastRecentlyUsed === undefined || incoming === undefined) {
      throw new Error('expected minted tokens');
    }

    const ledgerCalls: string[] = [];
    const countedEnv = {
      ...env,
      DB_REPLICA: { connectionString: 'https://example.test' } as Hyperdrive,
      TOKEN_LEDGER_DO: {
        ...env.TOKEN_LEDGER_DO,
        idFromName: (name: string) => env.TOKEN_LEDGER_DO.idFromName(name),
        get: (id: DurableObjectId) => {
          const real = env.TOKEN_LEDGER_DO.get(id);
          return new Proxy(real, {
            get(target, prop, receiver) {
              if (prop === 'authenticateAndConsumeRate') {
                return async (input: Parameters<typeof real.authenticateAndConsumeRate>[0]) => {
                  ledgerCalls.push(prop);
                  return await target.authenticateAndConsumeRate(input);
                };
              }
              if (prop === 'admitExecution') {
                return async (input: Parameters<typeof real.admitExecution>[0]) => {
                  ledgerCalls.push(prop);
                  return await target.admitExecution(input);
                };
              }
              if (prop === 'authenticateAdmitAndConfirm') {
                return async (input: Parameters<typeof real.authenticateAdmitAndConfirm>[0]) => {
                  ledgerCalls.push(prop);
                  return await target.authenticateAdmitAndConfirm(input);
                };
              }
              if (prop === 'releaseConcurrencyLease') {
                return async (input: Parameters<typeof real.releaseConcurrencyLease>[0]) => {
                  ledgerCalls.push(prop);
                  return await target.releaseConcurrencyLease(input);
                };
              }
              return Reflect.get(target, prop, receiver);
            },
          });
        },
      } as typeof env.TOKEN_LEDGER_DO,
    };

    const query = async (
      token: string,
      {
        targetEnv,
        executeQuery,
        nowMs = baseNow + 1_000,
      }: {
        targetEnv: Env;
        executeQuery?: HandlerDeps['executeQuery'];
        nowMs?: number;
      }
    ): Promise<Response> => {
      const ctx = createExecutionContext();
      const res = await handleRequest(
        new Request(`https://example.test${INTERNAL_READ_PROXY_PATHS.dbQuery}`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ sql: 'SELECT 1 AS n' }),
        }),
        targetEnv,
        ctx,
        {
          authDeps: () => authDeps,
          ...(executeQuery === undefined ? {} : { executeQuery }),
          nowMs: () => nowMs,
        }
      );
      await waitOnExecutionContext(ctx);
      return res;
    };

    // Fill the isolate cache with distinct token hashes; the route refusal avoids backend work
    // while still recording immutable token metadata on the cold path.
    const fillEnv = { ...env };
    for (const token of minted.slice(0, CACHE_CAPACITY)) {
      const res = await query(token, { targetEnv: fillEnv });
      expect(res.status).toBe(503);
    }

    const executeQuery = vi.fn(async () => okQuery());

    // Touch the oldest entry so LRU moves it to the tail; FIFO would leave it at the head.
    ledgerCalls.length = 0;
    const refreshed = await query(hot, { targetEnv: countedEnv, executeQuery });
    expect(refreshed.status).toBe(200);
    expect(ledgerCalls).toEqual(['authenticateAdmitAndConfirm', 'releaseConcurrencyLease']);

    // Inserting another token evicts the least recently used entry (not the hot token).
    const inserted = await query(incoming, { targetEnv: fillEnv });
    expect(inserted.status).toBe(503);

    ledgerCalls.length = 0;
    const hotAgain = await query(hot, { targetEnv: countedEnv, executeQuery });
    expect(hotAgain.status).toBe(200);
    expect(ledgerCalls).toEqual(['authenticateAdmitAndConfirm', 'releaseConcurrencyLease']);

    ledgerCalls.length = 0;
    const evicted = await query(leastRecentlyUsed, {
      targetEnv: countedEnv,
      executeQuery,
    });
    expect(evicted.status).toBe(200);
    expect(ledgerCalls).toEqual([
      'authenticateAndConsumeRate',
      'admitExecution',
      'releaseConcurrencyLease',
    ]);
  }, 60_000);
});
