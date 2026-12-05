import {
  AuditEventSchema,
  OCSF_API_ACTIVITY,
  OCSF_CLASS,
  type AuditEvent,
  type DbMigrationLeaseTarget,
  type LeaseGrant,
  type SecretName,
  type StsEnvironment,
  type WorkloadName,
} from '@kilocode/sts-contracts';
import type { PolicySnapshotEntry } from '../policy/load';
import type { KeyRevocation, KeyRingChange } from '../tokens/key-ring';
import type { GithubRun } from '../identity/verify';
import type {
  BundleDenial,
  DbMigrationLeaseDenial,
  DeployTokenDenial,
  GithubAppTokenDenial,
  LeaseDenial,
  MigrationAttestDenial,
  TokenDenial,
} from './denials';

/** Attributes hold at most 256 values; longer lists are cut and flagged. */
function attributeList(values: string[]): { values: string[]; truncated: boolean } {
  return { values: values.slice(0, 256), truncated: values.length > 256 };
}

/** A verified GitHub caller's workflow file, run id and attempt; nothing for any other caller. */
function runAttributes(run: GithubRun | null): Record<string, string> {
  if (run === null) return {};
  return {
    jobWorkflowRef: run.jobWorkflowRef,
    runId: run.runId,
    ...(run.runAttempt === undefined ? {} : { runAttempt: run.runAttempt }),
  };
}

export function stsSource(environment: StsEnvironment): string {
  return `kilo:sts:${environment}`;
}

export function bundleDeliveredEvent(input: {
  environment: StsEnvironment;
  workload: WorkloadName;
  etag: string;
  stale: boolean;
  secrets: {
    name: SecretName;
    version: number;
    source?: 'own' | 'shared';
    sharedTarget?: SecretName;
  }[];
  missing: SecretName[];
  /** The GitHub run a CI caller's verified token names; per-run claims appear on no refusal row. */
  run: GithubRun | null;
}): AuditEvent {
  return AuditEventSchema.parse({
    specversion: '1.0',
    id: crypto.randomUUID(),
    source: stsSource(input.environment),
    type: 'ai.kilo.sts.bundle.delivered',
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    data: {
      classUid: OCSF_CLASS.apiActivity,
      activityId: OCSF_API_ACTIVITY.read,
      outcome: 'success',
      actor: { kind: 'workload', id: input.workload },
      attributes: {
        workload: input.workload,
        environment: input.environment,
        etag: input.etag,
        stale: input.stale,
        secretCount: input.secrets.length,
        secrets: input.secrets.map(secret => `${secret.name}:${secret.version}`),
        missing: [...input.missing],
        sources: input.secrets.map(secret =>
          secret.sharedTarget === undefined
            ? (secret.source ?? 'unknown')
            : `ref:/shared/${secret.sharedTarget}`
        ),
        ...runAttributes(input.run),
      },
    },
  });
}

/**
 * `count` identical refused reads in the minute starting at `windowStart` (design 4.3: STS refuses
 * and audits any other read). `overflow` marks the row that counts denials past the per-minute
 * distinct limit; it carries no claims.
 */
export function bundleDeniedEvent(input: {
  environment: StsEnvironment;
  denial: BundleDenial;
  count: number;
  windowStart: string;
  overflow: boolean;
}): AuditEvent {
  const claims = Object.keys(input.denial.claims)
    .sort()
    .map(name => `${name}=${input.denial.claims[name]}`.slice(0, 256));
  return AuditEventSchema.parse({
    specversion: '1.0',
    id: crypto.randomUUID(),
    source: stsSource(input.environment),
    type: 'ai.kilo.sts.bundle.denied',
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    data: {
      classUid: OCSF_CLASS.apiActivity,
      activityId: OCSF_API_ACTIVITY.read,
      outcome: 'denied',
      outcomeDetail: input.denial.reason,
      actor: {
        kind: input.denial.channel === 'worker-binding' ? 'workload' : 'service',
        id: input.denial.actor,
      },
      attributes: {
        environment: input.environment,
        channel: input.denial.channel,
        reason: input.denial.reason,
        count: input.count,
        windowStart: input.windowStart,
        overflow: input.overflow,
        claims,
      },
    },
  });
}

/**
 * The manager returned a reference STS could not resolve. STS kept the last good copy of that one
 * secret (or none) and records the name and version only (design 4.2).
 */
export function managerReferenceRefusedEvent(input: {
  environment: StsEnvironment;
  path: string;
  name: string;
  version: number;
  keptLastGood: boolean;
}): AuditEvent {
  return AuditEventSchema.parse({
    specversion: '1.0',
    id: crypto.randomUUID(),
    source: stsSource(input.environment),
    type: 'ai.kilo.sts.manager.reference_refused',
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    data: {
      classUid: OCSF_CLASS.apiActivity,
      activityId: OCSF_API_ACTIVITY.read,
      outcome: 'failure',
      outcomeDetail: 'secret reference refused',
      actor: { kind: 'system', id: `sts:${input.environment}` },
      attributes: {
        environment: input.environment,
        path: input.path.slice(0, 512),
        secret: input.name.slice(0, 512),
        version: input.version,
        keptLastGood: input.keptLastGood,
      },
    },
  });
}

export function managerDuplicateValuesEvent(input: {
  environment: StsEnvironment;
  groups: string[][];
  resolvedReferences: string[];
}): AuditEvent {
  const members = input.groups.flatMap((group, index) => group.map(row => `${index + 1}:${row}`));
  const membersTruncated = members.length > 256 || members.some(row => row.length > 256);
  const referencesTruncated =
    input.resolvedReferences.length > 256 || input.resolvedReferences.some(row => row.length > 256);
  return AuditEventSchema.parse({
    specversion: '1.0',
    id: crypto.randomUUID(),
    source: stsSource(input.environment),
    type: 'ai.kilo.sts.manager.duplicate_values',
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    data: {
      classUid: OCSF_CLASS.apiActivity,
      activityId: OCSF_API_ACTIVITY.read,
      outcome: 'success',
      actor: { kind: 'system', id: `sts:${input.environment}` },
      attributes: {
        environment: input.environment,
        count: input.groups.length,
        duplicateGroups: members.slice(0, 256).map(row => row.slice(0, 256)),
        duplicateGroupsTruncated: membersTruncated,
        resolvedReferences: input.resolvedReferences.slice(0, 256).map(row => row.slice(0, 256)),
        resolvedReferencesTruncated: referencesTruncated,
      },
    },
  });
}

