import { AsyncLocalStorage } from 'node:async_hooks';
import type { AwsScmAdmission } from '../egress/aws-scm-admission.js';
import type { ControlPlaneScmForwardAdmissionResult } from '../shared/control-plane-protocol.js';
import { createBuilderPreparation } from './builder-preparation.js';
import {
  createAwsEnvironmentBuildServices,
  type AwsEnvironmentBuildServices,
} from './aws-build.js';
import { createNativeBuildScm, type NativeBuildScm } from './native-build-scm.js';
import { createBuildAuthority, type BuildAuthorityChecker } from './build-authority.js';
import type { BuilderRefusal } from './builder-errors.js';
import type { AwsEgressProof } from '../egress/aws-scoped-admission.js';
import type { StartupFailureCode } from '../sandbox-control/startup-failure.js';
import { assertContainerAccountAvailable } from '../container-account-admission.js';
import { DurableObject } from 'cloudflare:workers';
import { markRetryable } from '../utils/retryable-registry.js';
import { eq, sql } from 'drizzle-orm';
import { cloud_agent_environments } from '@kilocode/db/schema';
import { drizzle, type DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { timingSafeEqual } from '@kilocode/encryption';
import { shouldReplaceAlarm } from '@kilocode/worker-utils';
import {
  loadEnvironmentBuildInput,
  readEnvironmentReference,
  type EnvironmentReference,
} from '@kilocode/cloud-agent-profile';
import { readCloudAgentNextSecret } from '../secrets.js';
import { getPgDb } from '../db/pg.js';
import { logger } from '../logger.js';
import { cloudAgentEnvelopeKeys, openStoredSecrets } from '../kms-envelope.js';
import type { Env, SandboxId } from '../types.js';
import type {
  EnvironmentBuildEvents,
  EnvironmentBuildEventsReply,
  EnvironmentBuildInput,
  EnvironmentBuildResult,
} from '../shared/environment-build-protocol.js';
import type {
  EnvironmentBuildCancelResult,
  EnvironmentBuildLogs,
  EnvironmentBuildSummary,
  EnvironmentBuildRequestResult,
  EnvironmentBuildStatus,
} from '../shared/environment-build-status.js';
import {
  environmentActorAccess,
  resolveBuilderGitSource,
  type EnvironmentActorAccess,
} from './access.js';
import { builderSandboxId, createBuilderProvider } from './builder-provider.js';
import {
  resolveEnvironmentBuildTarget,
  snapshotsRuntimeUnsupportedReason,
  type EnvironmentBuildTarget,
} from './target.js';
import {
  EnvironmentBuildCoordinator,
  nextBuildAlarmAt,
  type CoordinatorDeps,
  type RunnerAuth,
  type RunnerRefusal,
  type SnapshotResolution,
} from './coordinator.js';
import { mintRunnerCredential } from './runner-credential.js';
import type { PublishedSnapshot } from './policy.js';
import type { EnvironmentScope } from './reference.js';
import type { BuildAdmission, BuildTrigger } from './sqlite-schema.js';
import { BuildStore } from './store.js';
import { admitLiveEnvironmentBuildTarget, sandboxV1Enabled } from '../v1/admission.js';
import migrations from './drizzle/migrations';
import { ENVIRONMENT_SECRET_READ_TTL_MS } from '../environment-secret-reads.js';
import { networkSecretInfrastructureUrls } from '../network-secrets/grants.js';
import { builderCredentialEnvironmentId } from '../network-secrets/builder-scope.js';
import { parseControlPlaneCredential } from '../shared/control-plane-credential.js';
import { parseQueueTraceContext } from '../../../../packages/ai-gateway-secure-proxy-contracts/src/trace';
import { resolveBuilderNetworkSecret, resolveBuilderNetworkSecrets } from './network-secrets.js';
import { networkSecretBatchFailure } from '../network-secrets/admission.js';
import {
  beginNetworkSecretBatch,
  expandNetworkSecretBatchOutcomes,
} from '../network-secrets/batch.js';
import type {
  NetworkSecretBatchResolution,
  NetworkSecretResolution,
} from '../network-secrets/contract.js';

/**
 * One coordinator per environment id (`idFromName(environmentId)`). The DO is a
 * thin host: it migrates its SQLite, builds the coordinator's dependencies from
 * the Worker environment and forwards each RPC and the alarm.
 */

export type EnvironmentBuildTraceCarrier = {
  traceparent: string;
  tracestate?: string;
};

type EnvironmentBuildTraceScope = { traceId: string };

const environmentBuildTraceScope = new AsyncLocalStorage<EnvironmentBuildTraceScope | undefined>();

function currentEnvironmentBuildTraceId(): string | undefined {
  return environmentBuildTraceScope.getStore()?.traceId;
}

function withEnvironmentBuildTrace<T>(carrier: unknown, run: () => T): T {
  const trace = parseQueueTraceContext(carrier);
  return environmentBuildTraceScope.run(
    trace === undefined ? undefined : { traceId: trace.traceId },
    run
  );
}

export function logEnvironmentBuildCoordinator(
  message: string,
  fields: Record<string, string | number | boolean | null | undefined>
): void {
  const traceId = currentEnvironmentBuildTraceId();
  logger.withFields(traceId === undefined ? fields : { ...fields, traceId }).info(message);
}

/** The derived runner credential: an HMAC over the build and allocation, never stored. */
async function deriveRunnerCredential(
  secret: string,
  claims: { environmentId: string; buildId: string; allocationId: string }
): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const message = `environment-build-runner:v1:${claims.environmentId}:${claims.buildId}:${claims.allocationId}`;
  const digest = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(message)));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

