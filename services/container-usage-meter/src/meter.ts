import { WorkerEntrypoint } from 'cloudflare:workers';
import {
  heartbeatIdempotencyKey,
  intervalId,
  recordHeartbeatInputSchema,
  recordStartInputSchema,
  recordStopInputSchema,
  startIdempotencyKey,
  stopIdempotencyKey,
  usageContextFingerprint,
  containerBillingStatusInputSchema,
  type BillingPolicyAdmission,
  type ContainerBillingStatusRpcMethods,
  type ContainerUsageRpcMethods,
  type HeartbeatAck,
  type RecordAck,
  type RecordHeartbeatInput,
  type RecordStartInput,
  type RecordStartResult,
  type RecordStopInput,
  type UsageContext,
} from '@kilocode/container-usage';
import type { WebInternalAuthEnv } from '@kilocode/worker-utils/web-internal-credential';
import { SecretUnavailableError } from '@kilocode/secrets-client';
import {
  applyHeartbeat,
  applyStart,
  applyStop,
  getContainerUsageDb,
  resolveBillingMode,
} from './postgres';
import { loadBillingConfig, type BillingConfigEnv } from './billing-config';
import { notifyOrganizationBalanceAlert } from './balance-alert';

function assertContextMatches(
  input: RecordHeartbeatInput | RecordStopInput,
  context: UsageContext
): void {
  if (context.service !== input.service || context.instanceId !== input.instanceId) {
    throw new Error('Usage context must match the interval identity');
  }
}

function assertIdempotencyKey(actual: string, expected: string): void {
  if (actual !== expected) throw new Error('Invalid container usage idempotency key');
}

function copyUsageContext(context: UsageContext): UsageContext {
  return {
    service: context.service,
    instanceId: context.instanceId,
    sku: context.sku,
    subject: context.subject,
    actor: context.actor,
    onBehalfOf: context.onBehalfOf,
    sessionId: context.sessionId,
    metadata: context.metadata,
  };
}

type MeterOperation = 'start' | 'heartbeat' | 'stop';

type BillingPolicyFailureReason =
  | 'invalid_input'
  | 'secret_unavailable'
  | 'configuration_failed'
  | 'lookup_failed';

function logBillingPolicyFailure(reasonCode: BillingPolicyFailureReason, error: unknown): void {
  console.log(
    JSON.stringify({
      message: 'Container billing policy lookup failed',
      event: 'container_billing_policy_failure',
      operation: 'getBillingPolicy',
      outcome: 'failed',
      reasonCode,
      errorName: error instanceof Error ? error.name : 'UnknownError',
    })
  );
}

function logRpcOutcome(
  operation: MeterOperation,
  service: string,
  outcome: 'accepted' | 'rejected' | 'failed',
  details: { dedup?: boolean; rejectionCode?: string; errorName?: string } = {}
): void {
  console.log(
    JSON.stringify({
      message: 'Container usage meter RPC completed',
      event: 'container_usage_rpc',
      operation,
      service,
      outcome,
      ...details,
    })
  );
}