/**
 * `workload:<value>` for every value of one grant list, such as `o11y:O11Y_CF_AE_API_TOKEN`; a lease
 * grant carries its limits, `bouncer-watch:replica-read:9000:3600:2`, so a changed limit shows.
 */
function grantKeys(
  snapshot: PolicySnapshotEntry[],
  grant: 'secrets' | 'audiences' | 'scopes' | 'dynamic'
): Set<string> {
  return new Set(
    snapshot.flatMap(entry => (entry[grant] ?? []).map(value => `${entry.workload}:${value}`))
  );
}

/** What `current` adds to and removes from `previous`, cut to attribute size and flagged. */
function diff(
  previous: Set<string>,
  current: Set<string>
): { added: string[]; removed: string[]; truncated: boolean } {
  const added = attributeList([...current].filter(key => !previous.has(key)));
  const removed = attributeList([...previous].filter(key => !current.has(key)));
  return {
    added: added.values,
    removed: removed.values,
    truncated: added.truncated || removed.truncated,
  };
}

export function policyChangedEvent(input: {
  environment: StsEnvironment;
  policyHash: string;
  previousPolicyHash: string | null;
  previous: PolicySnapshotEntry[];
  current: PolicySnapshotEntry[];
  previousAliases: readonly string[] | null;
  currentAliases: readonly string[];
}): AuditEvent {
  const workloads = diff(
    new Set(input.previous.map(entry => entry.workload)),
    new Set(input.current.map(entry => entry.workload))
  );
  const secrets = diff(grantKeys(input.previous, 'secrets'), grantKeys(input.current, 'secrets'));
  const audiences = diff(
    grantKeys(input.previous, 'audiences'),
    grantKeys(input.current, 'audiences')
  );
  const scopes = diff(grantKeys(input.previous, 'scopes'), grantKeys(input.current, 'scopes'));
  const dynamic = diff(grantKeys(input.previous, 'dynamic'), grantKeys(input.current, 'dynamic'));
  const aliases = diff(new Set(input.previousAliases ?? []), new Set(input.currentAliases));
  const aliasesTruncated =
    aliases.truncated ||
    aliases.added.some(entry => entry.length > 256) ||
    aliases.removed.some(entry => entry.length > 256);

  return AuditEventSchema.parse({
    specversion: '1.0',
    id: crypto.randomUUID(),
    source: stsSource(input.environment),
    type: 'ai.kilo.sts.policy.changed',
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    data: {
      classUid: OCSF_CLASS.accountChange,
      activityId: OCSF_API_ACTIVITY.update,
      outcome: 'success',
      outcomeDetail: input.previousPolicyHash === null ? 'initial policy' : 'policy changed',
      actor: { kind: 'system', id: `sts:${input.environment}` },
      attributes: {
        environment: input.environment,
        policyHash: input.policyHash,
        previousPolicyHash: input.previousPolicyHash ?? 'none',
        addedWorkloads: workloads.added,
        removedWorkloads: workloads.removed,
        addedSecrets: secrets.added,
        removedSecrets: secrets.removed,
        addedAliases: aliases.added.map(entry => entry.slice(0, 256)),
        removedAliases: aliases.removed.map(entry => entry.slice(0, 256)),
        aliasesTruncated,
        aliasBaselineUnknown: input.previousAliases === null,
        addedAudiences: audiences.added,
        removedAudiences: audiences.removed,
        addedScopes: scopes.added,
        removedScopes: scopes.removed,
        addedDynamic: dynamic.added,
        removedDynamic: dynamic.removed,
        workloadsTruncated: workloads.truncated,
        secretsTruncated: secrets.truncated,
        audiencesTruncated: audiences.truncated,
        scopesTruncated: scopes.truncated,
        dynamicTruncated: dynamic.truncated,
      },
    },
  });
}

/**
 * One mint call: every token it signed, as parallel `jtis`, `audiences` and `scopes` lists (design
 * 5.3: one audit row per call listing each token's `jti`, scope and audience). Never the token.
 */
export function tokenIssuedEvent(input: {
  environment: StsEnvironment;
  workload: WorkloadName;
  /** How the caller proved its identity: `worker-binding` or the OIDC provider. */
  identity: string;
  kid: string;
  issuedAt: number;
  expiresAt: number;
  attestationCapped: boolean;
  tokens: { jti: string; audience: string; scope: string }[];
}): AuditEvent {
  return AuditEventSchema.parse({
    specversion: '1.0',
    id: crypto.randomUUID(),
    source: stsSource(input.environment),
    type: 'ai.kilo.sts.token.issued',
    time: new Date(input.issuedAt * 1000).toISOString(),
    datacontenttype: 'application/json',
    data: {
      classUid: OCSF_CLASS.apiActivity,
      activityId: OCSF_API_ACTIVITY.create,
      outcome: 'success',
      actor: { kind: 'workload', id: input.workload },
      attributes: {
        workload: input.workload,
        environment: input.environment,
        identity: input.identity,
        kid: input.kid,
        issuedAt: input.issuedAt,
        expiresAt: input.expiresAt,
        lifetimeSeconds: input.expiresAt - input.issuedAt,
        attestationCapped: input.attestationCapped,
        tokenCount: input.tokens.length,
        jtis: input.tokens.map(token => token.jti),
        audiences: input.tokens.map(token => token.audience),
        scopes: input.tokens.map(token => token.scope),
      },
    },
  });
}

/**
 * `count` identical refused token requests in the minute starting at `windowStart`. A refusal of the
 * whole call (an identity that verified but maps to no usable policy) names no audience or scope.
 */
