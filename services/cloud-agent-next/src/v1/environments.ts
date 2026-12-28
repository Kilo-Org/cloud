import { getPgDb } from '../db/pg.js';
import { and, eq } from 'drizzle-orm';
import type { Context } from 'hono';
import type { z } from 'zod';
import {
  createEnvironment,
  deleteEnvironment,
  getEnvironment,
  getEnvironmentAllocation,
  listEnvironmentsForOwner,
  networkSecretWrites,
  readEnvironmentReference,
  updateEnvironment,
  type AwsNetworkSecretStore,
  type EnvironmentCreateInput,
  type EnvironmentOwner,
  type EnvironmentReference,
  type EnvironmentRepositoryEntry,
  type EnvironmentUpdateInput,
} from '@kilocode/cloud-agent-profile';
import type { WorkerDb } from '@kilocode/db/client';
import { platform_integrations } from '@kilocode/db/schema';
import type {
  AwsNetworkSecretRef,
  NetworkSecretInput,
} from '@kilocode/worker-utils/network-secrets';
import type { EgressMode } from '@kilocode/worker-utils/egress-allowlist';
import {
  allocationSupportsMultiRepository,
  getSandboxAllocation,
  sandboxAllocationSchema,
  type SandboxSelectionCapabilities,
} from '@kilocode/worker-utils/sandbox-allocation';
import { canonicalGitLabCloneUrl } from '@kilocode/worker-utils/git-url';
import { getSandboxSelectionCapabilities } from '../sandbox-selection.js';
import { environmentActorAccess } from '../environment-build/access.js';
import { awsAccountAccess } from '../byoc/aws-account-access.js';
import {
  fetchAwsByocConnection,
  resolveAwsEc2ByocConfiguration,
} from '../byoc/aws-credential-resolver.js';
import { createAwsNetworkSecretWriter } from '../byoc/aws-network-secret-writer.js';
import { enrolledByocOwner } from '../byoc/owner.js';
import { requestContext } from '../request-context.js';
import type { HonoContext } from '../hono-context.js';
import type { Env } from '../types.js';
import type { V1Auth } from './auth.js';
import {
  agentSecretEncryptionForWrite,
  isTrpcNotFound,
  isUuid,
  mapConfigServiceFailure,
  uniqueViolation,
} from './config-support.js';
import { claimIdempotency, readIdempotencyKey, replayResponse } from './idempotency.js';
import {
  createEnvironmentBodySchema,
  createEnvironmentResponseSchema,
  environmentListResponseSchema,
  environmentResponseSchema,
  updateEnvironmentBodySchema,
  updateEnvironmentResponseSchema,
  type environmentRepositorySelectionSchema,
} from './config-schemas.js';
import {
  V1Failure,
  conflict,
  forbidden,
  invalid,
  notFound,
  parseBody,
  readJsonBody,
} from './errors.js';
import { environmentSecretPins } from './environment-secret-pins.js';
import { json, type V1Handler } from './http.js';

/** A create or update may carry 50 secrets of up to 8 KiB; JSON keeps it under this bound. */
export const ENVIRONMENT_BODY_BYTES = 1_024 * 1_024;

const DUPLICATE_ENVIRONMENT_MESSAGE = 'This repository already has an environment.';

type RepositorySelection = z.infer<typeof environmentRepositorySelectionSchema>;
type RepositoryPlatform = RepositorySelection['platform'];

export function environmentOwner(auth: V1Auth): EnvironmentOwner {
  return auth.principal.orgId === null
    ? { type: 'user', id: auth.principal.userId }
    : { type: 'organization', id: auth.principal.orgId };
}

function sameOwner(left: EnvironmentOwner, right: EnvironmentOwner): boolean {
  return left.type === right.type && left.id === right.id;
}

/** The environment must exist under the caller's exact owner; anything else is 404. */
export async function requireEnvironmentReference(
  env: Env,
  auth: V1Auth,
  environmentId: string
): Promise<EnvironmentReference> {
  if (!isUuid(environmentId)) throw notFound('No such environment');
  const reference = await readEnvironmentReference(getPgDb(env), environmentId);
  if (reference === null || !sameOwner(reference.owner, environmentOwner(auth))) {
    throw notFound('No such environment');
  }
  return reference;
}

