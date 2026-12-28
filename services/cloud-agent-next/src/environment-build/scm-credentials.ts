import { z } from 'zod';
import { withTimeout } from '@kilocode/worker-utils';
import {
  ENVIRONMENT_LIMITS,
  bitbucketCloneUrl,
  type EnvironmentReferenceRepository,
} from '@kilocode/cloud-agent-profile';
import { isValidSandboxId } from '../sandbox-id.js';
import {
  EnvironmentMemberCredentialError,
  shareMemberAliases,
} from '../sandbox-control/session-credential-members.js';
import {
  canonicalRepositoryUrl,
  refreshScmCapability,
  type AdditionalScmRepository,
  type ScmGrant,
} from '../sandbox-control/session-credentials.js';
import {
  addContainedScmEntryIssues,
  containedScmAdditionalRepositorySchema,
  containedScmGrantFields,
  resolveContainedScmCredential,
} from '../sandbox-control/contained-scm-grant.js';
import { assertAwsScmRepositories } from '../scm-broker/aws-policy.js';
import { hasManagedScmCapability, managedScmHosts } from '../scm-broker/targets.js';
import { builderCredentialEnvironmentId } from '../network-secrets/builder-scope.js';
import { MANAGED_REPOSITORY_PROVIDERS } from '../shared/sandbox-provider.js';
import type { Env } from '../types.js';
import { BuildRepositoryUnsupportedError } from './builder-errors.js';

const buildScmShape = z
  .object({
    environmentId: z.uuid(),
    buildId: z.uuid(),
    allocationId: z.uuid(),
    /** The alias scope. Each provider has its own; see {@link hasProviderScope}. */
    sandboxId: z.string().min(1),
    userId: z.string().min(1),
    orgId: z.string().min(1).optional(),
    provider: z.enum(MANAGED_REPOSITORY_PROVIDERS),
    ...containedScmGrantFields,
    additionalRepositories: z.array(containedScmAdditionalRepositorySchema).optional(),
  })
  .strict();

/** The engine and immutable build allocation jointly identify broker authority. */
export function awsBuildOutboundContainerId(input: {
  provider: 'aws-ec2';
  environmentId: string;
  buildId: string;
  allocationId: string;
}): string {
  return `${input.provider}-environment-build:${input.environmentId}:${input.buildId}:${input.allocationId}`;
}

/**
 * An AWS builder presents its per-build sandbox id, and the stack proxy derives its outbound
 * identity from the allocation. A Cloudflare builder presents the environment scope; its container
 * id is checked against the trusted allocation when the grant is read.
 */
function hasProviderScope(grant: z.infer<typeof buildScmShape>): boolean {
  return grant.provider === 'aws-ec2'
    ? isValidSandboxId(grant.sandboxId) &&
        !grant.sandboxId.startsWith('dind-') &&
        grant.outboundContainerId === awsBuildOutboundContainerId({ ...grant, provider: 'aws-ec2' })
    : builderCredentialEnvironmentId(grant.sandboxId) === grant.environmentId;
}

/** Builder authority has no model credential or Session DO member. */
export const buildScmGrantSchema = buildScmShape.superRefine((grant, ctx) => {
  if (
    grant.expiresAt <= grant.preparedAt ||
    !hasManagedScmCapability(grant) ||
    !hasProviderScope(grant)
  ) {
    ctx.addIssue({ code: 'custom', message: 'Invalid build SCM authority' });
  }
  addContainedScmEntryIssues(grant, ctx, 'Invalid build repository authority');
});
export type BuildScmGrant = z.infer<typeof buildScmGrantSchema>;

/** The trusted build allocation and actor a persisted grant must belong to. */
export type BuildScmGrantIdentity = Pick<
  BuildScmGrant,
  | 'provider'
  | 'environmentId'
  | 'buildId'
  | 'allocationId'
  | 'sandboxId'
  | 'userId'
  | 'orgId'
  | 'outboundContainerId'
>;

/** Whether a persisted grant is bound to this build's allocation, actor, owner and outbound id. */
export function buildScmGrantMatchesIdentity(
  grant: BuildScmGrant,
  identity: BuildScmGrantIdentity
): boolean {
  return (
    grant.provider === identity.provider &&
    grant.environmentId === identity.environmentId &&
    grant.buildId === identity.buildId &&
    grant.allocationId === identity.allocationId &&
    grant.sandboxId === identity.sandboxId &&
    grant.userId === identity.userId &&
    grant.orgId === identity.orgId &&
    grant.outboundContainerId === identity.outboundContainerId
  );
}

/** The broker returns the canonical clone URL; an unusable one can never be issued. */
function managedGitLabUrl(cloneUrl: string): string {
  try {
    return canonicalRepositoryUrl(cloneUrl, true);
  } catch {
    throw new BuildRepositoryUnsupportedError();
  }
}

/** A builder repository always has a contained SCM capability, so it is never plain git. */
type BuildRepository = AdditionalScmRepository['repository'];