export function tokenDeniedEvent(input: {
  environment: StsEnvironment;
  denial: TokenDenial;
  count: number;
  windowStart: string;
  overflow: boolean;
}): AuditEvent {
  const { denial } = input;
  const claims = Object.keys(denial.claims)
    .sort()
    .map(name => `${name}=${denial.claims[name]}`.slice(0, 256));
  return AuditEventSchema.parse({
    specversion: '1.0',
    id: crypto.randomUUID(),
    source: stsSource(input.environment),
    type: 'ai.kilo.sts.token.denied',
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    data: {
      classUid: OCSF_CLASS.apiActivity,
      activityId: OCSF_API_ACTIVITY.create,
      outcome: 'denied',
      outcomeDetail: denial.reason,
      actor: {
        kind: denial.channel === 'worker-binding' ? 'workload' : 'service',
        id: denial.actor,
      },
      attributes: {
        environment: input.environment,
        channel: denial.channel,
        reason: denial.reason,
        workload: denial.actor,
        ...(denial.audience === undefined ? {} : { audience: denial.audience }),
        ...(denial.scope === undefined ? {} : { scope: denial.scope }),
        count: input.count,
        windowStart: input.windowStart,
        overflow: input.overflow,
        claims,
      },
    },
  });
}

/**
 * A scheduled change to the token-signing key ring (design 5.7): the first key, the next key
 * published, the next key activated (the previous one retired), or a retired key unpublished.
 * API Activity, as for every token and secret operation (design 8.2); Account Change is for
 * policy and identity changes.
 */
export function tokenKeyRotatedEvent(input: {
  environment: StsEnvironment;
  change: KeyRingChange;
}): AuditEvent {
  const { change } = input;
  const detail: Record<string, string | number> = {};
  if (change.change === 'published')
    detail.activatesAt = new Date(change.activatesAt).toISOString();
  if (change.change === 'activated' && change.retiredKid !== null) {
    detail.retiredKid = change.retiredKid;
  }
  if (change.change === 'removed') detail.lastTokenExpiresAt = change.lastTokenExp;
  return AuditEventSchema.parse({
    specversion: '1.0',
    id: crypto.randomUUID(),
    source: stsSource(input.environment),
    type: 'ai.kilo.sts.token_key.rotated',
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    data: {
      classUid: OCSF_CLASS.apiActivity,
      activityId: change.change === 'removed' ? OCSF_API_ACTIVITY.delete : OCSF_API_ACTIVITY.update,
      outcome: 'success',
      outcomeDetail: change.change,
      actor: { kind: 'system', id: `sts:${input.environment}` },
      attributes: {
        environment: input.environment,
        change: change.change,
        kid: change.kid,
        ...detail,
      },
    },
  });
}

/**
 * A key left the ring in an emergency: it never signs again and leaves the key set. `cause` is
 * `listed` for a kid in `TOKEN_SIGNING_KIDS_REVOKED`, or `same_ring` for the `next` key of a shard
 * whose current key was listed (one storage leak exposes both). A dropped current or next key is
 * replaced by a freshly generated one at once.
 */
export function tokenKeyRevokedEvent(input: {
  environment: StsEnvironment;
  revocation: KeyRevocation;
}): AuditEvent {
  const { revocation } = input;
  return AuditEventSchema.parse({
    specversion: '1.0',
    id: crypto.randomUUID(),
    source: stsSource(input.environment),
    type: 'ai.kilo.sts.token_key.revoked',
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    data: {
      classUid: OCSF_CLASS.apiActivity,
      activityId: OCSF_API_ACTIVITY.delete,
      outcome: 'success',
      outcomeDetail: 'emergency removal',
      actor: { kind: 'system', id: `sts:${input.environment}` },
      attributes: {
        environment: input.environment,
        kid: revocation.kid,
        state: revocation.state,
        cause: revocation.cause,
        replacementKid: revocation.replacementKid ?? 'none',
      },
    },
  });
}

/** Who asked for a lease: the policy workload, how it proved itself, and a CI caller's run. */
export type LeaseAuditCaller = {
  workload: WorkloadName;
  /** `worker-binding`, or the OIDC provider. */
  identity: string;
  channel: 'worker-binding' | 'http';
  run: GithubRun | null;
};

/**
 * One lease STS handed to its caller (design 4.5): the grant, Infisical's lease id and expiry, and
 * the lifetime it asked for. Never the role's name or password.
 */
export function leaseCreatedEvent(input: {
  environment: StsEnvironment;
  caller: LeaseAuditCaller;
  grant: LeaseGrant;
  leaseId: string;
  ttlSeconds: number;
  /** The lifetime the caller asked for; null when it took the policy default. */
  requestedTtlSeconds: number | null;
  clamped: boolean;
  expiresAt: number;
}): AuditEvent {
  const { caller } = input;
  return AuditEventSchema.parse({
    specversion: '1.0',
    id: crypto.randomUUID(),
    source: stsSource(input.environment),
    type: 'ai.kilo.sts.lease.created',
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    data: {
      classUid: OCSF_CLASS.apiActivity,
      activityId: OCSF_API_ACTIVITY.create,
      outcome: 'success',
      actor: { kind: 'workload', id: caller.workload },
      attributes: {
        workload: caller.workload,
        environment: input.environment,
        identity: caller.identity,
        channel: caller.channel,
        grant: input.grant,
        leaseId: input.leaseId,
        ttlSeconds: input.ttlSeconds,
        ...(input.requestedTtlSeconds === null
          ? {}
          : { requestedTtlSeconds: input.requestedTtlSeconds }),
        clamped: input.clamped,
        expiresAt: new Date(input.expiresAt).toISOString(),
        ...runAttributes(caller.run),
      },
    },
  });
}

/**
 * Why a lease was revoked: its caller asked (`caller`), or STS revoked one it could not hand over
 * (`late`: the creation outlasted its budget; `expiry_mismatch`: Infisical's expiry is not the
 * lifetime asked for; `audit_failed`: the creation row could not be written).
 */
export type LeaseRevokeCause = 'caller' | 'late' | 'expiry_mismatch' | 'audit_failed';

/**
 * What the revocation at Infisical gave: `revoked`; `gone` (Infisical no longer had the lease: it
 * had expired and Infisical revoked it, or it was revoked before); `revoke_failed` (Infisical could
 * not be reached, refused, or answered that its revocation statement failed; the lease object
 * retries, past the lease's expiry, and a later row records success); `unconfirmed` (no attempt
 * succeeded within a day of the lease's expiry: the object stopped trying, and a person must end
 * the role's sessions).
 */
