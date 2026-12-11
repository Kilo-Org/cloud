import {
  AuditEventSchema,
  INTERNAL_READ_PROXY_AUDIT_STREAMS,
  isInternalReadProxyAuditEvent,
  type AuditEvent,
} from '@kilocode/sts-contracts';
import { DurableObject } from 'cloudflare:workers';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import migrations from '../drizzle.audit/migrations';
import {
  AUDIT_PRUNE_INTERVAL_MS,
  AUDIT_RELAY_DELAY_MS,
  AUDIT_RELAY_RETRY_MS,
  AuditOutbox,
  scheduleAlarmAt,
} from './audit-outbox';
import * as schema from './audit/sqlite-schema';
import { readConfig, type Env, type ProxyConfig } from './env';

const SHARD_KEY = 'audit-shard';

export class AuditDO extends DurableObject<Env> {
  readonly #config: ProxyConfig;
  readonly #outbox: AuditOutbox;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#config = readConfig(env);
    this.#outbox = new AuditOutbox(ctx.storage, env.AUDIT_QUEUE);
    const db = drizzle(ctx.storage, { schema });
    void ctx.blockConcurrencyWhile(async () => {
      await migrate(db, migrations);
    });
  }

  async record(shard: 0 | 1 | 2 | 3, rawEvent: AuditEvent): Promise<{ ok: true }> {
    const event = AuditEventSchema.parse(rawEvent);
    if (!isInternalReadProxyAuditEvent(event)) {
      throw new Error('invalid internal-read-proxy audit event');
    }
    const stream = INTERNAL_READ_PROXY_AUDIT_STREAMS.query(this.#config.environment, shard);
    // Check-and-pin shard synchronously via SQLite KV (zero await gap between read and write).
    const existingShard = this.ctx.storage.kv.get<0 | 1 | 2 | 3>(SHARD_KEY);
    if (existingShard !== undefined && existingShard !== shard) {
      throw new Error('audit shard mismatch');
    }
    if (existingShard === undefined) {
      this.ctx.storage.kv.put(SHARD_KEY, shard);
    }
    await this.#outbox.append(stream, event);
    await scheduleAlarmAt(this.ctx.storage, Date.now() + AUDIT_RELAY_DELAY_MS);
    return { ok: true };
  }

  override async alarm(): Promise<void> {
    const shard =
      this.ctx.storage.kv.get<0 | 1 | 2 | 3>(SHARD_KEY) ??
      (await this.ctx.storage.get<0 | 1 | 2 | 3>(SHARD_KEY));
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
      await scheduleAlarmAt(this.ctx.storage, now + AUDIT_RELAY_RETRY_MS);
    } else if (pruneResult.moreToPruneNow) {
      await scheduleAlarmAt(this.ctx.storage, now + AUDIT_RELAY_RETRY_MS);
    } else if (this.#outbox.hasAnyRows()) {
      await scheduleAlarmAt(this.ctx.storage, now + AUDIT_PRUNE_INTERVAL_MS);
    }
  }
}
