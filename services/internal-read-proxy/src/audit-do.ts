import {
  INTERNAL_READ_PROXY_AUDIT_STREAMS,
  type AuditEvent,
  type InternalReadProxyQueryAuditShard,
} from '@kilocode/sts-contracts';
import { DurableObject } from 'cloudflare:workers';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import migrations from '../drizzle.audit/migrations';
import {
  AUDIT_PRUNE_INTERVAL_MS,
  AUDIT_RELAY_DELAY_MS,
  AUDIT_RELAY_RETRY_MS,
  AUDIT_RETENTION_MS,
  AuditOutbox,
} from './audit-outbox';
import * as schema from './audit/sqlite-schema';
import { verifyDoRpcAuth } from './do-rpc-auth';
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
    const migrationCount = migrations.journal.entries.length;
    const stored: unknown = ctx.storage.kv.get<unknown>(SCHEMA_MIGRATION_COUNT_KEY);
    if (!(typeof stored === 'number' && Number.isInteger(stored) && stored >= migrationCount)) {
      void ctx.blockConcurrencyWhile(async () => {
        await migrate(drizzle(ctx.storage, { schema }), migrations);
        ctx.storage.kv.put(SCHEMA_MIGRATION_COUNT_KEY, migrationCount);
      });
    }
  }

  async record(
    shard: InternalReadProxyQueryAuditShard,
    rawEvent: AuditEvent,
    auth?: string
  ): Promise<
    { ok: true } | { ok: false; reason: 'do_rpc_auth_refused' | 'do_rpc_auth_unavailable' }
  > {
    const authz = await verifyDoRpcAuth(this.env, {
      className: 'AuditDO',
      method: 'record',
      objectIdentity: this.ctx.id.toString(),
      ...(auth === undefined ? {} : { auth }),
    });
    // Return a result union instead of throwing across the RPC boundary: a throw surfaces in
    // workerd as an unhandled exception even when the client awaits/catches it.
    if (authz.mode === 'refused') return { ok: false, reason: 'do_rpc_auth_refused' };
    if (authz.mode === 'unavailable') return { ok: false, reason: 'do_rpc_auth_unavailable' };
    // Check-and-pin shard synchronously via SQLite KV (zero await gap between read and write).
    const existingShard = this.ctx.storage.kv.get<InternalReadProxyQueryAuditShard>(SHARD_KEY);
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
    const shard = this.ctx.storage.kv.get<InternalReadProxyQueryAuditShard>(SHARD_KEY);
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
    if (failed || this.#outbox.hasPending() || pruneResult.moreToPruneNow) {
      await this.#outbox.scheduleAlarm(now + AUDIT_RELAY_RETRY_MS, now);
      return;
    }
    const oldest = this.#outbox.oldestCreatedAt();
    if (oldest !== null) {
      const next = Math.min(
        now + 24 * 60 * 60 * 1000,
        Math.max(now + AUDIT_PRUNE_INTERVAL_MS, oldest + AUDIT_RETENTION_MS)
      );
      await this.#outbox.scheduleAlarm(next, now);
    }
  }
}