export type LeaseRevocationResult = 'revoked' | 'gone' | 'revoke_failed' | 'unconfirmed';

/**
 * Set on a `gone` that followed a recorded `revoke_failed`: Infisical deletes such a lease only once
 * a revocation succeeded, but a forced delete at Infisical looks the same, so the row says so.
 */
export type LeaseRevocationDetail = 'gone_after_failure';

export function leaseRevokedEvent(input: {
  environment: StsEnvironment;
  caller: LeaseAuditCaller;
  grant: LeaseGrant;
  leaseId: string;
  cause: LeaseRevokeCause;
  result: LeaseRevocationResult;
  detail?: LeaseRevocationDetail;
}): AuditEvent {
  const { caller } = input;
  const failed = input.result === 'revoke_failed' || input.result === 'unconfirmed';
  return AuditEventSchema.parse({
    specversion: '1.0',
    id: crypto.randomUUID(),
    source: stsSource(input.environment),
    type: 'ai.kilo.sts.lease.revoked',
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    data: {
      classUid: OCSF_CLASS.apiActivity,
      activityId: OCSF_API_ACTIVITY.delete,
      outcome: failed ? 'failure' : 'success',
      outcomeDetail: failed ? input.result : input.cause,
      actor:
        input.cause === 'caller'
          ? { kind: 'workload', id: caller.workload }
          : { kind: 'system', id: `sts:${input.environment}` },
      attributes: {
        workload: caller.workload,
        environment: input.environment,
        identity: caller.identity,
        channel: caller.channel,
        grant: input.grant,
        leaseId: input.leaseId,
        cause: input.cause,
        result: input.result,
        ...(input.detail === undefined ? {} : { detail: input.detail }),
        ...runAttributes(caller.run),
      },
    },
  });
}

/**
 * One sweep of one replica that changed something (README "Replica sessions"): `ended` sessions of
 * lease roles that are gone, blocked or past `VALID UNTIL` (written when it ended at least one, or
 * when it is the first sweep to succeed after failures), or `failed` (the first failure of a
 * streak, and the one that is logged as an error). `replica` is the Hyperdrive binding name; no
 * row carries a role name, a host or a credential.
 */
export type ReplicaSweepResult =
  | { result: 'ended'; sessions: number; afterFailures: number }
  | { result: 'failed'; consecutiveFailures: number; detail: string };

export function leaseReplicaSweptEvent(input: {
  environment: StsEnvironment;
  replica: string;
  sweep: ReplicaSweepResult;
}): AuditEvent {
  const { sweep } = input;
  return AuditEventSchema.parse({
    specversion: '1.0',
    id: crypto.randomUUID(),
    source: stsSource(input.environment),
    type: 'ai.kilo.sts.lease.replica_swept',
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    data: {
      classUid: OCSF_CLASS.apiActivity,
      activityId: OCSF_API_ACTIVITY.delete,
      outcome: sweep.result === 'ended' ? 'success' : 'failure',
      outcomeDetail: sweep.result,
      actor: { kind: 'system', id: `sts:${input.environment}` },
      attributes: {
        environment: input.environment,
        replica: input.replica,
        result: sweep.result,
        ...(sweep.result === 'ended'
          ? { sessions: sweep.sessions, afterFailures: sweep.afterFailures }
          : { consecutiveFailures: sweep.consecutiveFailures, detail: sweep.detail.slice(0, 200) }),
      },
    },
  });
}

/** `count` identical refused lease or revoke requests in the minute starting at `windowStart`. */
export function leaseDeniedEvent(input: {
  environment: StsEnvironment;
  denial: LeaseDenial;
  count: number;
  windowStart: string;
  overflow: boolean;
}): AuditEvent {
  const { denial } = input;
  const claims = Object.keys(denial.claims)
    .sort()
    .map(name => `${name}=${denial.claims[name]}`.slice(0, 256));
  return AuditEventSchema.parse({
    specversion: '1.0',
    id: crypto.randomUUID(),
    source: stsSource(input.environment),
    type: 'ai.kilo.sts.lease.denied',
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    data: {
      classUid: OCSF_CLASS.apiActivity,
      activityId:
        denial.leaseId === undefined ? OCSF_API_ACTIVITY.create : OCSF_API_ACTIVITY.delete,
      outcome: 'denied',
      outcomeDetail: denial.reason,
      actor: {
        kind: denial.channel === 'worker-binding' ? 'workload' : 'service',
        id: denial.actor,
      },
      attributes: {
        environment: input.environment,
        channel: denial.channel,
        reason: denial.reason,
        workload: denial.actor,
        ...(denial.grant === undefined ? {} : { grant: denial.grant }),
        ...(denial.leaseId === undefined ? {} : { leaseId: denial.leaseId }),
        count: input.count,
        windowStart: input.windowStart,
        overflow: input.overflow,
        claims,
      },
    },
  });
}

/**
 * `count` identical refused migration run attestations in the minute starting at `windowStart`
 * (README "Migration run attestation"). STS writes no row for an attestation it gave.
 */
export function migrationAttestDeniedEvent(input: {
  environment: StsEnvironment;
  denial: MigrationAttestDenial;
  count: number;
  windowStart: string;
  overflow: boolean;
}): AuditEvent {
  const { denial } = input;
  const claims = Object.keys(denial.claims)
    .sort()
    .map(name => `${name}=${denial.claims[name]}`.slice(0, 256));
  return AuditEventSchema.parse({
    specversion: '1.0',
    id: crypto.randomUUID(),
    source: stsSource(input.environment),
    type: 'ai.kilo.sts.migration_attest.denied',
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    data: {
      classUid: OCSF_CLASS.apiActivity,
      activityId: OCSF_API_ACTIVITY.read,
      outcome: 'denied',
      outcomeDetail: denial.reason,
      actor: {
        kind: denial.reason === 'caller_not_allowed' ? 'workload' : 'service',
        id: denial.actor,
      },
      attributes: {
        environment: input.environment,
        channel: denial.channel,
        reason: denial.reason,
        count: input.count,
        windowStart: input.windowStart,
        overflow: input.overflow,
        claims,
      },
    },
  });
}