/** Management access is a personal owner's own environment, or an organization owner or admin. */
export async function requireEnvironmentAccess(
  env: Env,
  auth: V1Auth,
  environmentId: string,
  required: 'read' | 'manage'
): Promise<EnvironmentReference> {
  if (!isUuid(environmentId)) throw notFound('No such environment');
  const owner = environmentOwner(auth);
  if (owner.type === 'user') {
    return await requireEnvironmentReference(env, auth, environmentId);
  }
  // The environment read and membership lookup are independent. Each client owns a max-1
  // pool, so giving each its own client keeps them concurrent.
  const [reference, access] = await Promise.all([
    readEnvironmentReference(getPgDb(env), environmentId),
    environmentActorAccess(getPgDb(env), owner, auth.principal.userId),
  ]);
  if (reference === null || !sameOwner(reference.owner, owner)) {
    throw notFound('No such environment');
  }
  if (access === 'none') throw notFound('No such environment');
  if (required === 'manage' && access !== 'manage') {
    throw forbidden(
      'insufficient_role',
      'Managing an environment requires an organization owner or admin'
    );
  }
  return reference;
}

async function requireManageForOwner(env: Env, auth: V1Auth): Promise<EnvironmentOwner> {
  const owner = environmentOwner(auth);
  const access = await environmentActorAccess(getPgDb(env), owner, auth.principal.userId);
  if (access !== 'manage') {
    throw forbidden(
      'insufficient_role',
      'Managing an environment requires an organization owner or admin'
    );
  }
  return owner;
}

async function gitLabInstanceUrl(db: WorkerDb, owner: EnvironmentOwner): Promise<string> {
  const ownership =
    owner.type === 'organization'
      ? eq(platform_integrations.owned_by_organization_id, owner.id)
      : eq(platform_integrations.owned_by_user_id, owner.id);
  const [integration] = await db
    .select({ metadata: platform_integrations.metadata })
    .from(platform_integrations)
    .where(and(eq(platform_integrations.platform, 'gitlab'), ownership))
    .limit(1);
  const metadata = integration?.metadata as { gitlab_instance_url?: unknown } | null | undefined;
  const url = metadata?.gitlab_instance_url;
  return typeof url === 'string' && url.trim() !== '' ? url : 'https://gitlab.com';
}

/** The clone URL a GitLab project path selects on its owner's instance. */
function gitLabCloneUrl(projectPath: string, instanceUrl: string): string {
  const baseUrl = instanceUrl.replace(/\/$/, '');
  const cleanPath = projectPath.replace(/^\/|\/$/g, '');
  return `${baseUrl}/${cleanPath}.git`;
}

async function repositoryEntry(
  selection: RepositorySelection,
  ownerGitLabInstanceUrl: () => Promise<string>
): Promise<EnvironmentRepositoryEntry> {
  switch (selection.platform) {
    case 'github':
      return { platform: 'github', repoFullName: selection.fullName };
    case 'gitlab': {
      const cloneUrl = canonicalGitLabCloneUrl(
        gitLabCloneUrl(selection.projectPath, await ownerGitLabInstanceUrl())
      );
      if (!cloneUrl) throw invalid('invalid_repository', 'Invalid GitLab project path');
      return {
        platform: 'gitlab',
        repoFullName: selection.projectPath,
        gitlabCloneUrl: cloneUrl,
      };
    }
    case 'bitbucket':
      return {
        platform: 'bitbucket',
        repoFullName: selection.fullName,
        bitbucketWorkspaceUuid: selection.workspaceUuid,
        bitbucketRepositoryUuid: selection.repositoryUuid,
      };
  }
}

async function repositoryEntries(
  db: WorkerDb,
  owner: EnvironmentOwner,
  selections: readonly RepositorySelection[]
): Promise<EnvironmentRepositoryEntry[]> {
  let instance: Promise<string> | undefined;
  const ownerGitLabInstanceUrl = () => (instance ??= gitLabInstanceUrl(db, owner));
  return await Promise.all(
    selections.map(selection => repositoryEntry(selection, ownerGitLabInstanceUrl))
  );
}

