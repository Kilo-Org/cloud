import { retryable } from 'cloudflare:durable-objects';
import { DurableObject } from 'cloudflare:workers';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { eq } from 'drizzle-orm';
import migrations from '../../drizzle/migrations';
import { alertConfig, ttfbAlertConfig } from '../db/sqlite-schema';
import {
  AlertingConfigSchema,
  TtfbAlertingConfigSchema,
  type AlertingConfig,
  type TtfbAlertingConfig,
} from '@kilocode/app-shared/observability';

export class AlertConfigDO extends DurableObject<Env> {
  /* oxlint-disable typescript/unbound-method -- Cloudflare needs the original prototype functions; a bound copy loses the mark. */
  static {
    // Pure reads: they select rows and write no state, so a replay returns the same config.
    // Writes (upsert, remove, upsertTtfb, removeTtfb) stay unmarked: a replayed write can clobber
    // a newer intervening one.
    retryable(this.prototype.list, this.prototype.get);
    retryable(this.prototype.listTtfb, this.prototype.getTtfb);
  }
  /* oxlint-enable typescript/unbound-method */

  private db;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = drizzle(ctx.storage, { logger: false });
    void ctx.blockConcurrencyWhile(() => {
      return migrate(this.db, migrations);
    });
  }

  list(): AlertingConfig[] {
    return this.db.select().from(alertConfig).orderBy(alertConfig.model).all();
  }

  get(model: string): AlertingConfig | null {
    return this.db.select().from(alertConfig).where(eq(alertConfig.model, model)).get() ?? null;
  }

  upsert(config: AlertingConfig): void {
    const validated = AlertingConfigSchema.parse(config);
    this.db
      .insert(alertConfig)
      .values(validated)
      .onConflictDoUpdate({
        target: alertConfig.model,
        set: {
          enabled: validated.enabled,
          errorRateSlo: validated.errorRateSlo,
          minRequestsPerWindow: validated.minRequestsPerWindow,
          updatedAt: validated.updatedAt,
        },
      })
      .run();
  }

  remove(model: string): void {
    this.db.delete(alertConfig).where(eq(alertConfig.model, model)).run();
  }

  listTtfb(): TtfbAlertingConfig[] {
    return this.db.select().from(ttfbAlertConfig).orderBy(ttfbAlertConfig.model).all();
  }

  getTtfb(model: string): TtfbAlertingConfig | null {
    return (
      this.db.select().from(ttfbAlertConfig).where(eq(ttfbAlertConfig.model, model)).get() ?? null
    );
  }

  upsertTtfb(config: TtfbAlertingConfig): void {
    const validated = TtfbAlertingConfigSchema.parse(config);
    this.db
      .insert(ttfbAlertConfig)
      .values(validated)
      .onConflictDoUpdate({
        target: ttfbAlertConfig.model,
        set: {
          enabled: validated.enabled,
          ttfbThresholdMs: validated.ttfbThresholdMs,
          ttfbSlo: validated.ttfbSlo,
          minRequestsPerWindow: validated.minRequestsPerWindow,
          updatedAt: validated.updatedAt,
        },
      })
      .run();
  }

  removeTtfb(model: string): void {
    this.db.delete(ttfbAlertConfig).where(eq(ttfbAlertConfig.model, model)).run();
  }
}

type AlertConfigDOEnv = {
  ALERT_CONFIG_DO: DurableObjectNamespace<AlertConfigDO>;
};

export function getAlertConfigDO(env: AlertConfigDOEnv): DurableObjectStub<AlertConfigDO> {
  const id = env.ALERT_CONFIG_DO.idFromName('global');
  return env.ALERT_CONFIG_DO.get(id);
}