/** Who asked for a Cloudflare deploy token: a verified GitHub job of a policy workload. */
export type DeployTokenAuditCaller = LeaseAuditCaller & { run: GithubRun };

/**
 * One Cloudflare deploy token STS handed to its caller (design 4.4: every mint audited): the
 * permission set and its groups, the token's id, name and expiry, and the job's run. Never the
 * token value or the minting credential. `intendedScripts` repeats the policy's list for review;
 * Cloudflare does not limit the token to them.
 */
export function deployTokenMintedEvent(input: {
  environment: StsEnvironment;
  caller: DeployTokenAuditCaller;
  permissionSet: string;
  tokenId: string;
  tokenName: string;
  ttlSeconds: number;
  expiresAt: number;
  permissionGroups: string[];
  zones: string[];
  intendedScripts: string[];
}): AuditEvent {
  const { caller } = input;
  return AuditEventSchema.parse({
    specversion: '1.0',
    id: crypto.randomUUID(),
    source: stsSource(input.environment),
    type: 'ai.kilo.sts.deploy_token.minted',
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    data: {
      classUid: OCSF_CLASS.apiActivity,
      activityId: OCSF_API_ACTIVITY.create,
      outcome: 'success',
      actor: { kind: 'workload', id: caller.workload },
      attributes: {
        workload: caller.workload,
        environment: input.environment,
        identity: caller.identity,
        channel: caller.channel,
        provider: 'cloudflare',
        permissionSet: input.permissionSet,
        tokenId: input.tokenId,
        tokenName: input.tokenName,
        ttlSeconds: input.ttlSeconds,
        expiresAt: new Date(input.expiresAt).toISOString(),
        permissionGroups: [...input.permissionGroups],
        zones: [...input.zones],
        intendedScripts: [...input.intendedScripts],
        ...runAttributes(caller.run),
      },
    },
  });
}

/**
 * Why STS deletes a deploy token: its caller asked (`caller`); it expired (`expired`, the reaper);
 * or STS could not hand it over (`late`: the creation outlasted its budget; `expiry_mismatch`:
 * Cloudflare's expiry is not the one asked for or later than it; `grant_mismatch`: the answer
 * names the token but cannot be read otherwise, or the policies Cloudflare returns are unreadable
 * or differ from the ones sent in effect, groups or resources, a group's name is not the one the
 * policy declares for its id, or a group administers tokens or members; `audit_failed`: the mint
 * row could not be written).
 */
export type DeployTokenDeleteCause =
  | 'caller'
  | 'expired'
  | 'late'
  | 'expiry_mismatch'
  | 'grant_mismatch'
  | 'audit_failed';

/**
 * What the deletion at Cloudflare gave: `deleted`; `gone` (Cloudflare no longer had it); or
 * `delete_failed` (Cloudflare could not be reached or refused, and the object retries until it
 * succeeds; a later row records the success).
 */
export type DeployTokenDeletionResult = 'deleted' | 'gone' | 'delete_failed';

/** A deletion of a token STS handed over or tried to: the caller's revoke, or a failed hand-over. */
export function deployTokenRevokedEvent(input: {
  environment: StsEnvironment;
  caller: DeployTokenAuditCaller;
  permissionSet: string;
  tokenId: string;
  cause: Exclude<DeployTokenDeleteCause, 'expired'>;
  result: DeployTokenDeletionResult;
}): AuditEvent {
  const { caller } = input;
  const failed = input.result === 'delete_failed';
  return AuditEventSchema.parse({
    specversion: '1.0',
    id: crypto.randomUUID(),
    source: stsSource(input.environment),
    type: 'ai.kilo.sts.deploy_token.revoked',
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    data: {
      classUid: OCSF_CLASS.apiActivity,
      activityId: OCSF_API_ACTIVITY.delete,
      outcome: failed ? 'failure' : 'success',
      outcomeDetail: failed ? 'delete_failed' : input.cause,
      actor:
        input.cause === 'caller'
          ? { kind: 'workload', id: caller.workload }
          : { kind: 'system', id: `sts:${input.environment}` },
      attributes: {
        workload: caller.workload,
        environment: input.environment,
        identity: caller.identity,
        channel: caller.channel,
        provider: 'cloudflare',
        permissionSet: input.permissionSet,
        tokenId: input.tokenId,
        cause: input.cause,
        result: input.result,
        ...runAttributes(caller.run),
      },
    },
  });
}

/**
 * The reaper deleted an expired token, so the account's 500-token cap never fills: one STS holds a
 * row for (`source: ledger`, with its workload and run), or one named for this environment that
 * STS holds no row for, found by the sweep of the account's token list (`source: sweep`: a creation
 * whose answer was lost).
 */
export function deployTokenReapedEvent(input: {
  environment: StsEnvironment;
  source: 'ledger' | 'sweep';
  caller: DeployTokenAuditCaller | null;
  permissionSet: string | null;
  tokenId: string;
  tokenName: string | null;
  expiresAt: number | null;
  result: DeployTokenDeletionResult;
}): AuditEvent {
  const { caller } = input;
  const failed = input.result === 'delete_failed';
  return AuditEventSchema.parse({
    specversion: '1.0',
    id: crypto.randomUUID(),
    source: stsSource(input.environment),
    type: 'ai.kilo.sts.deploy_token.reaped',
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    data: {
      classUid: OCSF_CLASS.apiActivity,
      activityId: OCSF_API_ACTIVITY.delete,
      outcome: failed ? 'failure' : 'success',
      outcomeDetail: failed ? 'delete_failed' : 'expired',
      actor: { kind: 'system', id: `sts:${input.environment}` },
      attributes: {
        environment: input.environment,
        provider: 'cloudflare',
        source: input.source,
        tokenId: input.tokenId,
        result: input.result,
        ...(caller === null ? {} : { workload: caller.workload }),
        ...(input.permissionSet === null ? {} : { permissionSet: input.permissionSet }),
        ...(input.tokenName === null ? {} : { tokenName: input.tokenName.slice(0, 512) }),
        ...(input.expiresAt === null ? {} : { expiresAt: new Date(input.expiresAt).toISOString() }),
        ...(caller === null ? {} : runAttributes(caller.run)),
      },
    },
  });
}

