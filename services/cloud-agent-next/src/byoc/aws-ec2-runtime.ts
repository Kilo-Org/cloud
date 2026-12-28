import { createAwsEc2Client } from '@kilocode/worker-utils/aws-ec2-client';
import {
  AWS_EC2_INSTANCE_TYPE,
  type AwsEc2ByocConfiguration,
  type AwsEc2InstanceType,
} from '@kilocode/worker-utils/aws-ec2';
import { SecretUnavailableError } from '@kilocode/secrets-client';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import type { Env } from '../types.js';
import { logger } from '../logger.js';
import {
  awsAccountAccess,
  readAwsBootstrapSnapshot,
  type AwsBootstrapSnapshot,
} from './aws-account-access.js';
import { ByocAwsProviderError } from './aws-errors.js';
import { readAwsEc2HostAmiIds } from './aws-ec2-release-config.js';
import type { AwsStack } from '@kilocode/worker-utils/aws-cloudformation';
import {
  awsEc2TierSupport,
  isAwsEc2StackReady,
  readAwsEc2StackForTiers,
  resolveAwsEc2Stack,
  validateAwsEc2Stack,
} from './aws-ec2-stack.js';
import { createAwsRoleSessionCache } from './aws-runtime-access.js';
import { ProviderLifecycleError } from '../sandbox-control/provider-failure.js';

/**
 * The approved host images gate every launch. A bundle that holds no usable value fails closed
 * with the same `byoc_aws_not_ready` the image check raises; a retryable broker outage keeps its
 * own error so the caller retries instead of failing the launch terminally.
 */
async function approvedHostImages(env: Env, ctx?: SecretsExecutionContext): Promise<string> {
  try {
    return await readAwsEc2HostAmiIds(env, ctx);
  } catch (error) {
    if (error instanceof SecretUnavailableError && error.retryable) throw error;
    throw new ByocAwsProviderError('byoc_aws_not_ready');
  }
}

const STACK_SNAPSHOT_TTL_MS = 15_000;

export type AwsEc2RuntimeCallContext = {
  env: Env;
  ctx?: SecretsExecutionContext;
};

function sessionCacheKey(configuration: AwsEc2ByocConfiguration, fingerprint: string): string {
  return [
    configuration.region,
    configuration.roleArn,
    configuration.externalId,
    configuration.stackId,
    configuration.bucket,
    fingerprint,
  ].join('\n');
}

type RuntimeRequest = {
  configuration: AwsEc2ByocConfiguration;
  context: AwsEc2RuntimeCallContext;
};

