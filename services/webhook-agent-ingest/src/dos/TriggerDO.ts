import {
  webhookBodySchema,
  invalidateWebhookBodySchemaCache,
  parseStoredWebhookBodySchema,
  validateWebhookBody,
  type WebhookBodySchema,
  type WebhookBodyIssue,
} from '@kilocode/worker-utils/webhook-body-validation';
import {
  ACTIVE_WEBHOOK_PROCESS_STATUSES,
  DEDUPLICATING_WEBHOOK_PROCESS_STATUSES,
  TERMINAL_WEBHOOK_PROCESS_STATUSES,
  hasExistingChatWorkspaceSettings,
  skipIfRunningUnsupported,
  supportsSkipIfRunning,
  triggerActivationModeSchema,
  triggerChatIdSchema,
  triggerConfigSchema,
  webhookTriggerTargetSchema,
  type TriggerActivationMode,
  type TriggerConfig as SharedTriggerConfig,
  type TriggerConfigResponse,
  type WebhookTriggerTarget,
} from '@kilocode/worker-utils/webhook-trigger-target';
import { DurableObject } from 'cloudflare:workers';
import { retryable } from 'cloudflare:durable-objects';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { and, eq, gt, inArray, notInArray, or, sql, desc } from 'drizzle-orm';
import { z } from 'zod';
import type { AutomationRuntimeAdmissionSchema } from '@kilocode/uts-contracts';
import { timingSafeEqual } from '@kilocode/encryption';
import migrations from '../../drizzle/migrations';
import {
  requests as requestsTable,
  triggerConfig as triggerConfigTable,
} from '../db/sqlite-schema';
import type { ProcessStatus, RequestUpdates, RequestRow } from '../db/types';
import { logger } from '../util/logger';
import {
  ACTIVE_RUN_STALE_AFTER_SECONDS,
  MAX_INFLIGHT_REQUESTS,
  MAX_PAYLOAD_SIZE,
  MAX_REQUESTS,
  clampRequestLimit,
} from '../util/constants';
import { enqueueWebhookDeliveries, enqueueWebhookDelivery } from '../util/queue';
import {
  assertWebhookSecretStrength,
  compareWebhookSecret,
  hashWebhookSecret,
  normalizeAuthHeader,
  sanitizeWebhookAuth,
  type StoredWebhookAuth,
  type WebhookAuthInput,
} from '../util/webhook-auth';
import { redactSensitiveHeaders } from '@kilocode/worker-utils/redact-headers';
import {
  sandboxAllocationSchema,
  type SandboxAllocation,
} from '@kilocode/worker-utils/sandbox-allocation';
import { computeNextCronTime } from '../util/cron';
import {
  formatTriggerConfigIssues,
  validateTriggerCreateCron,
  validateTriggerCreateExecution,
  validateTriggerTargetSettings,
  validateTriggerUpdateCrossFields,
} from '../util/trigger-config';
import {
  isNewTriggerRegistryGeneration,
  isStaleTriggerRegistryFence,
  resolveTriggerRegistryFence,
  triggerRegistryDeleteAllowed,
} from '../util/trigger-registry-fence';

export type { ProcessStatus, RequestUpdates } from '../db/types';

// Printable visible ASCII (0x21-0x7e), 1-256 chars; rejects blank, whitespace, and control chars.
const IDEMPOTENCY_KEY_PATTERN = /^[\x21-\x7e]{1,256}$/;

/** How long a parsed trigger config stays memoized on the Durable Object instance. */
export const CONFIG_MEMO_TTL_MS = 5 * 60 * 1000;

/**
 * Rows recovered per batch. Keeps Drizzle `inArray` statements (at most 6 static bind values)
 * under Cloudflare Durable Object SQLite's 100-bind-parameter limit and `sendBatch` calls under
 * Cloudflare Queues' 100-message limit.
 */
export const ENQUEUE_RECOVERY_BATCH_SIZE = 90;

export const TriggerConfig = triggerConfigSchema;

export type TriggerConfig = SharedTriggerConfig;

export type { TriggerConfigResponse };

export type CapturedRequest = {
  id: string;
  timestamp: string;
  method: string;
  path: string;
  queryString: string | null;
  headers: Record<string, string>;
  body: string;
  contentType: string | null;
  sourceIp: string | null;
  startedAt: string | null;
  completedAt: string | null;
  processStatus: ProcessStatus;
  cloudAgentSessionId: string | null;
  errorMessage: string | null;
  triggerSource: string;
};

export type TriggerDeliveryContext = {
  request: CapturedRequest | null;
  config: TriggerConfig | null;
};

/** Table-level metadata for one captured request; excludes raw headers, body, and request metadata. */
export type CapturedRequestSummary = Pick<
  CapturedRequest,
  | 'id'
  | 'timestamp'
  | 'method'
  | 'path'
  | 'startedAt'
  | 'completedAt'
  | 'processStatus'
  | 'cloudAgentSessionId'
  | 'errorMessage'
  | 'triggerSource'
>;

/** Admin-scope metadata; includes raw headers for server-side masking and body byte length. */
export type CapturedRequestAdminSummary = CapturedRequestSummary & {
  headers: Record<string, string>;
  bodyByteLength: number;
};

/** One dispatch's claim on a captured request (`TriggerDO.claimDispatch`). */
export type DispatchClaim = {
  cloudAgentSessionId: string;
  /** SHA-256 hex of the capability in this dispatch's callback target; never the value. */
  capabilityHash: string;
  /** Unix milliseconds. */
  capabilityExpiresAt: number;
  startedAt: string;
  workGrantId?: string;
};

export type DispatchClaimResult =
  | { outcome: 'claimed' }
  | { outcome: 'lost'; processStatus: ProcessStatus; cloudAgentSessionId: string | null }
  | { outcome: 'missing' };

export type CaptureRequestError =
  | 'Trigger not configured or inactive'
  | 'Unauthorized'
  | 'Payload too large'
  | 'Invalid Idempotency-Key header'
  | 'Body validation failed'
  | 'Failed to queue request for processing'
  | 'Too many in-flight requests'
  | 'RUN_IN_PROGRESS';

export type CaptureRequestResult =
  | { success: true; requestId: string; deduplicated?: boolean }
  | { success: false; error: CaptureRequestError; issues?: WebhookBodyIssue[] };

export type ScheduledInvocationResult =
  | { success: true; requestId: string }
  | {
      success: false;
      error:
        | 'NOT_FOUND'
        | 'NOT_SCHEDULED'
        | 'INACTIVE'
        | 'INFLIGHT_LIMIT'
        | 'RUN_IN_PROGRESS'
        | 'QUEUE_FAILED';
    };

type ConfigureInput = {
  executionUserId?: string;
  utsWorkGrantId?: string | null;
  targetType?: WebhookTriggerTarget;
  cloudAgentSessionId?: string;
  kiloclawInstanceId?: string;
  githubRepo?: string;
  mode?: string;
  model?: string;
  variant?: string;
  sandboxAllocation?: SandboxAllocation;
  environmentId?: string | null;
  promptTemplate: string;
  profileId?: string | null;
  bodySchema?: WebhookBodySchema | null;
  registryRowId?: string;
  registryCreatedAtMs?: number;
  autoCommit?: boolean;
  condenseOnComplete?: boolean;
  skipIfRunning?: boolean;
  webhookAuth?: WebhookAuthInput;
  activationMode?: TriggerActivationMode;
  cronExpression?: string;
  cronTimezone?: string;
};

type WebhookAuthUpdateInput = {
  header?: string | null;
  secret?: string | null;
};

export type ConfigureResult =
  | { success: true; config: TriggerConfigResponse | null }
  | { success: false };

export type UpdateConfigResult =
  | { success: true; config: TriggerConfigResponse | null }
  | { success: false; error: 'NOT_FOUND' }
  | { success: false; error: 'VALIDATION_ERROR'; message: string };

type UpdateConfigInput = {
  clearExecutionUserId?: string;
  clearProfileId?: string;
  mode?: string;
  model?: string;
  variant?: string | null;
  sandboxAllocation?: SandboxAllocation | null;
  environmentId?: string | null;
  promptTemplate?: string;
  isActive?: boolean;
  profileId?: string | null;
  bodySchema?: WebhookBodySchema | null;
  autoCommit?: boolean | null;
  condenseOnComplete?: boolean | null;
  skipIfRunning?: boolean;
  webhookAuth?: WebhookAuthUpdateInput;
  cronExpression?: string;
  cronTimezone?: string;
};

export class TriggerDO extends DurableObject<Env> {
  private db;
  /** Ephemeral same-isolate coalescer; `requests.enqueue_pending` is the durable truth. */
  private readonly activeEnqueues = new Map<string, Promise<boolean>>();

  /* oxlint-disable typescript/unbound-method -- Cloudflare needs the original prototype functions; a bound copy loses the mark. */
  static {
    retryable(
      this.prototype.exists,
      this.prototype.getConfig,
      this.prototype.getConfigForResponse,
      this.prototype.getExecutionUserId,
      this.prototype.listRequests,
      this.prototype.listRequestSummaries,
      this.prototype.listAdminRequestSummaries,
      this.prototype.getRequest,
      this.prototype.getDeliveryContext,
      this.prototype.authorizeAutomationDispatch,
      this.prototype.hasLiveCallbackCapability
    );
  }
  /* oxlint-enable typescript/unbound-method */

  /**
   * True while this object holds no schema: before its trigger is first configured, and after
   * `deleteTrigger()` wipes storage. `deleteAll()` drops the SQLite tables and Drizzle's migration
   * table, so the schema is rebuilt lazily rather than from the constructor or `deleteTrigger()`,
   * which would create an empty database and keep it forever. `/inbound` is public, so a request
   * for a trigger that does not exist must store nothing.
   */
  private schemaDropped = false;

  /**
   * Single-entry memo of the parsed trigger config for this Durable Object instance. Cleared on
   * every authoritative write and lifecycle transition, and expired after CONFIG_MEMO_TTL_MS.
   */
  private configMemo: { value: TriggerConfig | null; expiresAt: number } | undefined;

  /**
   * Monotonic counter bumped by `deleteTrigger()`. An alarm or scheduled capture that was mid-await
   * when the trigger was deleted compares it afterwards and stops before touching SQL or arming
   * another alarm.
   */
  private generation = 0;