/**
 * A creation that handed nothing over and may have made a token, or that Cloudflare refused:
 * `unknown` (a timeout, a 5xx, an unreadable answer, or an object that stopped while the creation
 * ran; the sweep deletes such a token once it expired) or `refused` (a 4xx: Cloudflare made none).
 * It names the token Cloudflare would carry, never a value.
 */
export function deployTokenMintFailedEvent(input: {
  environment: StsEnvironment;
  caller: DeployTokenAuditCaller;
  permissionSet: string;
  slot: number;
  tokenName: string;
  outcome: 'unknown' | 'refused';
  httpStatus: number | null;
}): AuditEvent {
  const { caller } = input;
  return AuditEventSchema.parse({
    specversion: '1.0',
    id: crypto.randomUUID(),
    source: stsSource(input.environment),
    type: 'ai.kilo.sts.deploy_token.mint_failed',
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    data: {
      classUid: OCSF_CLASS.apiActivity,
      activityId: OCSF_API_ACTIVITY.create,
      outcome: 'failure',
      outcomeDetail: input.outcome,
      actor: { kind: 'workload', id: caller.workload },
      attributes: {
        workload: caller.workload,
        environment: input.environment,
        identity: caller.identity,
        channel: caller.channel,
        provider: 'cloudflare',
        permissionSet: input.permissionSet,
        outcome: input.outcome,
        slot: input.slot,
        tokenName: input.tokenName.slice(0, 512),
        ...(input.httpStatus === null ? {} : { httpStatus: input.httpStatus }),
        ...runAttributes(caller.run),
      },
    },
  });
}

/**
 * The window check (design Q65): a Worker script of the account changed while one or more
 * handed-over deploy tokens were live, and none of those tokens' `intendedScripts` names it. A
 * deploy token can change any Worker of the account, so this may be a misused token, or a change
 * by someone else in that window. `unexpectedInCheck` is the number of such scripts in this check;
 * at most `DEPLOY_TOKEN_UNEXPECTED_SCRIPT_EVENTS_PER_CHECK` rows are written per check.
 */
export function deployTokenUnexpectedScriptEvent(input: {
  environment: StsEnvironment;
  script: string;
  modifiedAt: number;
  tokenIds: string[];
  workloads: string[];
  runIds: string[];
  intendedScripts: string[];
  unexpectedInCheck: number;
}): AuditEvent {
  return AuditEventSchema.parse({
    specversion: '1.0',
    id: crypto.randomUUID(),
    source: stsSource(input.environment),
    type: 'ai.kilo.sts.deploy_token.unexpected_script',
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    data: {
      classUid: OCSF_CLASS.apiActivity,
      activityId: OCSF_API_ACTIVITY.other,
      outcome: 'failure',
      outcomeDetail: 'unexpected_script',
      actor: { kind: 'system', id: `sts:${input.environment}` },
      attributes: {
        environment: input.environment,
        provider: 'cloudflare',
        script: input.script.slice(0, 256),
        modifiedAt: new Date(input.modifiedAt).toISOString(),
        tokenIds: input.tokenIds.slice(0, 256),
        workloads: input.workloads.slice(0, 256),
        runIds: input.runIds.slice(0, 256),
        intendedScripts: input.intendedScripts.slice(0, 256),
        unexpectedInCheck: input.unexpectedInCheck,
      },
    },
  });
}

/**
 * The window check (design Q65): a Workers route of a zone the deploy tokens could write was added
 * or changed since the previous list of that zone (`firstListOfZone`: there was none, so every
 * route counts) and points at a script that none of the tokens live since then intends. A route
 * list carries no time, so the tokens named are every token with that zone live since the
 * previous list; it may also be a change by someone else. At most
 * `DEPLOY_TOKEN_UNEXPECTED_ROUTE_EVENTS_PER_CHECK` rows per check, each with the total.
 */
export function deployTokenUnexpectedRouteEvent(input: {
  environment: StsEnvironment;
  zone: string;
  routeId: string;
  pattern: string;
  script: string;
  previousScript: string | null;
  firstListOfZone: boolean;
  tokenIds: string[];
  workloads: string[];
  runIds: string[];
  intendedScripts: string[];
  unexpectedInCheck: number;
}): AuditEvent {
  return AuditEventSchema.parse({
    specversion: '1.0',
    id: crypto.randomUUID(),
    source: stsSource(input.environment),
    type: 'ai.kilo.sts.deploy_token.unexpected_route',
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    data: {
      classUid: OCSF_CLASS.apiActivity,
      activityId: OCSF_API_ACTIVITY.other,
      outcome: 'failure',
      outcomeDetail: 'unexpected_route',
      actor: { kind: 'system', id: `sts:${input.environment}` },
      attributes: {
        environment: input.environment,
        provider: 'cloudflare',
        zone: input.zone.slice(0, 64),
        routeId: input.routeId.slice(0, 64),
        pattern: input.pattern.slice(0, 512),
        script: input.script.slice(0, 256),
        ...(input.previousScript === null
          ? {}
          : { previousScript: input.previousScript.slice(0, 256) }),
        firstListOfZone: input.firstListOfZone,
        tokenIds: input.tokenIds.slice(0, 256),
        workloads: input.workloads.slice(0, 256),
        runIds: input.runIds.slice(0, 256),
        intendedScripts: input.intendedScripts.slice(0, 256),
        unexpectedInCheck: input.unexpectedInCheck,
      },
    },
  });
}

/**
 * The window check of one handed-over token failed `attempts` times (Cloudflare refused or failed
 * the lists, or the rows could not be written): it gives up, so the scripts and routes changed
 * while that token was live are not compared. `reason` is the last failure, status codes only.
 */