export class ContainerUsageMeter
  extends WorkerEntrypoint<Cloudflare.Env & BillingConfigEnv & WebInternalAuthEnv>
  implements ContainerUsageRpcMethods, ContainerBillingStatusRpcMethods
{
  async getBillingMode(
    input: Parameters<ContainerBillingStatusRpcMethods['getBillingMode']>[0]
  ): Promise<'shadow' | 'paid'> {
    const parsed = containerBillingStatusInputSchema.parse(input);
    const config = await loadBillingConfig(this.env, this.ctx);
    return resolveBillingMode(
      getContainerUsageDb(this.env),
      config,
      parsed.service,
      parsed.subject,
      new Date()
    );
  }

  /**
   * Compatibility deployment: legacy paid maps to charged+admitted and legacy
   * shadow maps to shadow+not admitted. Exempt and shadow_not_admitted are not
   * emitted until the policy predicate activates.
   */
  async getBillingPolicy(
    input: Parameters<ContainerBillingStatusRpcMethods['getBillingPolicy']>[0]
  ): Promise<BillingPolicyAdmission> {
    let parsed: ReturnType<typeof containerBillingStatusInputSchema.parse>;
    try {
      parsed = containerBillingStatusInputSchema.parse(input);
    } catch (error) {
      logBillingPolicyFailure('invalid_input', error);
      throw error;
    }
    let config: Awaited<ReturnType<typeof loadBillingConfig>>;
    try {
      config = await loadBillingConfig(this.env, this.ctx);
    } catch (error) {
      logBillingPolicyFailure(
        error instanceof SecretUnavailableError ? 'secret_unavailable' : 'configuration_failed',
        error
      );
      throw error;
    }
    let mode: Awaited<ReturnType<typeof resolveBillingMode>>;
    try {
      mode = await resolveBillingMode(
        getContainerUsageDb(this.env),
        config,
        parsed.service,
        parsed.subject,
        new Date()
      );
    } catch (error) {
      logBillingPolicyFailure('lookup_failed', error);
      throw error;
    }
    return mode === 'paid'
      ? { policy: 'charged', admitted: true }
      : { policy: 'shadow', admitted: false };
  }

  async recordStart(input: RecordStartInput): Promise<RecordStartResult> {
    const result = await this.applyStart(input);
    if (result.kind === 'rejected') {
      return {
        success: false,
        error: {
          code: result.code,
          message: result.message,
          ...(result.code === 'insufficient_credits'
            ? {
                remainingMicrodollars: result.remainingMicrodollars,
                minimumRequiredMicrodollars: result.minimumRequiredMicrodollars,
              }
            : {}),
        },
      };
    }
    return {
      success: true,
      ack: {
        intervalId: intervalId(input.service, input.instanceId, input.startEpochMs),
        durable: 'pg',
        dedup: result.dedup,
      },
    };
  }

  private async applyStart(
    input: RecordStartInput
  ): Promise<Awaited<ReturnType<typeof applyStart>>> {
    const parsed = recordStartInputSchema.parse(input);
    assertIdempotencyKey(
      parsed.idempotencyKey,
      startIdempotencyKey(parsed.service, parsed.instanceId, parsed.startEpochMs)
    );
    const context = copyUsageContext(parsed);
    const id = intervalId(parsed.service, parsed.instanceId, parsed.startEpochMs);
    let result: Awaited<ReturnType<typeof applyStart>>;
    try {
      const config = await loadBillingConfig(this.env, this.ctx);
      result = await applyStart(
        this.env,
        parsed,
        id,
        await usageContextFingerprint(context),
        Date.now(),
        config
      );
    } catch (error) {
      logRpcOutcome('start', parsed.service, 'failed', {
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
      throw error;
    }
    logRpcOutcome(
      'start',
      parsed.service,
      result.kind === 'rejected' ? 'rejected' : 'accepted',
      result.kind === 'rejected' ? { rejectionCode: result.code } : { dedup: result.dedup }
    );
    return result;
  }

  async recordHeartbeat(input: RecordHeartbeatInput): Promise<HeartbeatAck> {
    const parsed = recordHeartbeatInputSchema.parse(input);
    assertContextMatches(parsed, parsed.context);
    assertIdempotencyKey(
      parsed.idempotencyKey,
      heartbeatIdempotencyKey(parsed.service, parsed.instanceId, parsed.startEpochMs, parsed.seq)
    );
    const id = intervalId(parsed.service, parsed.instanceId, parsed.startEpochMs);
    let result: Awaited<ReturnType<typeof applyHeartbeat>>;
    try {
      const config = await loadBillingConfig(this.env, this.ctx);
      result = await applyHeartbeat(
        this.env,
        parsed,
        id,
        await usageContextFingerprint(parsed.context),
        Date.now(),
        config
      );
    } catch (error) {
      logRpcOutcome('heartbeat', parsed.service, 'failed', {
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
      throw error;
    }
    logRpcOutcome('heartbeat', parsed.service, 'accepted', { dedup: result.dedup });
    if (result.organizationBalanceAlert)
      this.ctx.waitUntil(notifyOrganizationBalanceAlert(this.env, result.organizationBalanceAlert));
    return {
      intervalId: id,
      durable: 'pg',
      dedup: result.dedup,
      billingMode: result.billingMode,
      budget: result.budget,
    };
  }

  async recordStop(input: RecordStopInput): Promise<RecordAck> {
    const parsed = recordStopInputSchema.parse(input);
    assertContextMatches(parsed, parsed.context);
    assertIdempotencyKey(
      parsed.idempotencyKey,
      stopIdempotencyKey(parsed.service, parsed.instanceId, parsed.startEpochMs)
    );
    const id = intervalId(parsed.service, parsed.instanceId, parsed.startEpochMs);
    let result: Awaited<ReturnType<typeof applyStop>>;
    try {
      const config = await loadBillingConfig(this.env, this.ctx);
      result = await applyStop(
        this.env,
        parsed,
        id,
        await usageContextFingerprint(parsed.context),
        Date.now(),
        config
      );
    } catch (error) {
      logRpcOutcome('stop', parsed.service, 'failed', {
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
      throw error;
    }
    logRpcOutcome('stop', parsed.service, 'accepted', { dedup: result.dedup });
    if (result.organizationBalanceAlert)
      this.ctx.waitUntil(notifyOrganizationBalanceAlert(this.env, result.organizationBalanceAlert));
    return { intervalId: id, durable: 'pg', dedup: result.dedup };
  }
}