  /**
   * Monotonic counter bumped whenever a config transition takes ownership of the scheduled alarm
   * (configure/reschedule/deactivate). An alarm that was suspended at an await compares its
   * snapshot afterwards and stops before writing `last_scheduled_at`, `next_scheduled_at`, or
   * arming an alarm, so a stale config snapshot cannot restore a cleared schedule or overwrite a
   * newer reschedule.
   */
  private scheduleVersion = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = drizzle(ctx.storage, { logger: false });
    void ctx.blockConcurrencyWhile(async () => {
      const migrated = ctx.storage.sql
        .exec("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = '__drizzle_migrations'")
        .toArray();
      if (migrated.length === 0) {
        this.schemaDropped = true;
        return;
      }
      await migrate(this.db, migrations);
      await this.armRecoveryAlarmForOrphanedWebhookEnqueues();
    });
  }

  /**
   * Arms an immediate alarm when a restart/eviction left an active webhook trigger with
   * unconfirmed queue enqueues, so they recover even without another inbound request. Scheduled
   * triggers keep their own alarm and recover in `alarm()`; normal webhook triggers stay alarm
   * free.
   */
  private async armRecoveryAlarmForOrphanedWebhookEnqueues(): Promise<void> {
    const orphaned = this.db
      .select({ count: sql<number>`count(*)` })
      .from(requestsTable)
      .where(
        and(eq(requestsTable.process_status, 'captured'), eq(requestsTable.enqueue_pending, 1))
      )
      .get();
    if ((orphaned?.count ?? 0) === 0) {
      return;
    }
    const config = this.db
      .select({
        isActive: triggerConfigTable.is_active,
        activationMode: triggerConfigTable.activation_mode,
      })
      .from(triggerConfigTable)
      .limit(1)
      .get();
    if (
      config === undefined ||
      config.isActive !== 1 ||
      config.activationMode === 'scheduled' ||
      (await this.ctx.storage.getAlarm()) !== null
    ) {
      return;
    }
    await this.ctx.storage.setAlarm(Date.now());
  }

  /** Re-runs the migrations after a wipe, before a warm request touches a table. */
  private async ensureSchema(): Promise<void> {
    if (!this.schemaDropped) {
      return;
    }
    await this.ctx.blockConcurrencyWhile(async () => {
      if (!this.schemaDropped) {
        return;
      }
      await migrate(this.db, migrations);
      this.schemaDropped = false;
      this.invalidateConfigCache();
    });
  }

  /** True when `deleteTrigger()` ran during an await: nothing left to update or reschedule. */
  private wasDeletedSince(generation: number): boolean {
    return this.schemaDropped || this.generation !== generation;
  }

  /**
   * True when a delete or scheduled-config transition ran during an await: the caller's config
   * snapshot no longer owns the schedule and must not write scheduling state.
   */
  private isSchedulingStale(generation: number, scheduleVersion: number): boolean {
    return this.wasDeletedSince(generation) || this.scheduleVersion !== scheduleVersion;
  }

  async configure(
    namespace: string,
    triggerId: string,
    configOverrides?: ConfigureInput
  ): Promise<ConfigureResult> {
    await this.ensureSchema();
    const { userId, orgId } = parseNamespace(namespace);

    if (!configOverrides) {
      throw new Error('Trigger configuration is required');
    }

    const targetType = configOverrides.targetType ?? 'cloud_agent';
    const activationMode = configOverrides.activationMode ?? 'webhook';
    const cloudAgentSessionId =
      targetType === 'cloud_agent_chat'
        ? triggerChatIdSchema.parse(configOverrides.cloudAgentSessionId)
        : undefined;
    const sandboxAllocation = sandboxAllocationSchema
      .optional()
      .parse(configOverrides.sandboxAllocation);
    const environmentId = z
      .string()
      .uuid()
      .nullable()
      .optional()
      .parse(configOverrides.environmentId);
    const bodySchema = webhookBodySchema.nullish().parse(configOverrides.bodySchema);
    const webhookAuth = await this.resolveWebhookAuthOnCreate(configOverrides.webhookAuth);
    const executionUserId =
      z.string().min(1).optional().parse(configOverrides.executionUserId) ?? null;

    const configIssues = [
      ...validateTriggerTargetSettings({
        targetType,
        activationMode,
        bodySchema,
        sandboxAllocation,
        environmentId,
        skipIfRunning: configOverrides.skipIfRunning,
        existingChatWorkspaceSettings:
          targetType === 'cloud_agent_chat' && hasExistingChatWorkspaceSettings(configOverrides),
      }),
      ...validateTriggerCreateExecution({
        targetType,
        activationMode,
        executionUserId,
        hasWebhookAuth: webhookAuth !== null,
        isOrganization: Boolean(orgId),
      }),
      ...validateTriggerCreateCron({
        activationMode,
        cronExpression: configOverrides.cronExpression,
        cronTimezone: configOverrides.cronTimezone,
        hasWebhookAuth: webhookAuth !== null,
      }),
    ];
    if (configIssues.some(issue => issue.message === skipIfRunningUnsupported)) {
      logger.warn(skipIfRunningUnsupported, {
        event: 'webhook_trigger_skip_option_rejected',
        target: targetType,
      });
    }
    const [firstConfigIssue] = configIssues;
    if (firstConfigIssue) {
      throw new Error(firstConfigIssue.message);
    }
    const existing = this.db.select().from(triggerConfigTable).limit(1).get();
    const existingFence = existing
      ? {
          rowId: existing.registry_row_id,
          createdAtMs: existing.registry_created_at_ms,
        }
      : undefined;
    const registryFence = resolveTriggerRegistryFence(configOverrides);
    if (isStaleTriggerRegistryFence(existingFence, registryFence)) {
      logger.warn('Ignored stale trigger configuration', {
        triggerId,
        namespace,
      });
      return { success: false };
    }
    const replacesRegistry = isNewTriggerRegistryGeneration(existingFence, registryFence);
    const workGrantId = TriggerConfig.shape.utsWorkGrantId.parse(configOverrides.utsWorkGrantId);
    if (existing && !replacesRegistry && existing.execution_user_id !== executionUserId) {
      throw new Error('Execution user is immutable after creation');
    }
    if (
      existing &&
      !replacesRegistry &&
      (existing.target_type === 'cloud_agent_chat' || targetType === 'cloud_agent_chat') &&
      (existing.target_type !== targetType ||
        existing.cloud_agent_session_id !== cloudAgentSessionId)
    ) {
      throw new Error('The target chat is immutable after creation');
    }

    const config: TriggerConfig = {
      triggerId,
      namespace,
      userId,
      orgId,
      executionUserId,
      utsWorkGrantId:
        workGrantId === undefined
          ? replacesRegistry
            ? null
            : (existing?.uts_work_grant_id ?? null)
          : workGrantId,
      createdAt: new Date().toISOString(),
      isActive: true,
      targetType,
      ...(cloudAgentSessionId ? { cloudAgentSessionId } : {}),
      kiloclawInstanceId: configOverrides.kiloclawInstanceId ?? null,
      githubRepo: configOverrides.githubRepo ?? null,
      mode: configOverrides.mode ?? null,
      model: configOverrides.model ?? null,
      variant: configOverrides.variant,
      sandboxAllocation,
      environmentId: environmentId ?? null,
      promptTemplate: configOverrides.promptTemplate,
      profileId: configOverrides.profileId ?? null,
      bodySchema: bodySchema ?? null,
      autoCommit: configOverrides.autoCommit,
      condenseOnComplete: configOverrides.condenseOnComplete,
      skipIfRunning: configOverrides.skipIfRunning ?? false,
      webhookAuthHeader: webhookAuth?.header,
      webhookAuthSecretHash: webhookAuth?.secretHash,
      activationMode: configOverrides.activationMode ?? 'webhook',
      cronExpression: configOverrides.cronExpression ?? null,
      cronTimezone: configOverrides.cronTimezone ?? 'UTC',
    };

    const insertValues = {
      trigger_id: config.triggerId,
      namespace: config.namespace,
      user_id: config.userId,
      org_id: config.orgId,
      execution_user_id: config.executionUserId,
      uts_work_grant_id: config.utsWorkGrantId,
      created_at: config.createdAt,
      is_active: config.isActive ? 1 : 0,
      target_type: config.targetType,
      cloud_agent_session_id: cloudAgentSessionId ?? null,
      kiloclaw_instance_id: config.kiloclawInstanceId ?? null,
      github_repo: config.githubRepo ?? null,
      mode: config.mode ?? null,
      model: config.model ?? null,
      variant: config.variant ?? null,
      sandbox_allocation: config.sandboxAllocation ?? null,
      environment_id: config.environmentId ?? null,
      prompt_template: config.promptTemplate,
      profile_id: config.profileId ?? null,
      body_schema: config.bodySchema ?? null,
      auto_commit: config.autoCommit !== undefined ? (config.autoCommit ? 1 : 0) : null,
      condense_on_complete:
        config.condenseOnComplete !== undefined ? (config.condenseOnComplete ? 1 : 0) : null,
      skip_if_running: config.skipIfRunning ? 1 : 0,
      webhook_auth_header: webhookAuth?.header ?? null,
      webhook_auth_secret_hash: webhookAuth?.secretHash ?? null,
      activation_mode: config.activationMode,
      cron_expression: config.cronExpression ?? null,
      cron_timezone: config.cronTimezone ?? 'UTC',
      registry_row_id: registryFence?.rowId ?? null,
      registry_created_at_ms: registryFence?.createdAtMs ?? null,
      ...(replacesRegistry ? { last_scheduled_at: null, next_scheduled_at: null } : {}),
    };

    if (replacesRegistry) {
      // A reused trigger id starts a new generation on the same Durable Object.
      // Drop the previous generation's captured requests and invalidate any
      // in-flight alarm or capture so it cannot write into the new generation.
      this.generation += 1;
      this.scheduleVersion += 1;
      this.activeEnqueues.clear();
      this.db.delete(requestsTable).run();
    }

    // On conflict, update all fields except the PK and created_at (preserve original creation time)
    const { trigger_id: _pk, created_at: _ca, ...updateValues } = insertValues;

    this.db
      .insert(triggerConfigTable)
      .values(insertValues)
      .onConflictDoUpdate({
        target: triggerConfigTable.trigger_id,
        set: updateValues,
      })
      .run();
    this.invalidateConfigCache();
    invalidateWebhookBodySchemaCache();

    if (config.activationMode === 'scheduled' && config.cronExpression) {
      const generation = this.generation;
      const scheduleVersion = ++this.scheduleVersion;
      await this.ctx.blockConcurrencyWhile(async () => {
        await this.clearScheduledAlarmState(config.triggerId, generation);
        if (this.wasDeletedSince(generation)) return;
        await this.scheduleNextAlarm(config, generation, scheduleVersion);
      });
    } else if (replacesRegistry) {
      const generation = this.generation;
      await this.ctx.blockConcurrencyWhile(async () => {
        await this.clearScheduledAlarmState(config.triggerId, generation);
      });
    }

    logger.info('Trigger configured', {
      triggerId,
      namespace,
      userId,
      orgId,
      profileId: config.profileId,
      activationMode: config.activationMode,
    });

    const responseConfig = this.readConfigForResponseSafely(namespace, triggerId);
    this.invalidateConfigCache();
    return { success: true, config: responseConfig };
  }

  private invalidateConfigCache(): void {
    this.configMemo = undefined;
  }

  async exists(): Promise<boolean> {
    // No schema means no trigger. Reading must not create one.
    if (this.schemaDropped) return false;
    if (this.configMemo !== undefined && Date.now() < this.configMemo.expiresAt) {
      return this.configMemo.value !== null;
    }
    const row = this.db
      .select({ triggerId: triggerConfigTable.trigger_id })
      .from(triggerConfigTable)
      .limit(1)
      .get();
    return row !== undefined;
  }

  async getConfig(): Promise<TriggerConfig | null> {
    return this.readConfigSync();
  }

  /** Synchronous config read shared by `getConfig` and `getDeliveryContext`. */
  private readConfigSync(): TriggerConfig | null {
    // No schema means no trigger. Reading must not create one.
    if (this.schemaDropped) return null;
    if (this.configMemo !== undefined && Date.now() < this.configMemo.expiresAt) {
      return this.configMemo.value;
    }
    const rows = this.db.select().from(triggerConfigTable).limit(1).all();

    if (rows.length === 0) {
      this.configMemo = { value: null, expiresAt: Date.now() + CONFIG_MEMO_TTL_MS };
      return null;
    }

    const record = rows[0];
    const targetType = webhookTriggerTargetSchema.parse(record.target_type);
    const config: TriggerConfig = {
      triggerId: record.trigger_id,
      namespace: record.namespace,
      userId: record.user_id,
      orgId: record.org_id,
      executionUserId: record.execution_user_id,
      createdAt: record.created_at,
      isActive: record.is_active === 1,
      utsWorkGrantId: record.uts_work_grant_id,
      targetType,
      ...(record.cloud_agent_session_id
        ? { cloudAgentSessionId: triggerChatIdSchema.parse(record.cloud_agent_session_id) }
        : {}),
      kiloclawInstanceId: record.kiloclaw_instance_id ?? null,
      githubRepo: record.github_repo ?? null,
      mode: record.mode ?? null,
      model: record.model ?? null,
      variant: record.variant ?? undefined,
      sandboxAllocation: parseSandboxAllocation(record.sandbox_allocation),
      environmentId: record.environment_id ?? null,
      promptTemplate: record.prompt_template,
      profileId: record.profile_id ?? null,
      bodySchema:
        record.body_schema == null ? null : parseStoredWebhookBodySchema(record.body_schema),
      autoCommit: record.auto_commit !== null ? record.auto_commit === 1 : undefined,
      condenseOnComplete:
        record.condense_on_complete !== null ? record.condense_on_complete === 1 : undefined,
      skipIfRunning: record.skip_if_running === 1 && supportsSkipIfRunning(targetType),
      webhookAuthHeader: record.webhook_auth_header ?? undefined,
      webhookAuthSecretHash: record.webhook_auth_secret_hash ?? undefined,
      activationMode: triggerActivationModeSchema.catch('webhook').parse(record.activation_mode),
      cronExpression: record.cron_expression ?? null,
      cronTimezone: record.cron_timezone ?? 'UTC',
      lastScheduledAt: record.last_scheduled_at ?? null,
      nextScheduledAt: record.next_scheduled_at ?? null,
    };
    this.configMemo = { value: config, expiresAt: Date.now() + CONFIG_MEMO_TTL_MS };
    return config;
  }

  async getConfigForResponse(): Promise<TriggerConfigResponse | null> {
    const config = await this.getConfig();
    return this.sanitizeConfigForResponse(config);
  }

  private readConfigForResponseSafely(
    namespace: string,
    triggerId: string
  ): TriggerConfigResponse | null {
    try {
      return this.sanitizeConfigForResponse(this.readConfigSync());
    } catch (error) {
      // The mutation already succeeded; failing the response would make the caller
      // roll back its registry row while the Trigger DO stays live.
      logger.error('Failed to read trigger config for response', {
        namespace,
        triggerId,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  /**
   * Read only the execution identity, without deserializing the full trigger
   * config or creating schema on an uninitialized/deleted object. Missing
   * triggers and triggers without a creator identity both answer `null`.
   */
  async getExecutionUserId(): Promise<string | null> {
    // No schema means no trigger. Reading must not create one.
    if (this.schemaDropped) return null;
    const rows = this.db
      .select({ executionUserId: triggerConfigTable.execution_user_id })
      .from(triggerConfigTable)
      .limit(1)
      .all();

    return rows[0]?.executionUserId ?? null;
  }

  /**
   * Update trigger config with partial updates.
   * Note: githubRepo and triggerId cannot be changed after creation.
   *
   * For optional fields (autoCommit, condenseOnComplete):
   * - undefined = leave unchanged
   * - null = explicitly clear the field
   * - value = set to new value
   */
  async updateConfig(updates: UpdateConfigInput): Promise<UpdateConfigResult> {
    if ('executionUserId' in updates) {
      throw new Error('Execution user is immutable after creation');
    }
    const existingConfig = this.readConfigSync();
    if (!existingConfig) {
      return { success: false, error: 'NOT_FOUND' };
    }
    const updateIssues = validateTriggerUpdateCrossFields(updates, existingConfig);
    if (updateIssues.some(issue => issue.message === skipIfRunningUnsupported)) {
      logger.warn(skipIfRunningUnsupported, {
        event: 'webhook_trigger_skip_option_rejected',
        target: existingConfig.targetType,
      });
    }
    if (updateIssues.length > 0) {
      this.invalidateConfigCache();
      return {
        success: false,
        error: 'VALIDATION_ERROR',
        message: formatTriggerConfigIssues(updateIssues),
      };
    }

    const bodySchemaUpdate = webhookBodySchema.nullish().parse(updates.bodySchema);
    const sandboxAllocationUpdate = sandboxAllocationSchema
      .nullish()
      .parse(updates.sandboxAllocation);
    const environmentIdUpdate = z
      .string()
      .uuid()
      .nullable()
      .optional()
      .parse(updates.environmentId);

    const resolveNullable = <T>(
      update: T | null | undefined,
      existing: T | undefined
    ): T | undefined => {
      if (update === null) return undefined;
      if (update === undefined) return existing;
      return update;
    };

    const webhookAuth = await this.resolveWebhookAuthOnUpdate(existingConfig, updates.webhookAuth);
    const clearExecutionUser =
      updates.clearExecutionUserId !== undefined &&
      existingConfig.executionUserId === updates.clearExecutionUserId;
    const clearProfile =
      updates.clearProfileId !== undefined && existingConfig.profileId === updates.clearProfileId;
    const nextProfileId =
      updates.profileId !== undefined
        ? updates.profileId
        : clearProfile
          ? null
          : existingConfig.profileId;

    const updatedConfig: TriggerConfig = {
      ...existingConfig,
      executionUserId: clearExecutionUser ? null : existingConfig.executionUserId,
      mode: updates.mode ?? existingConfig.mode,
      model: updates.model ?? existingConfig.model,
      variant: resolveNullable(updates.variant, existingConfig.variant),
      sandboxAllocation: resolveNullable(sandboxAllocationUpdate, existingConfig.sandboxAllocation),
      environmentId:
        environmentIdUpdate === undefined ? existingConfig.environmentId : environmentIdUpdate,
      promptTemplate: updates.promptTemplate ?? existingConfig.promptTemplate,
      isActive: updates.isActive ?? existingConfig.isActive,
      profileId: nextProfileId,
      bodySchema: bodySchemaUpdate === undefined ? existingConfig.bodySchema : bodySchemaUpdate,
      autoCommit: resolveNullable(updates.autoCommit, existingConfig.autoCommit),
      condenseOnComplete: resolveNullable(
        updates.condenseOnComplete,
        existingConfig.condenseOnComplete
      ),
      skipIfRunning: updates.skipIfRunning ?? existingConfig.skipIfRunning,
      webhookAuthHeader: webhookAuth?.header,
      webhookAuthSecretHash: webhookAuth?.secretHash,
      cronExpression: updates.cronExpression ?? existingConfig.cronExpression,
      cronTimezone: updates.cronTimezone ?? existingConfig.cronTimezone,
    };

    this.db
      .update(triggerConfigTable)
      .set({
        execution_user_id: updatedConfig.executionUserId ?? null,
        mode: updatedConfig.mode,
        model: updatedConfig.model,
        variant: updatedConfig.variant ?? null,
        sandbox_allocation: updatedConfig.sandboxAllocation ?? null,
        environment_id: updatedConfig.environmentId ?? null,
        prompt_template: updatedConfig.promptTemplate,
        is_active: updatedConfig.isActive ? 1 : 0,
        profile_id: updatedConfig.profileId,
        body_schema: updatedConfig.bodySchema ?? null,
        auto_commit:
          updatedConfig.autoCommit !== undefined ? (updatedConfig.autoCommit ? 1 : 0) : null,
        condense_on_complete:
          updatedConfig.condenseOnComplete !== undefined
            ? updatedConfig.condenseOnComplete
              ? 1
              : 0
            : null,
        skip_if_running: updatedConfig.skipIfRunning ? 1 : 0,
        webhook_auth_header: webhookAuth?.header ?? null,
        webhook_auth_secret_hash: webhookAuth?.secretHash ?? null,
        cron_expression: updatedConfig.cronExpression ?? null,
        cron_timezone: updatedConfig.cronTimezone ?? 'UTC',
      })
      .where(eq(triggerConfigTable.trigger_id, updatedConfig.triggerId))
      .run();
    this.invalidateConfigCache();
    invalidateWebhookBodySchemaCache();

    if (updatedConfig.activationMode === 'scheduled') {
      const generation = this.generation;
      if (!updatedConfig.isActive) {
        this.scheduleVersion += 1;
        await this.ctx.blockConcurrencyWhile(async () => {
          await this.clearScheduledAlarmState(updatedConfig.triggerId, generation);
        });
      } else if (
        updates.isActive === true ||
        updates.cronExpression !== undefined ||
        updates.cronTimezone !== undefined
      ) {
        // Reactivated or cron expression changed — reschedule from scratch.
        // Clear the inherited nextScheduledAt first: scheduleNextAlarm() anchors on
        // a future nextScheduledAt to avoid re-firing an occurrence that was just
        // handled by alarm(). Here nextScheduledAt still reflects a pending (never
        // fired) occurrence under the *old* config, so leaving it set would make
        // scheduleNextAlarm skip past a still-valid, possibly sooner occurrence
        // under the new cron expression/timezone.
        updatedConfig.nextScheduledAt = null;
        const scheduleVersion = ++this.scheduleVersion;
        await this.ctx.blockConcurrencyWhile(async () => {
          await this.clearScheduledAlarmState(updatedConfig.triggerId, generation);
          if (this.wasDeletedSince(generation)) return;
          await this.scheduleNextAlarm(updatedConfig, generation, scheduleVersion);
        });
      }
    } else if (updatedConfig.isActive) {
      // Reactivating a webhook trigger must re-arm recovery for pending enqueues left by a crash.
      await this.armRecoveryAlarmForOrphanedWebhookEnqueues();
    }

    logger.info('Trigger config updated', {
      triggerId: updatedConfig.triggerId,
      namespace: updatedConfig.namespace,
      profileId: updatedConfig.profileId,
    });

    const responseConfig = this.readConfigForResponseSafely(
      updatedConfig.namespace,
      updatedConfig.triggerId
    );
    this.invalidateConfigCache();
    return { success: true, config: responseConfig };
  }

  private async resolveWebhookAuthOnCreate(
    input?: WebhookAuthInput
  ): Promise<StoredWebhookAuth | null> {
    if (!input) {
      return null;
    }

    const header = normalizeAuthHeader(input.header);
    const secret = input.secret?.trim();

    if (!header) {
      throw new Error('Webhook auth header cannot be empty');
    }

    if (!secret) {
      throw new Error('Webhook auth secret cannot be empty');
    }

    assertWebhookSecretStrength(secret);
    const secretHash = await hashWebhookSecret(secret);
    return { header, secretHash };
  }

  private async resolveWebhookAuthOnUpdate(
    existing: TriggerConfig,
    input?: WebhookAuthUpdateInput
  ): Promise<StoredWebhookAuth | null> {
    const current = extractStoredWebhookAuth(existing);

    if (!input) {
      return current;
    }

    if (input.header === null || input.secret === null) {
      return null;
    }

    let header = current?.header ?? null;
    if (input.header !== undefined) {
      const normalized = normalizeAuthHeader(input.header);
      if (!normalized) {
        throw new Error('Webhook auth header cannot be empty');
      }
      header = normalized;
    }

    let secretHash = current?.secretHash ?? null;
    if (input.secret !== undefined) {
      const trimmedSecret = input.secret?.trim();
      if (!trimmedSecret) {
        throw new Error('Webhook auth secret cannot be empty');
      }
      // Only a new secret is measured: a stored one is a hash, so it keeps working unchanged.
      assertWebhookSecretStrength(trimmedSecret);
      secretHash = await hashWebhookSecret(trimmedSecret);
    }

    if (!header && !secretHash) {
      return null;
    }

    if (!header || !secretHash) {
      throw new Error('Webhook auth requires both header and secret');
    }

    return { header, secretHash };
  }

  private sanitizeConfigForResponse(config: TriggerConfig | null): TriggerConfigResponse | null {
    if (!config) {
      return null;
    }

    const {
      webhookAuthSecretHash: _webhookAuthSecretHash,
      utsWorkGrantId: _utsWorkGrantId,
      ...rest
    } = config;
    const webhookAuth = sanitizeWebhookAuth(extractStoredWebhookAuth(config));

    return {
      ...rest,
      githubRepo: config.githubRepo ?? null,
      mode: config.mode ?? null,
      model: config.model ?? null,
      cronTimezone: config.cronTimezone ?? 'UTC',
      webhookAuthHeader: webhookAuth.webhookAuthHeader,
      webhookAuthConfigured: webhookAuth.webhookAuthConfigured,
    };
  }

  async captureRequest(request: {
    method: string;
    path: string;
    queryString: string | null;
    headers: Record<string, string>;
    body: string;
    contentType: string | null;
    sourceIp: string | null;
  }): Promise<CaptureRequestResult> {
    const generation = this.generation;
    let config = await this.getConfig();
    // Scheduled triggers only run from alarms or authenticated invokes; they have no
    // webhook auth, so public capture would let anyone run them as their principal.
    if (!config?.isActive || config.activationMode === 'scheduled') {
      return { success: false, error: 'Trigger not configured or inactive' };
    }

    const storedWebhookAuth = extractStoredWebhookAuth(config);
    if (storedWebhookAuth) {
      const candidateSecret =
        request.headers[storedWebhookAuth.header] ??
        request.headers[storedWebhookAuth.header.toLowerCase()];
      if (!candidateSecret) {
        logger.warn('Webhook auth header missing', {
          triggerId: config.triggerId,
          namespace: config.namespace,
        });
        return { success: false, error: 'Unauthorized' };
      }

      const isMatch = await compareWebhookSecret(storedWebhookAuth.secretHash, candidateSecret);
      // A delete during the comparison dropped the tables this capture would insert into.
      if (this.wasDeletedSince(generation)) {
        return { success: false, error: 'Trigger not configured or inactive' };
      }
      if (!isMatch) {
        logger.warn('Webhook auth secret mismatch', {
          triggerId: config.triggerId,
          namespace: config.namespace,
        });
        return { success: false, error: 'Unauthorized' };
      }
    }

    if (request.body.length > MAX_PAYLOAD_SIZE) {
      return { success: false, error: 'Payload too large' };
    }

    // Never read Idempotency-Key when the trigger configured that same header for webhook auth,
    // which would otherwise persist the raw shared secret and collapse unrelated deliveries.
    const authUsesIdempotencyHeader =
      storedWebhookAuth !== null && storedWebhookAuth.header.toLowerCase() === 'idempotency-key';
    const rawIdempotencyKey = authUsesIdempotencyHeader
      ? undefined
      : (request.headers['idempotency-key'] ?? request.headers['Idempotency-Key']);
    let idempotencyKey: string | null = null;
    if (rawIdempotencyKey !== undefined) {
      const trimmedIdempotencyKey = rawIdempotencyKey.trim();
      if (!IDEMPOTENCY_KEY_PATTERN.test(trimmedIdempotencyKey)) {
        return { success: false, error: 'Invalid Idempotency-Key header' };
      }
      idempotencyKey = trimmedIdempotencyKey;
    }

    if (config.bodySchema) {
      const validation = validateWebhookBody(config.bodySchema, request.body);
      if (!validation.valid) {
        return { success: false, error: 'Body validation failed', issues: validation.issues };
      }
      if (validation.unsupportedPatterns?.length) {
        // The schema was stored under an earlier pattern policy; the trigger keeps capturing
        // without the schema until it is saved again.
        logger.warn('Stored body schema not applied', {
          triggerId: config.triggerId,
          namespace: config.namespace,
          unsupportedPatterns: validation.unsupportedPatterns.length,
        });
      }
    }

    const findExistingRequest = (key: string) =>
      this.db
        .select({
          id: requestsTable.id,
          processStatus: requestsTable.process_status,
          enqueuePending: requestsTable.enqueue_pending,
        })
        .from(requestsTable)
        .where(
          and(
            eq(requestsTable.idempotency_key, key),
            inArray(requestsTable.process_status, DEDUPLICATING_WEBHOOK_PROCESS_STATUSES)
          )
        )
        .limit(1)
        .get();
    type ExistingRequest = NonNullable<ReturnType<typeof findExistingRequest>>;
    const resolveDuplicate = async (
      existing: ExistingRequest,
      currentConfig: TriggerConfig
    ): Promise<
      | { success: true; requestId: string; deduplicated?: boolean }
      | {
          success: false;
          error: 'Trigger not configured or inactive' | 'Failed to queue request for processing';
        }
    > => {
      const activeEnqueue = this.activeEnqueues.get(existing.id);
      if (activeEnqueue !== undefined) {
        const enqueued = await activeEnqueue;
        if (this.wasDeletedSince(generation)) {
          return { success: false as const, error: 'Trigger not configured or inactive' };
        }
        if (!enqueued) {
          return { success: false as const, error: 'Failed to queue request for processing' };
        }
      } else if (existing.processStatus === 'captured' && existing.enqueuePending === 1) {
        // No live enqueue holds this row: a restart or eviction interrupted the previous send.
        const enqueued = await this.enqueueCapturedRequest(existing.id, currentConfig, generation);
        if (this.wasDeletedSince(generation)) {
          return { success: false as const, error: 'Trigger not configured or inactive' };
        }
        if (!enqueued) {
          return { success: false as const, error: 'Failed to queue request for processing' };
        }
      }
      logger.info('Webhook request deduplicated', {
        requestId: existing.id,
        existingStatus: existing.processStatus,
      });
      return { success: true as const, requestId: existing.id, deduplicated: true };
    };

    if (idempotencyKey !== null) {
      // Stay synchronous until after the INSERT so concurrent duplicates coalesce on one row.
      const existing = findExistingRequest(idempotencyKey);
      if (existing !== undefined) {
        return await resolveDuplicate(existing, config);
      }
    }

    const orphanedEnqueues = this.getOrphanedPendingEnqueues();
    if (orphanedEnqueues.length > 0) {
      await this.recoverPendingEnqueues(config, generation, orphanedEnqueues);
      if (this.wasDeletedSince(generation)) {
        return { success: false, error: 'Trigger not configured or inactive' };
      }
      const refreshedConfig = await this.getConfig();
      if (!refreshedConfig?.isActive || refreshedConfig.activationMode === 'scheduled') {
        return { success: false, error: 'Trigger not configured or inactive' };
      }
      config = refreshedConfig;
      // Recovery yielded: a concurrent request may have inserted the same idempotency key.
      if (idempotencyKey !== null) {
        const existing = findExistingRequest(idempotencyKey);
        if (existing !== undefined) {
          return await resolveDuplicate(existing, config);
        }
      }
    }

    if (!config.skipIfRunning && this.hasReachedInflightLimit()) {
      return { success: false, error: 'Too many in-flight requests' };
    }

    if (this.hasActiveRunToSkip(config)) {
      logger.info('Webhook skipped: previous run still in progress', {
        event: 'webhook_trigger_run_skipped',
        reason: 'RUN_IN_PROGRESS',
        activationMode: 'webhook',
      });
      return { success: false, error: 'RUN_IN_PROGRESS' };
    }

    const requestId = crypto.randomUUID();
    const timestamp = new Date().toISOString();

    this.db
      .insert(requestsTable)
      .values({
        id: requestId,
        timestamp,
        method: request.method,
        path: request.path,
        query_string: request.queryString,
        headers: JSON.stringify(
          redactSensitiveHeaders(
            request.headers,
            storedWebhookAuth ? [storedWebhookAuth.header] : undefined
          )
        ),
        body: request.body,
        content_type: request.contentType,
        source_ip: request.sourceIp,
        process_status: 'captured',
        enqueue_pending: 1,
        uts_work_grant_id: config.utsWorkGrantId,
        idempotency_key: idempotencyKey,
      })
      .run();

    this.db
      .delete(requestsTable)
      .where(
        inArray(
          requestsTable.id,
          this.db
            .select({ id: requestsTable.id })
            .from(requestsTable)
            .where(inArray(requestsTable.process_status, TERMINAL_WEBHOOK_PROCESS_STATUSES))
            .orderBy(desc(requestsTable.created_at))
            .limit(sql.placeholder('unboundedLimit'))
            .offset(MAX_REQUESTS)
        )
      )
      .run({ unboundedLimit: -1 });

    const enqueued = await this.enqueueCapturedRequest(requestId, config, generation);
    // The trigger can go away while the delivery is queued; it must not be reported as captured.
    if (this.wasDeletedSince(generation)) {
      return { success: false, error: 'Trigger not configured or inactive' };
    }
    if (!enqueued) {
      return { success: false, error: 'Failed to queue request for processing' };
    }

    logger.info('Request captured', {
      requestId,
      method: request.method,
      path: request.path,
      contentType: request.contentType,
    });

    return { success: true, requestId };
  }

  async invokeScheduled(): Promise<ScheduledInvocationResult> {
    const config = await this.getConfig();
    if (!config) {
      return { success: false, error: 'NOT_FOUND' };
    }
    if (config.activationMode !== 'scheduled') {
      return { success: false, error: 'NOT_SCHEDULED' };
    }
    if (!config.isActive) {
      return { success: false, error: 'INACTIVE' };
    }

    return this.captureScheduledRequest(config, new Date().toISOString(), 'manual');
  }

  async listRequests(limit: number = 50): Promise<{ requests: CapturedRequest[] }> {
    await this.ensureSchema();
    const clampedLimit = clampRequestLimit(limit);
    const rows = this.db
      .select()
      .from(requestsTable)
      .orderBy(desc(requestsTable.timestamp))
      .limit(clampedLimit)
      .all();

    const capturedRequests = rows.map(recordToCapturedRequest);

    return { requests: capturedRequests };
  }

  async listRequestSummaries(limit: number = 50): Promise<{ requests: CapturedRequestSummary[] }> {
    await this.ensureSchema();
    const clampedLimit = clampRequestLimit(limit);
    const rows = this.db
      .select({
        id: requestsTable.id,
        timestamp: requestsTable.timestamp,
        method: requestsTable.method,
        path: requestsTable.path,
        startedAt: requestsTable.started_at,
        completedAt: requestsTable.completed_at,
        processStatus: requestsTable.process_status,
        cloudAgentSessionId: requestsTable.cloud_agent_session_id,
        errorMessage: requestsTable.error_message,
        triggerSource: requestsTable.trigger_source,
      })
      .from(requestsTable)
      .orderBy(desc(requestsTable.timestamp))
      .limit(clampedLimit)
      .all();

    return { requests: rows };
  }

  async listAdminRequestSummaries(
    limit: number = 50
  ): Promise<{ requests: CapturedRequestAdminSummary[] }> {
    await this.ensureSchema();
    const clampedLimit = clampRequestLimit(limit);
    const rows = this.db
      .select({
        id: requestsTable.id,
        timestamp: requestsTable.timestamp,
        method: requestsTable.method,
        path: requestsTable.path,
        startedAt: requestsTable.started_at,
        completedAt: requestsTable.completed_at,
        processStatus: requestsTable.process_status,
        cloudAgentSessionId: requestsTable.cloud_agent_session_id,
        errorMessage: requestsTable.error_message,
        triggerSource: requestsTable.trigger_source,
        headers: requestsTable.headers,
        bodyByteLength: sql<number>`length(cast(${requestsTable.body} as blob))`,
      })
      .from(requestsTable)
      .orderBy(desc(requestsTable.timestamp))
      .limit(clampedLimit)
      .all();

    return {
      requests: rows.map(row => ({
        ...row,
        headers: parseRequestHeaders(row.headers),
      })),
    };
  }

  async getRequest(requestId: string): Promise<CapturedRequest | null> {
    await this.ensureSchema();
    const rows = this.db.select().from(requestsTable).where(eq(requestsTable.id, requestId)).all();

    if (rows.length === 0) {
      return null;
    }

    return recordToCapturedRequest(rows[0]);
  }

  /**
   * Reads the captured request and trigger config in one RPC. Both reads run synchronously in the
   * same turn. Returns null without creating schema when the trigger is deleted or uninitialized.
   */
  async getDeliveryContext(requestId: string): Promise<TriggerDeliveryContext | null> {
    if (this.schemaDropped) return null;
    const rows = this.db.select().from(requestsTable).where(eq(requestsTable.id, requestId)).all();
    const request = rows.length === 0 ? null : recordToCapturedRequest(rows[0]);
    const config = this.readConfigSync();
    return { request, config };
  }

  async updateRequest(requestId: string, updates: RequestUpdates): Promise<{ success: boolean }> {
    await this.ensureSchema();
    const setValues: Partial<typeof requestsTable.$inferInsert> = {};
    if (updates.process_status !== undefined) {
      setValues.process_status = updates.process_status;
      if (updates.process_status !== 'captured') setValues.enqueue_pending = 0;
    }
    if (updates.cloud_agent_session_id !== undefined)
      setValues.cloud_agent_session_id = updates.cloud_agent_session_id;
    if (updates.started_at !== undefined) setValues.started_at = updates.started_at;
    if (updates.completed_at !== undefined) setValues.completed_at = updates.completed_at;
    if (updates.error_message !== undefined) setValues.error_message = updates.error_message;

    if (Object.keys(setValues).length === 0) {
      return { success: true };
    }

    this.db.update(requestsTable).set(setValues).where(eq(requestsTable.id, requestId)).run();

    logger.info('Request updated', {
      requestId,
      updates,
    });

    return { success: true };
  }

  async settleExecutionCallback(
    requestId: string,
    cloudAgentSessionId: string,
    updates: {
      process_status: 'success' | 'failed';
      completed_at: string;
      error_message?: string;
    },
    sts = false
  ): Promise<'settled' | 'already-completed' | 'missing' | 'session-mismatch' | 'wrong-target'> {
    await this.ensureSchema();
    // Existing-chat triggers cannot change type without deleting their requests. Only their
    // deliveries and new Cloud Agent executions store a Cloud Agent session ID on the request.
    if (
      sts &&
      this.db.select({ type: triggerConfigTable.target_type }).from(triggerConfigTable).get()
        ?.type === 'cloud_agent_chat'
    ) {
      return 'wrong-target';
    }
    const id = eq(requestsTable.id, requestId);
    const updated = this.db
      .update(requestsTable)
      .set({ ...updates, enqueue_pending: 0 })
      .where(
        and(
          id,
          eq(requestsTable.process_status, 'inprogress'),
          eq(requestsTable.cloud_agent_session_id, cloudAgentSessionId)
        )
      )
      .returning({ id: requestsTable.id })
      .get();
    if (updated) {
      logger.info('Request updated', { requestId, updates });
      return 'settled';
    }
    const row = this.db
      .select({ status: requestsTable.process_status })
      .from(requestsTable)
      .where(id)
      .get();
    if (!row) return 'missing';
    return row.status === 'inprogress' ? 'session-mismatch' : 'already-completed';
  }

  /**
   * Fails a request for a delivery whose own claim (`claimDispatch`) did not confirm, in one
   * statement: only while the row is still `captured`, or is claimed by exactly `dispatch` (its
   * claim committed but the answer was lost). A row another delivery claimed is left alone, so this
   * failure never ends that dispatch. `dispatch` is null when no session was prepared. `failed` is
   * false when nothing was changed.
   */
  async failUnclaimedRequest(
    requestId: string,
    failure: { process_status: 'failed'; completed_at: string; error_message: string },
    dispatch: { cloudAgentSessionId: string; capabilityHash: string } | null
  ): Promise<{ failed: boolean }> {
    await this.ensureSchema();
    const captured = eq(requestsTable.process_status, 'captured');
    const owned =
      dispatch === null
        ? captured
        : or(
            captured,
            and(
              eq(requestsTable.process_status, 'inprogress'),
              eq(requestsTable.cloud_agent_session_id, dispatch.cloudAgentSessionId),
              eq(requestsTable.callback_capability_hash, dispatch.capabilityHash)
            )
          );
    const updated = this.db
      .update(requestsTable)
      .set({ ...failure, enqueue_pending: 0 })
      .where(and(eq(requestsTable.id, requestId), owned))
      .returning({ id: requestsTable.id })
      .all();
    const failed = updated.length === 1;
    logger.info(failed ? 'Request updated' : 'Request claimed elsewhere; failure not recorded', {
      requestId,
      updates: failure,
    });
    return { failed };
  }

  /**
   * Claims a captured request for one Cloud Agent dispatch, in one statement: it moves the row
   * from `captured` to `inprogress` and stores that dispatch's session id with the hash and expiry
   * of the capability its callback target carries. A duplicate delivery of the same request that
   * prepared its own session finds the row no longer `captured` and gets `lost`, so the persisted
   * session id and capability always belong to one dispatch. A retried call whose earlier attempt
   * committed (the same session id and hash are stored) gets `claimed` again. Kept out of
   * `updateRequest`; it logs the same `Request updated` line without the capability, whose hash is
   * never returned or logged.
   */
  async claimDispatch(requestId: string, claim: DispatchClaim): Promise<DispatchClaimResult> {
    await this.ensureSchema();
    const workGrant =
      claim.workGrantId === undefined
        ? sql`${requestsTable.uts_work_grant_id} IS NULL`
        : and(
            eq(requestsTable.uts_work_grant_id, claim.workGrantId),
            sql`EXISTS (SELECT 1 FROM ${triggerConfigTable} WHERE ${triggerConfigTable.is_active} = 1
            AND ${triggerConfigTable.uts_work_grant_id} = ${claim.workGrantId})`
          );
    const claimed = this.db
      .update(requestsTable)
      .set({
        process_status: 'inprogress',
        enqueue_pending: 0,
        started_at: claim.startedAt,
        cloud_agent_session_id: claim.cloudAgentSessionId,
        callback_capability_hash: claim.capabilityHash,
        callback_capability_expires_at: claim.capabilityExpiresAt,
      })
      .where(
        and(
          eq(requestsTable.id, requestId),
          eq(requestsTable.process_status, 'captured'),
          workGrant
        )
      )
      .returning({ id: requestsTable.id })
      .all();
    if (claimed.length === 1) {
      logger.info('Request updated', {
        requestId,
        updates: {
          process_status: 'inprogress',
          started_at: claim.startedAt,
          cloud_agent_session_id: claim.cloudAgentSessionId,
        },
      });
      return { outcome: 'claimed' };
    }

    const [row] = this.db
      .select({
        processStatus: requestsTable.process_status,
        cloudAgentSessionId: requestsTable.cloud_agent_session_id,
        capabilityHash: requestsTable.callback_capability_hash,
        authorized: sql<number>`CASE WHEN ${workGrant} THEN 1 ELSE 0 END`,
      })
      .from(requestsTable)
      .where(eq(requestsTable.id, requestId))
      .all();
    if (!row) return { outcome: 'missing' };
    if (
      row.authorized === 1 &&
      row.processStatus === 'inprogress' &&
      row.cloudAgentSessionId === claim.cloudAgentSessionId &&
      row.capabilityHash === claim.capabilityHash
    ) {
      return { outcome: 'claimed' };
    }
    return {
      outcome: 'lost',
      processStatus: row.processStatus,
      cloudAgentSessionId: row.cloudAgentSessionId,
    };
  }

  /**
   * Claims a captured existing-chat request in one statement: only while the row is still
   * `captured` does it move to `inprogress`, so a concurrent delivery that also read `captured`
   * gets `lost` instead of overwriting the row or sending a duplicate message. Unlike
   * `claimDispatch`, existing-chat deliveries carry no callback capability or work grant.
   */
  async claimExistingChatDelivery(
    requestId: string,
    claim: { startedAt: string; cloudAgentSessionId: string }
  ): Promise<DispatchClaimResult> {
    await this.ensureSchema();
    const claimed = this.db
      .update(requestsTable)
      .set({
        process_status: 'inprogress',
        enqueue_pending: 0,
        started_at: claim.startedAt,
        cloud_agent_session_id: claim.cloudAgentSessionId,
      })
      .where(and(eq(requestsTable.id, requestId), eq(requestsTable.process_status, 'captured')))
      .returning({ id: requestsTable.id })
      .all();
    if (claimed.length === 1) {
      logger.info('Request updated', {
        requestId,
        updates: {
          process_status: 'inprogress',
          started_at: claim.startedAt,
          cloud_agent_session_id: claim.cloudAgentSessionId,
        },
      });
      return { outcome: 'claimed' };
    }

    const [row] = this.db
      .select({
        processStatus: requestsTable.process_status,
        cloudAgentSessionId: requestsTable.cloud_agent_session_id,
      })
      .from(requestsTable)
      .where(eq(requestsTable.id, requestId))
      .all();
    if (!row) return { outcome: 'missing' };
    return {
      outcome: 'lost',
      processStatus: row.processStatus,
      cloudAgentSessionId: row.cloudAgentSessionId,
    };
  }

  async authorizeAutomationDispatch(
    input: z.infer<typeof AutomationRuntimeAdmissionSchema>
  ): Promise<boolean> {
    await this.ensureSchema();
    const { source, cloudAgentSessionId, phase, repository } = input;
    if (!('requestId' in source) || phase === 'credit' || phase === 'health') return false;
    const [match] = this.db
      .select({ id: requestsTable.id })
      .from(requestsTable)
      .innerJoin(
        triggerConfigTable,
        and(
          eq(triggerConfigTable.uts_work_grant_id, source.grantId),
          eq(triggerConfigTable.is_active, 1),
          sql`${triggerConfigTable.namespace} || '/' || ${triggerConfigTable.trigger_id} = ${source.target}`,
          sql`${triggerConfigTable.org_id} IS ${source.organizationId}`,
          source.scope === 'cloud-agent-next:webhook.personal.execute'
            ? eq(triggerConfigTable.user_id, source.subject)
            : source.scope === 'cloud-agent-next:webhook.creator.execute'
              ? eq(triggerConfigTable.execution_user_id, source.subject)
              : sql`${triggerConfigTable.execution_user_id} IS NULL`,
          phase === 'continue'
            ? or(
                eq(triggerConfigTable.target_type, 'cloud_agent'),
                and(
                  eq(triggerConfigTable.target_type, 'cloud_agent_chat'),
                  eq(triggerConfigTable.cloud_agent_session_id, cloudAgentSessionId)
                )
              )
            : eq(triggerConfigTable.target_type, 'cloud_agent'),
          repository === undefined
            ? undefined
            : and(
                sql`${repository.platform} = 'github'`,
                eq(triggerConfigTable.github_repo, repository.identity)
              )
        )
      )
      .where(
        and(
          eq(requestsTable.id, source.requestId),
          eq(requestsTable.uts_work_grant_id, source.grantId),
          eq(requestsTable.process_status, 'inprogress'),
          eq(requestsTable.cloud_agent_session_id, cloudAgentSessionId)
        )
      )
      .limit(1)
      .all();
    return match !== undefined;
  }

  /**
   * Whether `presentedHash` is the live callback capability of this request. False for an unknown
   * request, a request without a capability, an expired one or any other hash. Returns no stored
   * value.
   */
  async hasLiveCallbackCapability(requestId: string, presentedHash: string): Promise<boolean> {
    await this.ensureSchema();
    const [row] = this.db
      .select({
        hash: requestsTable.callback_capability_hash,
        expiresAt: requestsTable.callback_capability_expires_at,
      })
      .from(requestsTable)
      .where(eq(requestsTable.id, requestId))
      .all();
    if (!row || row.hash === null || row.expiresAt === null || row.expiresAt <= Date.now()) {
      return false;
    }
    return timingSafeEqual(presentedHash, row.hash);
  }

  async alarm(): Promise<void> {
    const generation = this.generation;
    const scheduleVersion = this.scheduleVersion;
    // A wiped object has no trigger left.
    if (this.schemaDropped) {
      return;
    }
    let config = await this.getConfig();
    if (!config || this.isSchedulingStale(generation, scheduleVersion) || !config.isActive) {
      return;
    }

    if (config.activationMode !== 'scheduled') {
      const orphanedEnqueues = this.getOrphanedPendingEnqueues();
      if (orphanedEnqueues.length > 0) {
        await this.recoverPendingEnqueues(config, generation, orphanedEnqueues);
      }
      return;
    }

    const orphanedEnqueues = this.getOrphanedPendingEnqueues();
    let recoveredScheduledRequestIds: string[] = [];
    if (orphanedEnqueues.length > 0) {
      // Only a scheduled row from the occurrence this alarm is handling proves an interrupted
      // retry. A row left pending after its alarm completed has a timestamp already recorded in
      // `lastScheduledAt`, and a manually invoked scheduled row records `manual_invocation`, so
      // either way the next occurrence must still be captured.
      const lastScheduledAt = config.lastScheduledAt;
      recoveredScheduledRequestIds = orphanedEnqueues
        .filter(
          row =>
            row.triggerSource === 'scheduled' &&
            row.manualInvocation !== 1 &&
            (lastScheduledAt == null || row.timestamp > lastScheduledAt)
        )
        .map(row => row.id);
      await this.recoverPendingEnqueues(config, generation, orphanedEnqueues);
      if (this.isSchedulingStale(generation, scheduleVersion)) {
        return;
      }
      const refreshedConfig = await this.getConfig();
      if (
        !refreshedConfig ||
        !refreshedConfig.isActive ||
        refreshedConfig.activationMode !== 'scheduled'
      ) {
        return;
      }
      config = refreshedConfig;
    }

    // If this is a DST retry alarm (no cron occurrence matched), just try to reschedule
    // without creating a request. The flag is cleared by scheduleNextAlarm on success.
    const isRetry = (await this.ctx.storage.get<boolean>('alarmRetry')) ?? false;
    if (this.isSchedulingStale(generation, scheduleVersion)) {
      return;
    }
    if (isRetry) {
      await this.ctx.storage.delete('alarmRetry');
      await this.scheduleNextAlarm(config, generation, scheduleVersion);
      return;
    }

    const timestamp = new Date().toISOString();
    let requestId: string | undefined;
    if (recoveredScheduledRequestIds.length > 0) {
      // This alarm was retried after a crash or eviction left its scheduled request queued for
      // enqueue. Recovery above sent it again; do not create a second request for the occurrence.
      requestId = recoveredScheduledRequestIds[0];
      logger.info('Recovered pending scheduled request for alarm occurrence', {
        triggerId: config.triggerId,
        requestId,
      });
    } else {
      const captureResult = await this.captureScheduledRequest(config, timestamp);
      // The awaited delivery let a delete or config transition land: this alarm no longer owns
      // the schedule, so it must not mark or re-arm anything.
      if (this.isSchedulingStale(generation, scheduleVersion)) {
        return;
      }
      if (!captureResult.success && captureResult.error === 'NOT_FOUND') {
        return;
      }
      if (!captureResult.success && captureResult.error === 'INFLIGHT_LIMIT') {
        logger.warn('Scheduled run skipped: too many in-flight', {
          triggerId: config.triggerId,
        });
        await this.scheduleNextAlarm(config, generation, scheduleVersion);
        return;
      }
      if (!captureResult.success && captureResult.error === 'RUN_IN_PROGRESS') {
        await this.scheduleNextAlarm(config, generation, scheduleVersion);
        return;
      }
      requestId = captureResult.success ? captureResult.requestId : undefined;
      logger.info('Scheduled trigger fired', {
        triggerId: config.triggerId,
        requestId,
      });
    }

    const updatedConfig = { ...config, lastScheduledAt: timestamp };
    this.db
      .update(triggerConfigTable)
      .set({ last_scheduled_at: timestamp })
      .where(eq(triggerConfigTable.trigger_id, config.triggerId))
      .run();
    this.invalidateConfigCache();

    await this.scheduleNextAlarm(updatedConfig, generation, scheduleVersion);
  }

  private async captureScheduledRequest(
    config: TriggerConfig,
    timestamp: string,
    invocation: 'alarm' | 'manual' = 'alarm'
  ): Promise<ScheduledInvocationResult> {
    const generation = this.generation;
    const orphanedEnqueues = this.getOrphanedPendingEnqueues();
    if (orphanedEnqueues.length > 0) {
      await this.recoverPendingEnqueues(config, generation, orphanedEnqueues);
      if (this.wasDeletedSince(generation)) {
        return { success: false, error: 'NOT_FOUND' };
      }
      const refreshedConfig = await this.getConfig();
      if (
        !refreshedConfig ||
        !refreshedConfig.isActive ||
        refreshedConfig.activationMode !== 'scheduled'
      ) {
        return { success: false, error: 'NOT_FOUND' };
      }
      config = refreshedConfig;
    }
    if (!config.skipIfRunning && this.hasReachedInflightLimit()) {
      return { success: false, error: 'INFLIGHT_LIMIT' };
    }
    if (this.hasActiveRunToSkip(config)) {
      logger.info('Scheduled run skipped: previous run still in progress', {
        event: 'webhook_trigger_run_skipped',
        reason: 'RUN_IN_PROGRESS',
        activationMode: 'scheduled',
      });
      return { success: false, error: 'RUN_IN_PROGRESS' };
    }

    const requestId = crypto.randomUUID();
    this.db
      .insert(requestsTable)
      .values({
        id: requestId,
        timestamp,
        method: 'SCHEDULED',
        path: '/',
        query_string: null,
        headers: '{}',
        body: '{}',
        content_type: null,
        source_ip: null,
        process_status: 'captured',
        enqueue_pending: 1,
        manual_invocation: invocation === 'manual' ? 1 : null,
        uts_work_grant_id: config.utsWorkGrantId,
        trigger_source: 'scheduled',
      })
      .run();

    this.db
      .delete(requestsTable)
      .where(
        and(
          inArray(requestsTable.process_status, TERMINAL_WEBHOOK_PROCESS_STATUSES),
          notInArray(
            requestsTable.id,
            this.db
              .select({ id: requestsTable.id })
              .from(requestsTable)
              .where(inArray(requestsTable.process_status, TERMINAL_WEBHOOK_PROCESS_STATUSES))
              .orderBy(desc(requestsTable.created_at))
              .limit(MAX_REQUESTS)
          )
        )
      )
      .run();

    const enqueued = await this.enqueueCapturedRequest(
      requestId,
      config,
      generation,
      'Queue enqueue failed'
    );
    // A delete during the send wiped the trigger and its rows: report it as gone, so the
    // alarm neither marks `last_scheduled_at` nor arms the next occurrence.
    if (this.wasDeletedSince(generation)) {
      return { success: false, error: 'NOT_FOUND' };
    }
    if (!enqueued) {
      return { success: false, error: 'QUEUE_FAILED' };
    }

    return { success: true, requestId };
  }

  /**
   * Sends one captured request to the delivery queue and confirms or resolves its durable
   * `enqueue_pending` flag. Registers in `activeEnqueues` before awaiting so concurrent callers
   * in this isolate coalesce onto the same send.
   */
  private enqueueCapturedRequest(
    requestId: string,
    config: TriggerConfig,
    generation: number,
    fixedErrorMessage?: string
  ): Promise<boolean> {
    const deferred = Promise.withResolvers<boolean>();
    this.activeEnqueues.set(requestId, deferred.promise);
    void (async () => {
      try {
        let sent = false;
        let enqueued = false;
        try {
          await enqueueWebhookDelivery(this.env.WEBHOOK_DELIVERY_QUEUE, {
            namespace: config.namespace,
            triggerId: config.triggerId,
            requestId,
          });
          sent = true;
          enqueued = true;
        } catch (enqueueError) {
          // A delete during the send wiped the row this branch would mark failed.
          if (!this.wasDeletedSince(generation)) {
            const detail =
              enqueueError instanceof Error ? enqueueError.message : String(enqueueError);
            logger.error('Failed to enqueue webhook delivery, marking request as failed', {
              requestId,
              error: detail,
            });
            const failed = this.db
              .update(requestsTable)
              .set({
                process_status: 'failed',
                enqueue_pending: 0,
                completed_at: new Date().toISOString(),
                error_message: fixedErrorMessage ?? `Queue enqueue failed: ${detail}`,
              })
              .where(
                and(
                  eq(requestsTable.id, requestId),
                  eq(requestsTable.process_status, 'captured'),
                  eq(requestsTable.enqueue_pending, 1)
                )
              )
              .returning({ id: requestsTable.id })
              .all();
            if (failed.length === 0) {
              // The row was claimed or completed while the send was in flight. Do not overwrite
              // that newer state; report it as enqueued instead of failed.
              const row = this.db
                .select({ processStatus: requestsTable.process_status })
                .from(requestsTable)
                .where(eq(requestsTable.id, requestId))
                .get();
              enqueued = row !== undefined && row.processStatus !== 'failed';
            }
          }
        }
        if (sent && !this.wasDeletedSince(generation)) {
          // The send already succeeded: a failed confirmation write must not mark the request
          // failed, or the consumer would skip a delivery that is in the queue.
          try {
            this.db
              .update(requestsTable)
              .set({ enqueue_pending: 0 })
              .where(eq(requestsTable.id, requestId))
              .run();
          } catch (confirmError) {
            logger.error('Failed to confirm webhook delivery enqueue', {
              requestId,
              error: confirmError instanceof Error ? confirmError.message : String(confirmError),
            });
          }
        }
        deferred.resolve(enqueued);
      } catch (error) {
        deferred.reject(error);
      } finally {
        this.activeEnqueues.delete(requestId);
      }
    })();
    return deferred.promise;
  }

  private getOrphanedPendingEnqueues(): Array<{
    id: string;
    triggerSource: string;
    timestamp: string;
    manualInvocation: number | null;
  }> {
    const rows = this.db
      .select({
        id: requestsTable.id,
        triggerSource: requestsTable.trigger_source,
        timestamp: requestsTable.timestamp,
        manualInvocation: requestsTable.manual_invocation,
      })
      .from(requestsTable)
      .where(
        and(eq(requestsTable.process_status, 'captured'), eq(requestsTable.enqueue_pending, 1))
      )
      .all();
    return rows.filter(row => !this.activeEnqueues.has(row.id));
  }

  private async recoverPendingEnqueues(
    config: TriggerConfig,
    generation: number,
    orphaned: readonly {
      id: string;
      triggerSource: string;
      timestamp: string;
      manualInvocation: number | null;
    }[]
  ): Promise<void> {
    for (let offset = 0; offset < orphaned.length; offset += ENQUEUE_RECOVERY_BATCH_SIZE) {
      if (this.wasDeletedSince(generation)) {
        return;
      }
      const candidateIds = orphaned
        .slice(offset, offset + ENQUEUE_RECOVERY_BATCH_SIZE)
        .map(row => row.id)
        .filter(id => !this.activeEnqueues.has(id));
      if (candidateIds.length === 0) {
        continue;
      }
      const stillPending = this.db
        .select({
          id: requestsTable.id,
          triggerSource: requestsTable.trigger_source,
        })
        .from(requestsTable)
        .where(
          and(
            inArray(requestsTable.id, candidateIds),
            eq(requestsTable.process_status, 'captured'),
            eq(requestsTable.enqueue_pending, 1)
          )
        )
        .all();
      if (stillPending.length === 0) {
        continue;
      }
      if (stillPending.length === 1) {
        const row = stillPending[0];
        if (row === undefined) {
          continue;
        }
        await this.enqueueCapturedRequest(
          row.id,
          config,
          generation,
          row.triggerSource === 'scheduled' ? 'Queue enqueue failed' : undefined
        );
      } else {
        await this.enqueueCapturedRequestBatch(stillPending, config, generation);
      }
      if (this.wasDeletedSince(generation)) {
        return;
      }
    }
  }

  /**
   * Sends several captured requests in one `sendBatch` call and confirms or resolves their durable
   * `enqueue_pending` flags. Registers every row in `activeEnqueues` before awaiting so concurrent
   * callers in this isolate coalesce onto the same send.
   */
  private async enqueueCapturedRequestBatch(
    rows: readonly { id: string; triggerSource: string }[],
    config: TriggerConfig,
    generation: number
  ): Promise<void> {
    const ids = rows.map(row => row.id);
    const deferreds = new Map<string, ReturnType<typeof Promise.withResolvers<boolean>>>();
    for (const id of ids) {
      const deferred = Promise.withResolvers<boolean>();
      deferreds.set(id, deferred);
      this.activeEnqueues.set(id, deferred.promise);
    }
    try {
      let sent = false;
      let resolved: Map<string, boolean> | undefined;
      try {
        await enqueueWebhookDeliveries(
          this.env.WEBHOOK_DELIVERY_QUEUE,
          rows.map(row => ({
            namespace: config.namespace,
            triggerId: config.triggerId,
            requestId: row.id,
          }))
        );
        sent = true;
      } catch (enqueueError) {
        if (!this.wasDeletedSince(generation)) {
          const detail =
            enqueueError instanceof Error ? enqueueError.message : String(enqueueError);
          logger.error('Failed to enqueue webhook delivery batch, marking requests as failed', {
            requestIds: ids,
            error: detail,
          });
          const failedIds = new Set<string>();
          const markFailed = (targetIds: string[], errorMessage: string) => {
            if (targetIds.length === 0) return;
            const failed = this.db
              .update(requestsTable)
              .set({
                process_status: 'failed',
                enqueue_pending: 0,
                completed_at: new Date().toISOString(),
                error_message: errorMessage,
              })
              .where(
                and(
                  inArray(requestsTable.id, targetIds),
                  eq(requestsTable.process_status, 'captured'),
                  eq(requestsTable.enqueue_pending, 1)
                )
              )
              .returning({ id: requestsTable.id })
              .all();
            for (const row of failed) failedIds.add(row.id);
          };
          markFailed(
            rows.filter(row => row.triggerSource === 'scheduled').map(row => row.id),
            'Queue enqueue failed'
          );
          markFailed(
            rows.filter(row => row.triggerSource !== 'scheduled').map(row => row.id),
            `Queue enqueue failed: ${detail}`
          );
          const unresolvedIds = ids.filter(id => !failedIds.has(id));
          const activeIds = new Set<string>();
          if (unresolvedIds.length > 0) {
            const currentRows = this.db
              .select({
                id: requestsTable.id,
                processStatus: requestsTable.process_status,
              })
              .from(requestsTable)
              .where(inArray(requestsTable.id, unresolvedIds))
              .all();
            for (const row of currentRows) {
              if (row.processStatus !== 'failed') activeIds.add(row.id);
            }
          }
          resolved = new Map(ids.map(id => [id, activeIds.has(id)]));
        } else {
          resolved = new Map(ids.map(id => [id, false]));
        }
      }
      if (sent && !this.wasDeletedSince(generation)) {
        try {
          this.db
            .update(requestsTable)
            .set({ enqueue_pending: 0 })
            .where(inArray(requestsTable.id, ids))
            .run();
        } catch (confirmError) {
          logger.error('Failed to confirm webhook delivery batch enqueue', {
            requestIds: ids,
            error: confirmError instanceof Error ? confirmError.message : String(confirmError),
          });
        }
      }
      for (const [id, deferred] of deferreds) {
        deferred.resolve(sent ? true : (resolved?.get(id) ?? false));
      }
    } catch (error) {
      for (const deferred of deferreds.values()) {
        // Rejecting an unawaited deferred would surface an unhandled rejection; concurrent
        // callers awaiting these promises still observe the rejection.
        deferred.promise.catch(() => {});
        deferred.reject(error);
      }
      throw error;
    } finally {
      for (const id of ids) this.activeEnqueues.delete(id);
    }
  }

  private hasReachedInflightLimit(): boolean {
    const row = this.db
      .select({ count: sql<number>`count(*)` })
      .from(requestsTable)
      .where(inArray(requestsTable.process_status, ACTIVE_WEBHOOK_PROCESS_STATUSES))
      .get();
    return (row?.count ?? 0) >= MAX_INFLIGHT_REQUESTS;
  }

  private hasActiveRunToSkip(config: TriggerConfig): boolean {
    if (!config.skipIfRunning) return false;
    const staleBefore = Math.floor(Date.now() / 1000) - ACTIVE_RUN_STALE_AFTER_SECONDS;
    const activeRun = this.db
      .select({ id: requestsTable.id })
      .from(requestsTable)
      .where(
        and(
          inArray(requestsTable.process_status, ACTIVE_WEBHOOK_PROCESS_STATUSES),
          gt(requestsTable.created_at, staleBefore)
        )
      )
      .limit(1)
      .get();
    return activeRun !== undefined;
  }

  /**
   * Clears every scheduled-run record - the SQLite next_scheduled_at timestamp, the Durable Object
   * alarm, and the alarmRetry flag - so no reader can observe a stale timestamp after teardown.
   * Callers serialize this with `ctx.blockConcurrencyWhile`; the generation guard stops a delete
   * that lands mid-await from writing back to the wiped object.
   */
  private async clearScheduledAlarmState(triggerId: string, generation: number): Promise<void> {
    if (this.wasDeletedSince(generation)) return;
    this.db
      .update(triggerConfigTable)
      .set({ next_scheduled_at: null })
      .where(eq(triggerConfigTable.trigger_id, triggerId))
      .run();
    this.invalidateConfigCache();
    await this.ctx.storage.deleteAlarm();
    if (this.wasDeletedSince(generation)) return;
    await this.ctx.storage.delete('alarmRetry');
  }

  /**
   * Arms the next cron occurrence. `generation` and `scheduleVersion` are the caller's snapshots:
   * a delete or scheduled-config transition during any of the writes below leaves no alarm and no
   * row update behind.
   */
  private async scheduleNextAlarm(
    config: TriggerConfig,
    generation = this.generation,
    scheduleVersion = this.scheduleVersion
  ): Promise<void> {
    if (this.isSchedulingStale(generation, scheduleVersion)) return;
    if (!config.cronExpression || config.activationMode !== 'scheduled') return;

    // Compute strictly after the later of "now" and the occurrence we most recently
    // targeted (config.nextScheduledAt). Using "now" alone is not enough: if the alarm
    // fired a little early (e.g. due to jitter), "now" can still be before that target
    // occurrence, and croner would hand back the *same* occurrence again, causing it to
    // fire twice. Anchoring on nextScheduledAt when it's still ahead of "now" guarantees
    // we always advance to the following occurrence instead.
    const previousTarget = config.nextScheduledAt ? new Date(config.nextScheduledAt) : null;
    const isValidFutureTarget =
      previousTarget !== null &&
      !Number.isNaN(previousTarget.getTime()) &&
      previousTarget.getTime() > Date.now();
    const referenceTime = isValidFutureTarget ? previousTarget : undefined;

    const nextTime = computeNextCronTime(
      config.cronExpression,
      config.cronTimezone ?? 'UTC',
      referenceTime
    );
    if (!nextTime) {
      // DST spring-forward can skip an occurrence. Schedule a retry in 1 hour
      // so the trigger doesn't stop forever. Set a flag so alarm() knows this
      // is a reschedule retry, not a real cron fire.
      logger.error('Failed to compute next cron time, retrying in 1 hour', {
        triggerId: config.triggerId,
      });
      await this.ctx.storage.put('alarmRetry', true);
      if (this.isSchedulingStale(generation, scheduleVersion)) return;
      this.db
        .update(triggerConfigTable)
        .set({ next_scheduled_at: null })
        .where(eq(triggerConfigTable.trigger_id, config.triggerId))
        .run();
      this.invalidateConfigCache();
      await this.ctx.storage.setAlarm(Date.now() + 3_600_000);
      return;
    }

    // Successfully computed next time — clear any stale retry flag so it doesn't
    // cause alarm() to skip the next real cron fire.
    await this.ctx.storage.delete('alarmRetry');
    if (this.isSchedulingStale(generation, scheduleVersion)) return;

    // Add jitter to prevent thundering herd on popular cron times. This must be a
    // delay only (0-30s) — never negative — otherwise the alarm could fire before
    // its target occurrence, which (combined with the minimum-delay floor below)
    // caused the same occurrence to be fired twice in the past.
    const jitterMs = Math.floor(Math.random() * 30_000);
    const alarmTime = Math.max(nextTime.getTime() + jitterMs, Date.now() + 60_000);
    await this.ctx.storage.setAlarm(alarmTime);
    if (this.isSchedulingStale(generation, scheduleVersion)) return;

    // Persist for UI display (use original cron time, not jittered time)
    const nextScheduledAt = nextTime.toISOString();
    this.db
      .update(triggerConfigTable)
      .set({ next_scheduled_at: nextScheduledAt })
      .where(eq(triggerConfigTable.trigger_id, config.triggerId))
      .run();
    this.invalidateConfigCache();
  }

  async deleteTrigger(expectedRegistry?: { rowId: string }): Promise<{ success: boolean }> {
    if (expectedRegistry?.rowId && !this.schemaDropped) {
      const existing = this.db
        .select({ rowId: triggerConfigTable.registry_row_id })
        .from(triggerConfigTable)
        .limit(1)
        .get();
      if (!triggerRegistryDeleteAllowed(existing?.rowId, expectedRegistry.rowId)) {
        logger.info('Ignored stale trigger delete', {
          expectedRowId: expectedRegistry.rowId,
        });
        return { success: true };
      }
    }
    // The alarm is its own key: cancel it before the wipe. `deleteAll()` also drops the SQLite
    // tables and Drizzle's migration table, so arm the lazy re-migration instead of migrating
    // here, which would recreate an empty database and keep it with the object forever. The
    // generation bump makes an alarm or scheduled capture already in flight stop.
    this.generation += 1;
    this.schemaDropped = true;
    this.invalidateConfigCache();
    await this.ctx.blockConcurrencyWhile(async () => {
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
    });
    invalidateWebhookBodySchemaCache();

    logger.info('Trigger deleted');

    return { success: true };
  }
}

function parseNamespace(namespace: string): { userId: string | null; orgId: string | null } {
  if (namespace.startsWith('user/')) {
    return {
      userId: namespace.slice(5),
      orgId: null,
    };
  }
  if (namespace.startsWith('org/')) {
    return {
      userId: null,
      orgId: namespace.slice(4),
    };
  }
  return {
    userId: namespace,
    orgId: null,
  };
}

function extractStoredWebhookAuth(config: TriggerConfig | null): StoredWebhookAuth | null {
  if (!config?.webhookAuthHeader || !config.webhookAuthSecretHash) {
    return null;
  }
  return {
    header: config.webhookAuthHeader,
    secretHash: config.webhookAuthSecretHash,
  };
}

function parseSandboxAllocation(value: string | null): SandboxAllocation | undefined {
  if (value === null) {
    return undefined;
  }
  return sandboxAllocationSchema.parse(value);
}

function recordToCapturedRequest(record: RequestRow): CapturedRequest {
  const headers = parseRequestHeaders(record.headers);
  return {
    id: record.id,
    timestamp: record.timestamp,
    method: record.method,
    path: record.path,
    queryString: record.query_string,
    headers,
    body: record.body,
    contentType: record.content_type,
    sourceIp: record.source_ip,
    startedAt: record.started_at,
    completedAt: record.completed_at,
    processStatus: record.process_status,
    cloudAgentSessionId: record.cloud_agent_session_id,
    errorMessage: record.error_message,
    triggerSource: record.trigger_source,
  };
}

function parseRequestHeaders(value: string): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const headers: Record<string, string> = {};
      for (const [key, headerValue] of Object.entries(parsed)) {
        if (typeof headerValue === 'string') {
          headers[key] = headerValue;
        }
      }
      return headers;
    }
  } catch {
    return {};
  }
  return {};
}