export function deployTokenScriptCheckFailedEvent(input: {
  environment: StsEnvironment;
  caller: DeployTokenAuditCaller;
  permissionSet: string;
  tokenId: string;
  attempts: number;
  reason: string;
}): AuditEvent {
  const { caller } = input;
  return AuditEventSchema.parse({
    specversion: '1.0',
    id: crypto.randomUUID(),
    source: stsSource(input.environment),
    type: 'ai.kilo.sts.deploy_token.script_check_failed',
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    data: {
      classUid: OCSF_CLASS.apiActivity,
      activityId: OCSF_API_ACTIVITY.other,
      outcome: 'failure',
      outcomeDetail: 'script_check_failed',
      actor: { kind: 'system', id: `sts:${input.environment}` },
      attributes: {
        workload: caller.workload,
        environment: input.environment,
        provider: 'cloudflare',
        permissionSet: input.permissionSet,
        tokenId: input.tokenId,
        attempts: input.attempts,
        reason: input.reason.slice(0, 256),
        ...runAttributes(caller.run),
      },
    },
  });
}

/** Who asked for a GitHub App installation token: a verified GitHub job of a policy workload. */
export type GithubAppTokenAuditCaller = LeaseAuditCaller & { run: GithubRun };

/**
 * One GitHub App installation token STS handed to its caller: the installation, the exact
 * repositories and permissions the token carries, and its expiry. Never the token value, the App
 * JWT or the App private key.
 */
export function githubAppTokenMintedEvent(input: {
  environment: StsEnvironment;
  caller: GithubAppTokenAuditCaller;
  installation: string;
  repositories: string[];
  permissions: Record<string, string>;
  expiresAt: number;
}): AuditEvent {
  const { caller } = input;
  return AuditEventSchema.parse({
    specversion: '1.0',
    id: crypto.randomUUID(),
    source: stsSource(input.environment),
    type: 'ai.kilo.sts.github_app_token.minted',
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    data: {
      classUid: OCSF_CLASS.apiActivity,
      activityId: OCSF_API_ACTIVITY.create,
      outcome: 'success',
      actor: { kind: 'workload', id: caller.workload },
      attributes: {
        workload: caller.workload,
        environment: input.environment,
        identity: caller.identity,
        channel: caller.channel,
        provider: 'github-app',
        installation: input.installation,
        repositories: [...input.repositories],
        permissions: Object.entries(input.permissions)
          .map(([name, level]) => `${name}:${level}`)
          .sort(),
        expiresAt: new Date(input.expiresAt).toISOString(),
        ...runAttributes(caller.run),
      },
    },
  });
}

/**
 * A mint that returned no token: GitHub refused the request (`refused`; `httpStatus` says how) or
 * its answer could not be verified against what was asked (`invalid_response`, `problem`). The
 * token, if one exists, is never handed over.
 */
export function githubAppTokenMintFailedEvent(input: {
  environment: StsEnvironment;
  caller: GithubAppTokenAuditCaller;
  installation: string;
  outcome: 'refused' | 'invalid_response' | 'late';
  httpStatus: number | null;
  problem: string | null;
}): AuditEvent {
  const { caller } = input;
  return AuditEventSchema.parse({
    specversion: '1.0',
    id: crypto.randomUUID(),
    source: stsSource(input.environment),
    type: 'ai.kilo.sts.github_app_token.mint_failed',
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    data: {
      classUid: OCSF_CLASS.apiActivity,
      activityId: OCSF_API_ACTIVITY.create,
      outcome: 'failure',
      outcomeDetail: input.outcome,
      actor: { kind: 'workload', id: caller.workload },
      attributes: {
        workload: caller.workload,
        environment: input.environment,
        identity: caller.identity,
        channel: caller.channel,
        provider: 'github-app',
        installation: input.installation,
        outcome: input.outcome,
        ...(input.httpStatus === null ? {} : { httpStatus: input.httpStatus }),
        ...(input.problem === null ? {} : { problem: input.problem.slice(0, 256) }),
        ...runAttributes(caller.run),
      },
    },
  });
}

/** `count` identical refused GitHub App token requests in the minute starting at `windowStart`. */
export function githubAppTokenDeniedEvent(input: {
  environment: StsEnvironment;
  denial: GithubAppTokenDenial;
  count: number;
  windowStart: string;
  overflow: boolean;
}): AuditEvent {
  const { denial } = input;
  const claims = Object.keys(denial.claims)
    .sort()
    .map(name => `${name}=${denial.claims[name]}`.slice(0, 256));
  return AuditEventSchema.parse({
    specversion: '1.0',
    id: crypto.randomUUID(),
    source: stsSource(input.environment),
    type: 'ai.kilo.sts.github_app_token.denied',
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    data: {
      classUid: OCSF_CLASS.apiActivity,
      activityId: OCSF_API_ACTIVITY.create,
      outcome: 'denied',
      outcomeDetail: denial.reason,
      actor: { kind: 'service', id: denial.actor },
      attributes: {
        environment: input.environment,
        channel: denial.channel,
        reason: denial.reason,
        workload: denial.actor,
        provider: 'github-app',
        count: input.count,
        windowStart: input.windowStart,
        overflow: input.overflow,
        claims,
      },
    },
  });
}

/** `count` identical refused deploy-token or revoke requests in the minute starting at `windowStart`. */
export function deployTokenDeniedEvent(input: {
  environment: StsEnvironment;
  denial: DeployTokenDenial;
  count: number;
  windowStart: string;
  overflow: boolean;
}): AuditEvent {
  const { denial } = input;
  const claims = Object.keys(denial.claims)
    .sort()
    .map(name => `${name}=${denial.claims[name]}`.slice(0, 256));
  return AuditEventSchema.parse({
    specversion: '1.0',
    id: crypto.randomUUID(),
    source: stsSource(input.environment),
    type: 'ai.kilo.sts.deploy_token.denied',
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    data: {
      classUid: OCSF_CLASS.apiActivity,
      activityId:
        denial.tokenId === undefined ? OCSF_API_ACTIVITY.create : OCSF_API_ACTIVITY.delete,
      outcome: 'denied',
      outcomeDetail: denial.reason,
      actor: { kind: 'service', id: denial.actor },
      attributes: {
        environment: input.environment,
        channel: denial.channel,
        reason: denial.reason,
        workload: denial.actor,
        provider: 'cloudflare',
        ...(denial.tokenId === undefined ? {} : { tokenId: denial.tokenId }),
        count: input.count,
        windowStart: input.windowStart,
        overflow: input.overflow,
        claims,
      },
    },
  });
}