function billingSubject(owner: EnvironmentReference['owner']) {
  return owner.type === 'organization'
    ? { type: 'org' as const, id: owner.id }
    : { type: 'user' as const, id: owner.id };
}

export class EnvironmentBuild extends DurableObject<Env> {
  static {
    /* oxlint-disable typescript/unbound-method -- Cloudflare needs the original prototype functions; a bound copy loses the mark. */
    markRetryable(this.prototype.logs);
    markRetryable(this.prototype.hasRecentSecretRead);
    /* oxlint-enable typescript/unbound-method */
  }

  private readonly db: DrizzleSqliteDODatabase;
  private readonly store: BuildStore;
  private readonly initialized: Promise<void>;
  private coordinator: EnvironmentBuildCoordinator | undefined;
  private aws: AwsEnvironmentBuildServices | undefined;
  private nativeScm: NativeBuildScm | undefined;
  private buildAuthority: BuildAuthorityChecker | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = drizzle(ctx.storage, { logger: false });
    this.store = new BuildStore(this.db);
    this.initialized = ctx.blockConcurrencyWhile(async () => {
      await migrate(this.db, migrations);
      // Cold-start recovery: an object that was previously stranded with an active queued
      // build and no alarm re-arms its next wakeup when it is next loaded.
      const active = this.store.activeBuild();
      if (active !== null) {
        const next = nextBuildAlarmAt(active, Date.now());
        if (next !== null) await this.armAlarm(next);
      }
    });
  }

  private async coordinatorFor(environmentId: string): Promise<EnvironmentBuildCoordinator> {
    await this.initialized;
    if (this.coordinator !== undefined) return this.coordinator;
    const bound = this.store.environment();
    if (bound !== null && bound.environmentId !== environmentId) {
      throw new Error('Environment build coordinator serves another environment');
    }
    const sandboxId = await builderSandboxId(environmentId);
    const nativeScm = await this.nativeScmFor(environmentId);
    // A concurrent first caller may have finished meanwhile; its coordinator owns the AWS queue.
    this.coordinator ??= new EnvironmentBuildCoordinator(
      environmentId,
      this.createDeps(sandboxId, nativeScm)
    );
    return this.coordinator;
  }

  private async actorAccess(
    owner: EnvironmentReference['owner'],
    userId: string
  ): Promise<EnvironmentActorAccess> {
    const access = await environmentActorAccess(getPgDb(this.env), owner, userId);
    if (access !== 'none') {
      await assertContainerAccountAvailable(this.env, {
        subject: billingSubject(owner),
        actor: { type: 'user', id: userId },
      });
    }
    return access;
  }

  private authorityFor(): BuildAuthorityChecker {
    return (this.buildAuthority ??= createBuildAuthority({
      reference: id => readEnvironmentReference(getPgDb(this.env), id),
      actorAccess: (owner, userId) => this.actorAccess(owner, userId),
    }));
  }

  private async refuseBuild(
    environmentId: string,
    buildId: string,
    reason: BuilderRefusal
  ): Promise<void> {
    await (await this.coordinatorFor(environmentId)).refuseBuild(buildId, reason);
  }

  /** Repository aliases of this environment's Cloudflare builders; needs no coordinator. */
  private async nativeScmFor(environmentId: string): Promise<NativeBuildScm> {
    await this.initialized;
    // Await before the check: concurrent first callers must share one instance and its queue.
    const physicalSandboxId = await builderSandboxId(environmentId);
    this.nativeScm ??= createNativeBuildScm({
      env: this.env,
      store: this.store,
      transaction: write => this.ctx.storage.transactionSync(write),
      environmentId,
      physicalSandboxId,
      authority: (subject, options) => this.authorityFor().authority(subject, options),
      refuse: (buildId, reason) => this.refuseBuild(environmentId, buildId, reason),
    });
    return this.nativeScm;
  }

  /** One alarm slot: an earlier reminder wins, and a later one never replaces it. */
  private async armAlarm(at: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (shouldReplaceAlarm(current, at)) await this.ctx.storage.setAlarm(at);
  }

  private createDeps(sandboxId: SandboxId, nativeScm: NativeBuildScm): CoordinatorDeps {
    const env = this.env;
    const storage = this.ctx.storage;
    const signingSecret = async (): Promise<string> => {
      const secret = await readCloudAgentNextSecret(env, 'NEXTAUTH_SECRET', this.ctx).catch(
        () => null
      );
      if (!secret) throw new Error('Environment build signing secret is unavailable');
      return secret;
    };
    const aws = createAwsEnvironmentBuildServices(
      {
        env,
        store: this.store,
        transaction: write => storage.transactionSync(write),
        reference: id => readEnvironmentReference(getPgDb(env), id),
        actorAccess: (owner, userId) => this.actorAccess(owner, userId),
        refuse: async (buildId, reason) => {
          if (!this.coordinator) throw new Error('Environment build coordinator is unavailable');
          await this.coordinator.refuseBuild(buildId, reason);
        },
      },
      this.ctx
    );
    this.aws = aws;
    return {
      networkSecretExcludedUrls: () => networkSecretInfrastructureUrls(env),
      now: () => Date.now(),
      uuid: () => crypto.randomUUID(),
      store: this.store,
      transaction: write => storage.transactionSync(write),
      armAlarm: at => this.armAlarm(at),
      environment: {
        reference: id => readEnvironmentReference(getPgDb(env), id),
        exists: async id => {
          // NOW() keeps Hyperdrive from answering with a miss cached before the row existed.
          const rows = await getPgDb(env)
            .select({ id: cloud_agent_environments.id, readAt: sql<string>`NOW()` })
            .from(cloud_agent_environments)
            .where(eq(cloud_agent_environments.id, id))
            .limit(1);
          return rows.length > 0;
        },
        buildInput: id => loadEnvironmentBuildInput(getPgDb(env), id),
        actorAccess: (owner, userId) => this.actorAccess(owner, userId),
        gitSource: input => resolveBuilderGitSource(env, input),
        buildTarget: input =>
          resolveEnvironmentBuildTarget({
            env,
            ctx: this.ctx,
            db: getPgDb(env),
            reference: input.reference,
            repoFullName: input.repoFullName,
            commands: input.commands,
            sandboxAllocation: input.sandboxAllocation,
            egressMode: input.egressMode,
            cacheConnection: input.cacheConnection,
          }),
      },
      provider: createBuilderProvider({
        aws,
        containers: env.SANDBOX_CONTAINERS,
        env,
        ctx: this.ctx,
      }),
      runnerUrl: (environmentId, buildId) => {
        const base = env.WORKER_URL?.replace(/\/$/, '');
        return base ? `${base}/environment-build/${environmentId}/${buildId}` : null;
      },
      runnerCredential: async claims => {
        const secret = await signingSecret();
        return mintRunnerCredential(
          { ...claims, credential: await deriveRunnerCredential(secret, claims) },
          secret
        );
      },
      runnerCredentialMatches: async (claims, credential) => {
        const secret = await signingSecret();
        return timingSafeEqual(await deriveRunnerCredential(secret, claims), credential);
      },
      sandboxV1Admission: async ({ owner, actorUserId, target, recordedAdmission }) => {
        const principal =
          owner.type === 'organization'
            ? { userId: actorUserId, orgId: owner.id }
            : { userId: owner.id, orgId: null };
        if (!sandboxV1Enabled(env, principal)) {
          return { ok: false as const, reason: 'sandbox_v1_not_enabled', retryable: false };
        }
        return await admitLiveEnvironmentBuildTarget(env, principal, target, {
          recordedAdmission,
        });
      },
      preparation: createBuilderPreparation({
        scm: { 'aws-ec2': aws, 'cloudflare-containers': nativeScm },
        decryptSecrets: encrypted =>
          openStoredSecrets(encrypted, cloudAgentEnvelopeKeys(env, 'cloud-agent-env')),
      }),
      billingInput: ({ owner, actorUserId, sandboxId: billingSandboxId, buildId }) => {
        return {
          sandboxId: billingSandboxId,
          sandboxKind: 'isolated',
          subject: billingSubject(owner),
          actor: { type: 'user', id: actorUserId },
          sessionId: `environment-build:${buildId}`,
          metadata: { origin: 'environment-build' },
        };
      },
      builderSandboxId: sandboxId,
      unsupportedReason: () => snapshotsRuntimeUnsupportedReason(env),
      log: logEnvironmentBuildCoordinator,
    };
  }

  private async awsFor(environmentId: string): Promise<AwsEnvironmentBuildServices> {
    await this.coordinatorFor(environmentId);
    if (!this.aws) throw new Error('AWS environment build services are unavailable');
    return this.aws;
  }

  // --- public operations (authorized by the Worker handler) -------------------

  async requestBuild(input: {
    environmentId: string;
    owner: EnvironmentReference['owner'];
    expectedRevision: number;
    requestId: string;
    trigger: BuildTrigger;
    actorUserId: string;
    expectedTarget?: EnvironmentBuildTarget;
    admission?: BuildAdmission;
  }): Promise<EnvironmentBuildRequestResult> {
    const { environmentId, ...request } = input;
    return (await this.coordinatorFor(environmentId)).requestBuild(request);
  }

  /** The build an accepted request id resolved to, for a retry after a lost acknowledgement. */
  async acceptedBuild(input: {
    environmentId: string;
    requestId: string;
  }): Promise<{ kind: 'none' } | { kind: 'accepted'; buildId: string } | { kind: 'pruned' }> {
    return (await this.coordinatorFor(input.environmentId)).acceptedBuild(input.requestId);
  }

  async status(input: {
    environmentId: string;
    owner: EnvironmentReference['owner'];
    configurationRevision: number;
  }): Promise<EnvironmentBuildStatus> {
    return await (
      await this.coordinatorFor(input.environmentId)
    ).status(input.configurationRevision, input.owner);
  }

  /**
   * One stored build addressed by its immutable id. The object is bound to one
   * environment, so a build of another environment is absent here.
   */
  async build(input: {
    environmentId: string;
    buildId: string;
  }): Promise<EnvironmentBuildSummary | null> {
    return (await this.coordinatorFor(input.environmentId)).build(input.buildId);
  }

  async logs(input: {
    environmentId: string;
    buildId: string;
    cursor?: number;
    limit: number;
  }): Promise<EnvironmentBuildLogs | null> {
    return (await this.coordinatorFor(input.environmentId)).logs(
      input.buildId,
      input.cursor,
      input.limit
    );
  }

  async cancel(input: {
    environmentId: string;
    buildId: string;
  }): Promise<EnvironmentBuildCancelResult> {
    return await (await this.coordinatorFor(input.environmentId)).cancel(input.buildId);
  }

  async environmentDeleted(input: { environmentId: string }): Promise<void> {
    await (await this.coordinatorFor(input.environmentId)).environmentDeleted();
  }

  // --- session preflight secret reads ------------------------------------------

  /**
   * Remember that a session start read this environment's secret references. The marker is
   * independent of any build: an environment that never ran one, or that was just deleted, still
   * records and expires it. The alarm deletes it even when no build timer arms one.
   */
  async recordSecretRead(input: {
    ownerType: 'user' | 'organization';
    ownerId: string;
    ttlMs?: number;
  }): Promise<void> {
    await this.initialized;
    const now = Date.now();
    const expiresAt = now + Math.max(1, input.ttlMs ?? ENVIRONMENT_SECRET_READ_TTL_MS);
    this.ctx.storage.transactionSync(() => {
      this.store.recordSecretRead(input.ownerType, input.ownerId, expiresAt, now);
    });
    await this.armAlarm(expiresAt);
  }

  async hasRecentSecretRead(input: {
    ownerType: 'user' | 'organization';
    ownerId: string;
  }): Promise<boolean> {
    await this.initialized;
    return this.store.hasRecentSecretRead(input.ownerType, input.ownerId, Date.now());
  }

  // --- session launch (Sandbox DO) --------------------------------------------

  async resolveSnapshot(input: {
    reference: EnvironmentScope;
    actorUserId: string;
    provider: PublishedSnapshot['provider'];
    admission?: BuildAdmission;
  }): Promise<SnapshotResolution> {
    return (await this.coordinatorFor(input.reference.environmentId)).resolveSnapshot(input);
  }

  // --- builder callbacks (authenticated Worker routes) ------------------------

  async runnerStartupFailure(
    auth: RunnerAuth,
    code: StartupFailureCode,
    trace?: EnvironmentBuildTraceCarrier
  ) {
    return await withEnvironmentBuildTrace(trace, async () => {
      return await (await this.coordinatorFor(auth.environmentId)).runnerStartupFailure(auth, code);
    });
  }
  async recordAwsBuildEgressAudit(
    environmentId: string,
    buildId: string,
    proof: AwsEgressProof,
    value: unknown
  ): Promise<Response> {
    return (await this.awsFor(environmentId)).audit(buildId, proof, value);
  }
  async admitAwsBuildScm(
    environmentId: string,
    buildId: string,
    proof: AwsEgressProof,
    request: AwsScmAdmission
  ): Promise<ControlPlaneScmForwardAdmissionResult> {
    return (await this.awsFor(environmentId)).admitScm(buildId, proof, request);
  }

  async runnerRetireScm(
    auth: RunnerAuth,
    trace?: EnvironmentBuildTraceCarrier
  ): Promise<'ok' | RunnerRefusal> {
    return await withEnvironmentBuildTrace(trace, async () => {
      return await (await this.coordinatorFor(auth.environmentId)).runnerRetireScm(auth);
    });
  }

  async runnerInput(
    auth: RunnerAuth,
    trace?: EnvironmentBuildTraceCarrier
  ): Promise<EnvironmentBuildInput | RunnerRefusal> {
    return await withEnvironmentBuildTrace(trace, async () => {
      return await (await this.coordinatorFor(auth.environmentId)).runnerInput(auth);
    });
  }

  async resolveCredential(input: {
    credential: string;
    outboundContainerId: string;
    url: string;
    method: string;
  }): Promise<NetworkSecretResolution | { credential: string } | null> {
    await this.initialized;
    const alias = parseControlPlaneCredential(input.credential);
    const environmentId = alias ? builderCredentialEnvironmentId(alias.sandboxId) : null;
    if (
      !alias ||
      environmentId === null ||
      this.store.environment()?.environmentId !== environmentId
    )
      return null;
    // A builder holds no Kilo credential; repository aliases resolve to SCM capabilities.
    if (alias.purpose === 'kilo') return null;
    if (alias.purpose !== 'secret') {
      try {
        return await (await this.nativeScmFor(environmentId)).resolveCredential(input);
      } catch (error) {
        if (error instanceof Error && Reflect.get(error, 'retryable') === true) {
          throw Object.assign(new Error('Repository credential resolution unavailable'), {
            retryable: true,
          });
        }
        return null;
      }
    }
    try {
      return await resolveBuilderNetworkSecret({
        env: this.env,
        store: this.store,
        environmentId,
        physicalSandboxId: await builderSandboxId(environmentId),
        request: input,
        authority: (subject, options) => this.authorityFor().authority(subject, options),
        refuse: (buildId, reason) => this.refuseBuild(environmentId, buildId, reason),
      });
    } catch (error) {
      throw Object.assign(new Error('Network secret resolution unavailable'), {
        retryable: error instanceof Error && Reflect.get(error, 'retryable') === true,
      });
    }
  }

  async resolveNetworkSecrets(input: {
    credentials: readonly string[];
    outboundContainerId: string;
    url: string;
    method: string;
  }): Promise<NetworkSecretBatchResolution[]> {
    await this.initialized;
    const batch = beginNetworkSecretBatch(input.credentials);
    if (Array.isArray(batch)) return batch;
    const { plan, credentials, outcomes } = batch;
    const storeEnvironmentId = this.store.environment()?.environmentId ?? null;
    const candidates: { index: number; credential: string; environmentId: string }[] = [];
    for (const [index, credential] of credentials.entries()) {
      const alias = parseControlPlaneCredential(credential);
      const environmentId = alias ? builderCredentialEnvironmentId(alias.sandboxId) : null;
      if (
        !alias ||
        environmentId === null ||
        storeEnvironmentId !== environmentId ||
        alias.purpose !== 'secret'
      ) {
        outcomes[index] = { ok: true, result: null };
        continue;
      }
      candidates.push({ index, credential, environmentId });
    }
    const environmentId = candidates[0]?.environmentId;
    if (environmentId === undefined) {
      return expandNetworkSecretBatchOutcomes(
        plan.sources,
        outcomes as NetworkSecretBatchResolution[],
        input.credentials.length
      );
    }
    let results: NetworkSecretBatchResolution[];
    try {
      results = await resolveBuilderNetworkSecrets({
        env: this.env,
        store: this.store,
        environmentId,
        physicalSandboxId: await builderSandboxId(environmentId),
        request: {
          credentials: candidates.map(candidate => candidate.credential),
          outboundContainerId: input.outboundContainerId,
          url: input.url,
          method: input.method,
        },
        authority: (subject, options) => this.authorityFor().authority(subject, options),
        refuse: (buildId, reason) => this.refuseBuild(environmentId, buildId, reason),
      });
    } catch (error) {
      const failure = networkSecretBatchFailure(error);
      for (const candidate of candidates) outcomes[candidate.index] = failure;
      return expandNetworkSecretBatchOutcomes(
        plan.sources,
        outcomes as NetworkSecretBatchResolution[],
        input.credentials.length
      );
    }
    for (const [offset, candidate] of candidates.entries()) {
      outcomes[candidate.index] = results[offset] ?? { ok: false, retryable: false };
    }
    return expandNetworkSecretBatchOutcomes(
      plan.sources,
      outcomes as NetworkSecretBatchResolution[],
      input.credentials.length
    );
  }

  async runnerEvents(
    auth: RunnerAuth,
    events: EnvironmentBuildEvents,
    trace?: EnvironmentBuildTraceCarrier
  ): Promise<EnvironmentBuildEventsReply | RunnerRefusal> {
    return await withEnvironmentBuildTrace(trace, async () => {
      return await (await this.coordinatorFor(auth.environmentId)).runnerEvents(auth, events);
    });
  }

  async runnerResult(
    auth: RunnerAuth,
    result: EnvironmentBuildResult,
    trace?: EnvironmentBuildTraceCarrier
  ): Promise<'ok' | RunnerRefusal> {
    return await withEnvironmentBuildTrace(trace, async () => {
      return await (await this.coordinatorFor(auth.environmentId)).runnerResult(auth, result);
    });
  }

  async alarm(): Promise<void> {
    await this.initialized;
    this.store.pruneExpiredSecretReads(Date.now());
    const bound = this.store.environment();
    try {
      if (bound !== null) await (await this.coordinatorFor(bound.environmentId)).alarm();
    } finally {
      // The coordinator may have replaced the single alarm slot with its next build timer;
      // remaining secret-read markers still need to delete themselves on time.
      this.store.pruneExpiredSecretReads(Date.now());
      const next = this.store.nextSecretReadExpiry();
      if (next !== null) await this.armAlarm(next);
    }
  }
}