/** `getEnvironment` checks ownership and reports another owner's environment as missing. */
function mapEnvironmentReadFailure(error: unknown): never {
  if (isTrpcNotFound(error)) throw notFound('No such environment');
  mapConfigServiceFailure(error);
}

function referencePlatforms(reference: EnvironmentReference): RepositoryPlatform[] {
  if (reference.repositories !== undefined) {
    return reference.repositories.map(repository => repository.identity.platform);
  }
  return reference.repository === undefined ? [] : [reference.repository.platform];
}

/** An absent saved allocation defers the shared-sandbox check to the session. */
function assertMultiRepositoryAllocation(allocation: string | null | undefined): void {
  if (allocation === null || allocation === undefined) return;
  const parsed = sandboxAllocationSchema.safeParse(allocation);
  if (!parsed.success || !allocationSupportsMultiRepository(parsed.data)) {
    throw invalid(
      'invalid_allocation',
      'A multi-repository environment cannot run on the shared sandbox'
    );
  }
}

function allocationOfferedReason(
  capabilities: SandboxSelectionCapabilities,
  allocation: string
): string | undefined {
  if (!capabilities.enabled) return 'Sandbox selection is not enabled for this owner';
  const option = capabilities.options.find(
    item => getSandboxAllocation(item.allocation) === allocation
  );
  if (option === undefined) return 'This sandbox allocation is no longer offered';
  return option.unavailableReason;
}

/**
 * A newly chosen allocation must be one the owner is offered for every platform the environment
 * contains. An unchanged saved key may be stale, so only a new choice is checked here.
 */
async function assertEnvironmentAllocationOffered(
  env: Env,
  auth: V1Auth,
  platforms: readonly RepositoryPlatform[],
  allocation: string,
  ctx: Context<HonoContext>
): Promise<void> {
  if (!sandboxAllocationSchema.safeParse(allocation).success) {
    throw invalid('invalid_allocation', 'Unknown sandbox allocation');
  }
  if (platforms.length === 0) return;
  const capabilities = await getSandboxSelectionCapabilities(
    env,
    {
      userId: auth.principal.userId,
      ...(auth.principal.orgId === null ? {} : { orgId: auth.principal.orgId }),
    },
    { ctx: requestContext(ctx) }
  );
  const reason = allocationOfferedReason(capabilities, allocation);
  if (reason !== undefined) throw invalid('allocation_not_offered', reason);
}

/**
 * The owner's SSM writer for AWS-hosted network secrets. It stays lazy: an environment with no
 * network secrets never reads the BYOC connection, and one with them gets a truthful refusal
 * when the connection is not ready.
 */
function awsNetworkSecretStore(env: Env, owner: EnvironmentOwner): AwsNetworkSecretStore {
  let ready: Promise<{ writer: ReturnType<typeof createAwsNetworkSecretWriter> }> | undefined;
  async function createWriter() {
    const source =
      owner.type === 'organization' ? { organizationId: owner.id } : { userId: owner.id };
    // A ready connection alone is not entitlement: the owner must still be enrolled for AWS
    // compute, exactly as the Web writer requires.
    assertAwsNetworkSecretEnrollment(env, owner);
    const connection = await fetchAwsByocConnection(env, source).catch(() => null);
    if (connection === null || connection.setupStatus !== 'ready') {
      throw awsNotReady();
    }
    const configuration = await resolveAwsEc2ByocConfiguration(env, {
      ...source,
      credentialId: connection.credentialId,
    }).catch(() => null);
    if (configuration === null) throw awsNotReady();
    const access = await awsAccountAccess(env, configuration).catch(() => null);
    if (access === null) throw awsNotReady();
    return {
      writer: createAwsNetworkSecretWriter({
        credentials: access.credentials,
        region: configuration.region,
        installation: configuration.installation,
      }),
    };
  }
  const resolve = () => (ready ??= createWriter());
  const timeout = () => AbortSignal.timeout(30_000);
  return {
    async put(value: string, previous: AwsNetworkSecretRef | undefined) {
      const { writer } = await resolve();
      return await writer.put(value, previous, timeout());
    },
    async remove(parameters: readonly string[]) {
      const { writer } = await resolve();
      await writer.delete(parameters, timeout());
    },
  };
}