/** Who asked for a CI DB migration lease: a verified GitHub job of a policy workload. */
export type DbMigrationLeaseAuditCaller = LeaseAuditCaller & { run: GithubRun };

/** Why STS drops a CI DB migration login. */
export type DbMigrationLeaseDropCause = 'caller' | 'expired' | 'late' | 'audit_failed';

/** Outcome of dropping a CI DB migration login. */
export type DbMigrationLeaseDropResult = 'dropped' | 'gone' | 'drop_failed' | 'unconfirmed';

/**
 * One CI DB migration login STS handed to its caller: target, lease id, role name, lifetime and
 * expiry. Never the password, SCRAM verifier, or connection URL.
 */
export function dbMigrationLeaseIssuedEvent(input: {
  environment: StsEnvironment;
  caller: DbMigrationLeaseAuditCaller;
  target: DbMigrationLeaseTarget;
  leaseId: string;
  roleName: string;
  ttlSeconds: number;
  expiresAt: number;
}): AuditEvent {
  const { caller } = input;
  return AuditEventSchema.parse({
    specversion: '1.0',
    id: crypto.randomUUID(),
    source: stsSource(input.environment),
    type: 'ai.kilo.sts.db_migration_lease.issued',
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    data: {
      classUid: OCSF_CLASS.apiActivity,
      activityId: OCSF_API_ACTIVITY.create,
      outcome: 'success',
      actor: { kind: 'workload', id: caller.workload },
      attributes: {
        workload: caller.workload,
        environment: input.environment,
        identity: caller.identity,
        channel: caller.channel,
        provider: 'postgres',
        target: input.target,
        leaseId: input.leaseId,
        roleName: input.roleName,
        ttlSeconds: input.ttlSeconds,
        expiresAt: new Date(input.expiresAt).toISOString(),
        ...runAttributes(caller.run),
      },
    },
  });
}

/** A CI DB migration lease creation that handed nothing over. Never logs passwords or URLs. */
export function dbMigrationLeaseIssueFailedEvent(input: {
  environment: StsEnvironment;
  caller: DbMigrationLeaseAuditCaller;
  target: DbMigrationLeaseTarget;
  leaseId: string;
  roleName: string;
  outcome: 'auth_failed' | 'refused' | 'unavailable' | 'late';
  detail: string;
}): AuditEvent {
  const { caller } = input;
  return AuditEventSchema.parse({
    specversion: '1.0',
    id: crypto.randomUUID(),
    source: stsSource(input.environment),
    type: 'ai.kilo.sts.db_migration_lease.issue_failed',
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    data: {
      classUid: OCSF_CLASS.apiActivity,
      activityId: OCSF_API_ACTIVITY.create,
      outcome: 'failure',
      outcomeDetail: input.outcome,
      actor: { kind: 'workload', id: caller.workload },
      attributes: {
        workload: caller.workload,
        environment: input.environment,
        identity: caller.identity,
        channel: caller.channel,
        provider: 'postgres',
        target: input.target,
        leaseId: input.leaseId,
        roleName: input.roleName,
        outcome: input.outcome,
        detail: input.detail.slice(0, 256),
        ...runAttributes(caller.run),
      },
    },
  });
}

/**
 * Drop of a CI DB migration login (caller revoke, expiry alarm, or aborted hand-over).
 */
export function dbMigrationLeaseDroppedEvent(input: {
  environment: StsEnvironment;
  caller: DbMigrationLeaseAuditCaller;
  target: DbMigrationLeaseTarget;
  leaseId: string;
  roleName: string;
  cause: DbMigrationLeaseDropCause;
  result: DbMigrationLeaseDropResult;
}): AuditEvent {
  const { caller } = input;
  const failed = input.result === 'drop_failed' || input.result === 'unconfirmed';
  return AuditEventSchema.parse({
    specversion: '1.0',
    id: crypto.randomUUID(),
    source: stsSource(input.environment),
    type: 'ai.kilo.sts.db_migration_lease.dropped',
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    data: {
      classUid: OCSF_CLASS.apiActivity,
      activityId: OCSF_API_ACTIVITY.delete,
      outcome: failed ? 'failure' : 'success',
      outcomeDetail: failed ? input.result : input.cause,
      actor:
        input.cause === 'caller'
          ? { kind: 'workload', id: caller.workload }
          : { kind: 'system', id: `sts:${input.environment}` },
      attributes: {
        workload: caller.workload,
        environment: input.environment,
        identity: caller.identity,
        channel: caller.channel,
        provider: 'postgres',
        target: input.target,
        leaseId: input.leaseId,
        roleName: input.roleName,
        cause: input.cause,
        result: input.result,
        ...runAttributes(caller.run),
      },
    },
  });
}

/** `count` identical refused DB migration lease or revoke requests in the minute window. */
export function dbMigrationLeaseDeniedEvent(input: {
  environment: StsEnvironment;
  denial: DbMigrationLeaseDenial;
  count: number;
  windowStart: string;
  overflow: boolean;
}): AuditEvent {
  const { denial } = input;
  const claims = Object.keys(denial.claims)
    .sort()
    .map(name => `${name}=${denial.claims[name]}`.slice(0, 256));
  return AuditEventSchema.parse({
    specversion: '1.0',
    id: crypto.randomUUID(),
    source: stsSource(input.environment),
    type: 'ai.kilo.sts.db_migration_lease.denied',
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    data: {
      classUid: OCSF_CLASS.apiActivity,
      activityId:
        denial.leaseId === undefined ? OCSF_API_ACTIVITY.create : OCSF_API_ACTIVITY.delete,
      outcome: 'denied',
      outcomeDetail: denial.reason,
      actor: { kind: 'service', id: denial.actor },
      attributes: {
        environment: input.environment,
        channel: denial.channel,
        reason: denial.reason,
        workload: denial.actor,
        provider: 'postgres',
        ...(denial.target === undefined ? {} : { target: denial.target }),
        ...(denial.leaseId === undefined ? {} : { leaseId: denial.leaseId }),
        count: input.count,
        windowStart: input.windowStart,
        overflow: input.overflow,
        claims,
      },
    },
  });
}
