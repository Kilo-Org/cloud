import { INTERNAL_READ_PROXY_AUDIT_STREAMS, type AuditEvent } from '@kilocode/sts-contracts';
import { DurableObject } from 'cloudflare:workers';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import migrations from '../drizzle.audit/migrations';
import {
  AUDIT_PRUNE_INTERVAL_MS,
  AUDIT_RELAY_DELAY_MS,
  AUDIT_RELAY_RETRY_MS,
  AuditOutbox,
} from './audit-outbox';
import * as schema from './audit/sqlite-schema';
import { readConfig, type Env, type ProxyConfig } from './env';

const SHARD_KEY = 'audit-shard';
const SCHEMA_MIGRATION_COUNT_KEY = 'schema-migration-count';

export class AuditDO extends DurableObject<Env> {
  readonly #config: ProxyConfig;
  readonly #outbox: AuditOutbox;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#config = readConfig(env);
    this.#outbox = new AuditOutbox(ctx.storage, env.AUDIT_QUEUE);
    const db = drizzle(ctx.storage, { schema });
    void ctx.blockConcurrencyWhile(async () => {
      const migrationCount = migrations.journal.entries.length;
      const stored: unknown = ctx.storage.kv.get<unknown>(SCHEMA_MIGRATION_COUNT_KEY);
      if (typeof stored === 'number' && Number.isInteger(stored) && stored >= migrationCount) {
        return;
      }
      await migrate(db, migrations);
      ctx.storage.kv.put(SCHEMA_MIGRATION_COUNT_KEY, migrationCount);
    });
  }

  async record(shard: 0 | 1 | 2 | 3, rawEvent: AuditEvent): Promise<{ ok: true }> {
    // Check-and-pin shard synchronously via SQLite KV (zero await gap between read and write).
    const existingShard = this.ctx.storage.kv.get<0 | 1 | 2 | 3>(SHARD_KEY);
    if (existingShard !== undefined && existingShard !== shard) {
      throw new Error('audit shard mismatch');
    }
    if (existingShard === undefined) {
      this.ctx.storage.kv.put(SHARD_KEY, shard);
    }
    this.#outbox.appendSync(rawEvent);
    const now = Date.now();
    await this.#outbox.scheduleAlarm(now + AUDIT_RELAY_DELAY_MS, now);
    return { ok: true };
  }

  override async alarm(): Promise<void> {
    this.#outbox.clearScheduledAlarm();
    const shard = this.ctx.storage.kv.get<0 | 1 | 2 | 3>(SHARD_KEY);
    if (shard === undefined) return;
    const stream = INTERNAL_READ_PROXY_AUDIT_STREAMS.query(this.#config.environment, shard);
    let failed = false;
    try {
      await this.#outbox.relay(stream);
    } catch (error) {
      failed = true;
      console.warn(
        JSON.stringify({
          event: 'internal_read_proxy.audit_relay_failed',
          stream,
          error: error instanceof Error ? error.name : 'Error',
        })
      );
    }
    const now = Date.now();
    const pruneResult = this.#outbox.pruneIfDue(now);
    if (failed || this.#outbox.hasPending()) {
      await this.#outbox.scheduleAlarm(now + AUDIT_RELAY_RETRY_MS, now);
    } else if (pruneResult.moreToPruneNow) {
      await this.#outbox.scheduleAlarm(now + AUDIT_RELAY_RETRY_MS, now);
    } else if (this.#outbox.hasAnyRows()) {
      await this.#outbox.scheduleAlarm(now + AUDIT_PRUNE_INTERVAL_MS, now);
    }
  }
}