/**
 * The BYOC enrollment gate the Web writer applies. A tenant removed from AWS enrollment keeps
 * an existing connection row, but may not write new SSM secrets for it.
 */
export function assertAwsNetworkSecretEnrollment(
  env: Pick<Env, 'BYOC_AWS_IDS'>,
  owner: EnvironmentOwner
): void {
  const enrolled = enrolledByocOwner(
    env.BYOC_AWS_IDS,
    owner.type === 'organization' ? { orgId: owner.id } : { userId: owner.id }
  );
  if (enrolled === undefined) throw awsNotReady();
}

function awsNotReady(): V1Failure {
  return new V1Failure(
    409,
    'aws_compute_not_ready',
    'Network secrets for AWS compute require a ready AWS connection'
  );
}

type EnvironmentCreateBase = {
  owner: EnvironmentOwner;
  createdByUserId: string;
  name: string;
  plainVars?: Record<string, string>;
  secrets?: Record<string, string>;
  networkSecrets?: NetworkSecretInput[];
  commands?: string[];
  startCommands?: string[];
  sandboxAllocation?: string | null;
  egressMode?: EgressMode;
  egressAllowlist?: string[];
};

function v1Identity(
  base: EnvironmentCreateBase,
  entry: EnvironmentRepositoryEntry
): EnvironmentCreateInput {
  switch (entry.platform) {
    case 'github':
      return { ...base, platform: 'github', repoFullName: entry.repoFullName };
    case 'gitlab':
      return {
        ...base,
        platform: 'gitlab',
        repoFullName: entry.repoFullName,
        gitlabCloneUrl: entry.gitlabCloneUrl,
      };
    case 'bitbucket':
      return {
        ...base,
        platform: 'bitbucket',
        repoFullName: entry.repoFullName,
        bitbucketWorkspaceUuid: entry.bitbucketWorkspaceUuid,
        bitbucketRepositoryUuid: entry.bitbucketRepositoryUuid,
      };
  }
}

/**
 * The create/update/delete surface lifted from the Web app's environment router. Every write
 * runs the same transactional use case: the owner's organization row is locked, the
 * configuration revision advances once, and network-secret SSM writes settle around the
 * Postgres commit.
 */