function createAwsEc2RuntimeStateCache(coalesceInFlight: boolean) {
  // Scope Hop-1 in-flight coalescing to this runtime handle, so separate handles (for example
  // separate Durable Object instances in one isolate) never await each other's AWS I/O.
  const coalesceScope = {};
  return createAwsRoleSessionCache(
    // A cached customer session outlives one launch, so it is only served while the bootstrap
    // principal and role it was minted under are still the current bundle's. One snapshot keys
    // the session and mints it, so a revalidation between two reads cannot mix the two.
    async ({ configuration, context }: RuntimeRequest) => {
      const snapshot = await readAwsBootstrapSnapshot(context.env, context.ctx);
      return {
        cacheKey: sessionCacheKey(configuration, snapshot.fingerprint),
        key: snapshot,
      };
    },
    async ({ configuration, context }: RuntimeRequest, snapshot: AwsBootstrapSnapshot) => {
      const { credentials, ...access } = await awsAccountAccess(
        context.env,
        configuration,
        context.ctx,
        snapshot.configuration,
        { fingerprint: snapshot.fingerprint, coalesceInFlight, coalesceScope }
      );
      const ec2 = createAwsEc2Client({ credentials, region: configuration.region });
      let lastSettled:
        | { stack: AwsStack; config: AwsEc2ByocConfiguration; readAt: number }
        | undefined;
      let pendingStack: Promise<AwsEc2ByocConfiguration> | undefined;
      return {
        ...access,
        ec2,
        async verifyLaunch(context: AwsEc2RuntimeCallContext) {
          const approvedImages = await approvedHostImages(context.env, context.ctx);
          const validated = await validateAwsEc2Stack({
            config: configuration,
            approvedImages,
            read: signal => access.readStack(configuration.stackId, signal),
            validateTemplate: (resolved, signal) => ec2.validateLaunchTemplate(resolved, signal),
          });
          lastSettled = {
            stack: validated.stack,
            config: validated.config,
            readAt: Date.now(),
          };
          return { ...validated, approvedImages };
        },
        async resolveStack(context: AwsEc2RuntimeCallContext) {
          if (lastSettled && Date.now() - lastSettled.readAt <= STACK_SNAPSHOT_TTL_MS)
            return lastSettled.config;
          if (coalesceInFlight && pendingStack !== undefined) return pendingStack;
          const request = (async () => {
            const approvedImages = await approvedHostImages(context.env, context.ctx);
            const stack = await access.readStack(configuration.stackId, AbortSignal.timeout(8000));
            const resolved = resolveAwsEc2Stack(stack, configuration, approvedImages);
            lastSettled = { stack, config: resolved, readAt: Date.now() };
            return resolved;
          })();
          if (!coalesceInFlight) return request;
          pendingStack = request;
          try {
            return await request;
          } finally {
            if (pendingStack === request) pendingStack = undefined;
          }
        },
        /**
         * A stack created before sandbox size tiers has no output and allows one size.
         * Reuse the settled stack snapshot from `verifyLaunch()` when fresh; otherwise read live
         * rather than inferring support from an AWS denial.
         */
        async assertTierSupport(instanceType: AwsEc2InstanceType, deadlineAt: number) {
          if (instanceType === AWS_EC2_INSTANCE_TYPE) return;
          let stack: AwsStack;
          if (
            lastSettled &&
            Date.now() - lastSettled.readAt <= STACK_SNAPSHOT_TTL_MS &&
            isAwsEc2StackReady(lastSettled.stack)
          ) {
            stack = lastSettled.stack;
          } else {
            const read = await readAwsEc2StackForTiers({
              read: signal => access.readStack(configuration.stackId, signal),
              deadlineAt,
            });
            if (read.kind === 'forbidden') throw new ProviderLifecycleError('byoc_aws_forbidden');
            if (read.kind === 'unavailable')
              throw new ProviderLifecycleError('byoc_aws_stack_unavailable');
            stack = read.stack;
          }
          const support = awsEc2TierSupport(stack);
          if (support === 'supported') return;
          if (support === 'unavailable') {
            logger
              .withTags({ logTag: 'aws_ec2_stack_unavailable_for_tier_check' })
              .withFields({ provider: 'aws-ec2', instanceType, status: stack.status })
              .warn('AWS stack is not in a stable state for the sandbox size tier check');
            throw new ProviderLifecycleError('byoc_aws_stack_unavailable');
          }
          logger
            .withTags({ logTag: 'aws_ec2_stack_update_required' })
            .withFields({ provider: 'aws-ec2', instanceType })
            .warn('AWS stack does not support the requested sandbox size tier');
          throw new ProviderLifecycleError('byoc_aws_stack_outdated');
        },
      };
    },
    Date.now,
    { coalesceInFlight }
  );
}

export type AwsEc2RuntimeAccessOptions = {
  /**
   * Share in-flight session mints and stack reads across concurrent callers. Leave enabled for a
   * per-invocation handle; a handle reused across requests must set `false` so each request's AWS
   * I/O runs inside its own I/O context and only settled credentials and stack snapshots are
   * reused.
   */
  coalesceInFlight?: boolean;
};

/**
 * Creates one runtime-access cache. The returned accessor takes the active invocation's `{ env,
 * ctx }` on every call so cached sessions never capture another request's ExecutionContext and
 * every bootstrap check and stack read runs against the current env and ctx.
 */
export function createAwsEc2RuntimeAccess(
  env?: Env,
  ctx?: SecretsExecutionContext,
  options: AwsEc2RuntimeAccessOptions = {}
) {
  const cached = createAwsEc2RuntimeStateCache(options.coalesceInFlight ?? true);
  return async (configuration: AwsEc2ByocConfiguration, callContext?: AwsEc2RuntimeCallContext) => {
    const active = callContext ?? (env === undefined ? undefined : { env, ctx });
    if (active === undefined)
      throw new Error('AWS EC2 runtime access requires an Env or per-call context');
    const state = await cached({ configuration, context: active });
    return {
      ...state,
      verifyLaunch: () => state.verifyLaunch(active),
      resolveStack: () => state.resolveStack(active),
    };
  };
}