function repositoryFor(member: EnvironmentReferenceRepository): BuildRepository {
  const identity = member.identity;
  switch (identity.platform) {
    case 'github':
      return {
        type: 'github',
        repo: member.repoFullName,
        authentication: 'managed',
        accessPurpose: 'workflow',
        allowUserAuthorization: false,
      };
    case 'gitlab':
      return { type: 'gitlab', url: managedGitLabUrl(identity.cloneUrl) };
    case 'bitbucket':
      return {
        type: 'bitbucket',
        url: bitbucketCloneUrl(member.repoFullName),
        workspaceUuid: identity.workspaceUuid,
        repositoryUuid: identity.repositoryUuid,
      };
  }
}

type ScmEnv = Partial<Pick<Env, 'GIT_TOKEN_SERVICE'>>;

/** Broker issuance calls one build makes at the same time. */
const BROKER_ISSUE_CONCURRENCY = 8;
/**
 * The bound on one broker call, as for a workspace grant. A call that stalls fails the issuance,
 * so a later input request starts a new one; its late answer is ignored.
 */
const BROKER_CALL_MS = 30_000;

/** Runs at most `limit` calls at a time; a finished call hands its slot to the next waiting one. */
function limitConcurrency<A extends unknown[], R>(
  limit: number,
  run: (...args: A) => Promise<R>
): (...args: A) => Promise<R> {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async (...args) => {
    if (active < limit) active++;
    else await new Promise<void>(resolve => waiting.push(resolve));
    try {
      return await run(...args);
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}
type BuildOwner = Pick<
  BuildScmGrant,
  'environmentId' | 'buildId' | 'allocationId' | 'sandboxId' | 'userId' | 'orgId'
>;

/**
 * Issues every repository together. Every failure is reported, in environment order,
 * so the build's refusal can prefer a final failure over a retryable one.
 */
async function issueMembers(
  repositories: readonly BuildRepository[],
  members: readonly EnvironmentReferenceRepository[],
  issue: (repository: BuildRepository) => Promise<ScmGrant>
): Promise<AdditionalScmRepository[]> {
  const settled = await Promise.allSettled(repositories.map(repository => issue(repository)));
  const issued: AdditionalScmRepository[] = [];
  const failures: EnvironmentMemberCredentialError[] = [];
  settled.forEach((result, index) => {
    if (result.status === 'fulfilled')
      issued.push({ repository: repositories[index], scm: result.value });
    else
      failures.push(
        new EnvironmentMemberCredentialError(members[index].repoFullName, { cause: result.reason })
      );
  });
  if (failures.length)
    throw new AggregateError(failures, 'Environment repository credential is unavailable');
  return issued;
}

/** The caller persists the complete grant before delivering any aliases to the builder. */
export async function issueBuildScmGrant(input: {
  env: ScmEnv;
  provider: BuildScmGrant['provider'];
  owner: BuildOwner;
  /** The builder's outbound identity; the broker binds every capability to it. */
  outboundContainerId: string;
  members: readonly EnvironmentReferenceRepository[];
  now: number;
  deadlineAt: number;
  /** Checked as each broker call starts, so a build that stops starts no waiting call. */
  assertActive?: () => void;
}): Promise<BuildScmGrant> {
  if (!input.members.length) throw new Error('Invalid build repositories');
  if (input.members.length > ENVIRONMENT_LIMITS.MAX_REPOSITORIES)
    throw new BuildRepositoryUnsupportedError(
      `The environment has more than ${ENVIRONMENT_LIMITS.MAX_REPOSITORIES} repositories`
    );
  const repositories = input.members.map(repositoryFor);
  // The AWS stack proxy certificate covers the standard SCM hosts only.
  if (input.provider === 'aws-ec2') assertAwsScmRepositories(repositories);
  const { outboundContainerId } = input;
  const issue = limitConcurrency(BROKER_ISSUE_CONCURRENCY, async (repository: BuildRepository) => {
    input.assertActive?.();
    return withTimeout(
      refreshScmCapability(input.env, input.owner, repository, outboundContainerId, input.now),
      BROKER_CALL_MS,
      'The repository credential service did not answer in time'
    );
  });
  // Every repository is tried, the launch repository too, so the caller sees any final failure.
  const [launch, ...additional] = await issueMembers(repositories, input.members, issue);
  if (!launch) throw new Error('Missing build repository');
  const { repository, scm } = launch;
  const additionalRepositories = shareMemberAliases(scm, additional);
  const grant = buildScmGrantSchema.parse({
    ...input.owner,
    provider: input.provider,
    containmentEnabled: true,
    outboundContainerId,
    preparedAt: input.now,
    expiresAt: input.deadlineAt,
    repository,
    scm,
    ...(additionalRepositories.length ? { additionalRepositories } : {}),
  });
  if (managedScmHosts(grant).length === 0) throw new Error('Build SCM host is unavailable');
  return grant;
}

/** Select and renew with the same repository routing and issuance rules as interactive sessions. */
export async function resolveBuildScmCredential(input: {
  env: ScmEnv;
  grant: BuildScmGrant;
  credential: string;
  url: string;
  outboundContainerId: string;
  now?: number;
  /** The caller already validated `grant` against {@link buildScmGrantSchema}. */
  grantValidated?: boolean;
}): Promise<{ grant: BuildScmGrant; credential: string } | null> {
  return resolveContainedScmCredential({ ...input, schema: buildScmGrantSchema });
}