export const environmentHandlers = {
  'GET /v1/environments': async (c, auth) => {
    const items = await listEnvironmentsForOwner(getPgDb(c.env), environmentOwner(auth)).catch(
      mapConfigServiceFailure
    );
    return json(environmentListResponseSchema.parse({ items }));
  },

  'POST /v1/environments': async (c, auth) => {
    const body = parseBody(
      createEnvironmentBodySchema,
      await readJsonBody(c.req.raw, ENVIRONMENT_BODY_BYTES)
    );
    if ((body.repository === undefined) === (body.repositories === undefined)) {
      throw invalid('invalid_repository', 'Provide either repository or repositories');
    }
    const owner = await requireManageForOwner(c.env, auth);
    const key = readIdempotencyKey(c.req.raw);
    if (key === null) {
      throw invalid(
        'idempotency_key_required',
        'An Idempotency-Key header is required to create an environment'
      );
    }
    const claim = await claimIdempotency(c.env, {
      userId: auth.principal.userId,
      orgId: auth.principal.orgId,
      operation: 'environments.create',
      key,
      intent: body,
      activeForMs: 2 * 60_000,
    });
    if (claim.kind === 'replay') {
      if (claim.status !== 201 || claim.resourceId === null) return replayResponse(claim);
      // A create replay must not advertise a resource that was deleted in between.
      const existing = await readEnvironmentReference(getPgDb(c.env), claim.resourceId);
      if (existing === null || !sameOwner(existing.owner, environmentOwner(auth))) {
        throw notFound('No such environment');
      }
      return replayResponse(claim, `/v1/environments/${claim.resourceId}`);
    }
    try {
      const database = getPgDb(c.env);
      if (!claim.isNew) {
        // A lost acknowledgement or takeover leaves the claimed id behind; only a claim that
        // admitted this request may have already created the row. A generated UUID cannot.
        const existing = await readEnvironmentReference(database, claim.resourceId);
        if (existing !== null && sameOwner(existing.owner, owner)) {
          const createdBody = { id: existing.environmentId };
          await claim.complete({
            status: 201,
            body: createdBody,
            resourceId: existing.environmentId,
          });
          return json(createdBody, 201, { location: `/v1/environments/${existing.environmentId}` });
        }
      }
      const selections = body.repositories ?? (body.repository ? [body.repository] : []);
      if (body.repositories !== undefined) {
        assertMultiRepositoryAllocation(body.sandboxAllocation);
      }
      const entries = await repositoryEntries(getPgDb(c.env), owner, selections);
      if (body.sandboxAllocation) {
        await assertEnvironmentAllocationOffered(
          c.env,
          auth,
          entries.map(entry => entry.platform),
          body.sandboxAllocation,
          c
        );
      }
      const base: EnvironmentCreateBase = {
        owner,
        createdByUserId: auth.principal.userId,
        name: body.name,
        plainVars: body.plainVars,
        secrets: body.secrets,
        networkSecrets: body.networkSecrets,
        commands: body.commands,
        startCommands: body.startCommands,
        sandboxAllocation: body.sandboxAllocation,
        egressMode: body.egressMode,
        egressAllowlist: body.egressAllowlist,
      };
      const input: EnvironmentCreateInput =
        body.repositories !== undefined
          ? { ...base, repositories: entries }
          : (() => {
              const entry = entries[0];
              if (entry === undefined) throw invalid('invalid_repository', 'Provide a repository');
              return v1Identity(base, entry);
            })();
      const writes = networkSecretWrites(awsNetworkSecretStore(c.env, owner), owner);
      const encryption = await agentSecretEncryptionForWrite(
        c.env,
        Object.keys(body.secrets ?? {}).length > 0 || (body.networkSecrets ?? []).length > 0
      );
      const settled = await writes
        .settle(database, () =>
          database.transaction(tx =>
            createEnvironment(tx, encryption, { ...input, id: claim.resourceId }, writes)
          )
        )
        .then(
          created => ({ kind: 'created' as const, created }),
          async (error: unknown) => {
            if (!uniqueViolation(error)) mapConfigServiceFailure(error);
            // The original attempt may have committed the claimed row after this takeover's
            // pre-insert existence check, so a unique violation can be our own create winning.
            const existing = await readEnvironmentReference(database, claim.resourceId);
            if (existing === null || !sameOwner(existing.owner, owner)) {
              throw conflict('environment_exists', DUPLICATE_ENVIRONMENT_MESSAGE);
            }
            return { kind: 'recovered' as const, existing };
          }
        );
      if (settled.kind === 'recovered') {
        const createdBody = { id: settled.existing.environmentId };
        await claim.complete({
          status: 201,
          body: createdBody,
          resourceId: settled.existing.environmentId,
        });
        return json(createdBody, 201, {
          location: `/v1/environments/${settled.existing.environmentId}`,
        });
      }
      const created = settled.created;
      await claim.complete({ status: 201, body: created, resourceId: created.id });
      return json(createEnvironmentResponseSchema.parse(created), 201, {
        location: `/v1/environments/${created.id}`,
      });
    } catch (error) {
      await claim.fail();
      throw error;
    }
  },

  'GET /v1/environments/:id': async (c, auth) => {
    const id = c.req.param('id') ?? '';
    if (!isUuid(id)) throw notFound('No such environment');
    const owner = environmentOwner(auth);
    let environment: Awaited<ReturnType<typeof getEnvironment>>;
    if (owner.type === 'organization') {
      // getEnvironment checks ownership itself, so membership runs alongside it.
      // Each client owns a max-1 pool, so sharing one would serialize the reads.
      const [accessResult, environmentResult] = await Promise.all([
        environmentActorAccess(
          getPgDb(c.env),
          { type: 'organization', id: owner.id },
          auth.principal.userId
        ).then(
          value => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error })
        ),
        getEnvironment(getPgDb(c.env), id, owner).then(
          value => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error })
        ),
      ]);
      if (!accessResult.ok) throw accessResult.error;
      if (accessResult.value === 'none') throw notFound('No such environment');
      if (!environmentResult.ok) mapEnvironmentReadFailure(environmentResult.error);
      environment = environmentResult.value;
    } else {
      environment = await getEnvironment(getPgDb(c.env), id, owner).catch(
        mapEnvironmentReadFailure
      );
    }
    if (environment.isDraft) throw notFound('No such environment');
    return json(environmentResponseSchema.parse(environment));
  },

  'PATCH /v1/environments/:id': async (c, auth) => {
    const id = c.req.param('id') ?? '';
    const reference = await requireEnvironmentAccess(c.env, auth, id, 'manage');
    const body = parseBody(
      updateEnvironmentBodySchema,
      await readJsonBody(c.req.raw, ENVIRONMENT_BODY_BYTES)
    );
    const owner = environmentOwner(auth);
    const database = getPgDb(c.env);
    const repositories =
      body.repositories === undefined
        ? undefined
        : await repositoryEntries(database, owner, body.repositories);
    const savedAllocation =
      body.repositories === undefined && body.sandboxAllocation === undefined
        ? undefined
        : await getEnvironmentAllocation(database, id, owner).catch(mapConfigServiceFailure);
    if (body.repositories !== undefined) {
      assertMultiRepositoryAllocation(
        body.sandboxAllocation === undefined ? savedAllocation : body.sandboxAllocation
      );
    }
    if (body.sandboxAllocation) {
      if (body.sandboxAllocation !== savedAllocation) {
        const platforms =
          repositories === undefined
            ? referencePlatforms(reference)
            : repositories.map(entry => entry.platform);
        await assertEnvironmentAllocationOffered(c.env, auth, platforms, body.sandboxAllocation, c);
      }
    }
    const input: EnvironmentUpdateInput = {
      owner,
      environmentId: id,
      name: body.name,
      repositories,
      plainVars: body.plainVars,
      secrets: body.secrets,
      networkSecrets: body.networkSecrets,
      commands: body.commands,
      startCommands: body.startCommands,
      sandboxAllocation: body.sandboxAllocation,
      egressMode: body.egressMode,
      egressAllowlist: body.egressAllowlist,
      requiredHosts: body.requiredHosts,
    };
    const writes = networkSecretWrites(
      awsNetworkSecretStore(c.env, owner),
      owner,
      environmentSecretPins(c.env, database, owner, id)
    );
    const encryption = await agentSecretEncryptionForWrite(
      c.env,
      (body.secrets ?? []).some(change => !('delete' in change)) ||
        (body.networkSecrets ?? []).some(change => !('delete' in change))
    );
    const result = await writes
      .settle(database, () =>
        database.transaction(tx => updateEnvironment(tx, encryption, input, writes))
      )
      .catch(mapConfigServiceFailure);
    return json(
      updateEnvironmentResponseSchema.parse({
        success: true,
        configurationRevision: result.configurationRevision,
      })
    );
  },

  'DELETE /v1/environments/:id': async (c, auth) => {
    const id = c.req.param('id') ?? '';
    // PostgreSQL matches a UUID regardless of case; the build coordinator is named by the
    // stored canonical id, the same one every build route uses.
    const reference = await requireEnvironmentAccess(c.env, auth, id, 'manage');
    const environmentId = reference.environmentId;
    const owner = environmentOwner(auth);
    const database = getPgDb(c.env);
    const writes = networkSecretWrites(
      awsNetworkSecretStore(c.env, owner),
      owner,
      environmentSecretPins(c.env, database, owner, environmentId)
    );
    await writes
      .settle(database, () => deleteEnvironment(database, id, owner, writes))
      .catch(mapConfigServiceFailure);
    // Prompt build cleanup. Best effort: the coordinator also notices the deletion on its own.
    try {
      await c.env.ENVIRONMENT_BUILD.getByName(environmentId).environmentDeleted({ environmentId });
    } catch {
      // Ignored; see above.
    }
    return json({ success: true });
  },
} satisfies Readonly<
  Record<
    | 'GET /v1/environments'
    | 'POST /v1/environments'
    | 'GET /v1/environments/:id'
    | 'PATCH /v1/environments/:id'
    | 'DELETE /v1/environments/:id',
    V1Handler
  >
>;
