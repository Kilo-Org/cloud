import {
  AuditEventSchema,
  OCSF_API_ACTIVITY,
  OCSF_CLASS,
  auditProducerStreamPrefix,
  stsSource,
  type AuditEvent,
  type DbMigrationLeaseTarget,
  type SecretName,
  type StsEnvironment,
  type WorkloadName,
} from '@kilocode/sts-contracts';
import type { PolicySnapshotEntry } from '../policy/schema';
import type { BuildAttribution } from '../env';
import { formatSharedRefSource, UNKNOWN_SECRET_SOURCE, type SecretSource } from '../types';
import type { KeyRevocation, KeyRingChange } from '../tokens/key-ring';
import type { GithubRun } from '../identity/verify';
import type { GithubAppTokenCaller, GithubHttpCaller } from '../dos/common';
import {
  denialOperation,
  withDenialKind,
  type BundleDenial,
  type DbMigrationLeaseDenial,
  type Denial,
  type DenialByKind,
  type DenialKind,
  type DeployTokenDenial,
  type GithubAppTokenDenial,
  type TokenDenial,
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

export { stsSource };

/** The audit event type of one delivered bundle, shared by producers and delete-gate queries. */
export const BUNDLE_DELIVERED_EVENT_TYPE = 'ai.kilo.sts.bundle.delivered';

/** The canonical `sts:<environment>:bundle:` prefix shared by bundle stream names and delete-gate queries. */
export function bundleAuditStreamPrefix(environment: StsEnvironment): string {
  return `${auditProducerStreamPrefix('sts', environment)}bundle:`;
}

/** The canonical audit stream name of one workload's bundle deliveries. */
export function bundleAuditStream(environment: StsEnvironment, workload: string): string {
  return `${bundleAuditStreamPrefix(environment)}${workload}`;
}

/** The audit `sources[i]` entry for one delivered secret's provenance. */
export function bundleDeliveredSource(secret: {
  source?: SecretSource;
  sharedTarget?: SecretName;
}): string {
  return secret.sharedTarget === undefined
    ? (secret.source ?? UNKNOWN_SECRET_SOURCE)
    : formatSharedRefSource(secret.sharedTarget);
}

const validatedAuditEvents = new WeakSet<AuditEvent>();

export function isValidatedAuditEvent(event: AuditEvent): boolean {
  return validatedAuditEvents.has(event);
}

/** One CloudEvents 1.0 envelope around an OCSF payload; `time` overrides the append time. */
function stsEvent(
  environment: StsEnvironment,
  type: string,
  data: AuditEvent['data'],
  time = new Date()
): AuditEvent {
  const event = AuditEventSchema.parse({
    specversion: '1.0',
    id: crypto.randomUUID(),
    source: stsSource(environment),
    type,
    time: time.toISOString(),
    datacontenttype: 'application/json',
    data,
  });
  validatedAuditEvents.add(event);
  return event;
}

/** One secret as a delivery audit row names it: name and version, never the value. */
export type BundleDeliveredSecret = {
  name: SecretName;
  version: number;
  source?: SecretSource;
  sharedTarget?: SecretName;
};

/** The encoded `bundle.delivered` secret attributes, shared by the event and its key projection. */
export type BundleDeliveredSecretAttributes = {
  readonly secretCount: number;
  readonly secrets: readonly string[];
  readonly sources: readonly string[];
};

/** Pre-encodes delivered secrets once into the audit attributes `bundle.delivered` carries. */
export function encodeBundleDeliveredSecretAttributes(
  secrets: readonly BundleDeliveredSecret[]
): BundleDeliveredSecretAttributes {
  return Object.freeze({
    secretCount: secrets.length,
    secrets: Object.freeze(secrets.map(secret => `${secret.name}:${secret.version}`)),
    sources: Object.freeze(secrets.map(bundleDeliveredSource)),
  });
}

const bundleDeliveredSecretAttributesByEvent = new WeakMap<
  AuditEvent,
  BundleDeliveredSecretAttributes
>();

/** The encoded secret attributes a `bundle.delivered` event was built from, when produced here. */
export function bundleDeliveredSecretAttributesOf(
  event: AuditEvent
): BundleDeliveredSecretAttributes | undefined {
  return bundleDeliveredSecretAttributesByEvent.get(event);
}

export type BundleDeliveredEventInput = {
  environment: StsEnvironment;
  workload: WorkloadName;
  etag: string;
  stale: boolean;
  missing: SecretName[];
  /** The GitHub run a CI caller's verified token names; per-run claims appear on no refusal row. */
  run: GithubRun | null;
} & (
  | {
      /** Attributes pre-encoded once by `encodeBundleDeliveredSecretAttributes`. */
      encodedSecrets: BundleDeliveredSecretAttributes;
    }
  | {
      secrets: readonly BundleDeliveredSecret[];
    }
);

export function bundleDeliveredEvent(input: BundleDeliveredEventInput): AuditEvent {
  const encodedSecrets =
    'encodedSecrets' in input
      ? input.encodedSecrets
      : encodeBundleDeliveredSecretAttributes(input.secrets);
  const event = stsEvent(input.environment, BUNDLE_DELIVERED_EVENT_TYPE, {
    classUid: OCSF_CLASS.apiActivity,
    activityId: OCSF_API_ACTIVITY.read,
    outcome: 'success',
    actor: { kind: 'workload', id: input.workload },
    attributes: {
      workload: input.workload,
      environment: input.environment,
      etag: input.etag,
      stale: input.stale,
      secretCount: encodedSecrets.secretCount,
      secrets: [...encodedSecrets.secrets],
      missing: [...input.missing],
      sources: [...encodedSecrets.sources],
      ...runAttributes(input.run),
    },
  });
  bundleDeliveredSecretAttributesByEvent.set(event, encodedSecrets);
  return event;
}

/** The denials STS merges per minute, by the row kind `DenialDO` writes. */
type DenialWindow = {
  environment: StsEnvironment;
  count: number;
  windowStart: string;
  overflow: boolean;
};

/** What one denied-event type adds beyond the attributes every denial row carries. */
type DeniedKind<D extends Denial> = {
  type: string;
  activityId: (denial: D) => number;
  actorKind: (denial: D) => 'workload' | 'service';
  attributes: (denial: D) => AuditEvent['data']['attributes'];
};

const DENIED_KINDS = {
  bundle: {
    type: 'ai.kilo.sts.bundle.denied',
    activityId: () => OCSF_API_ACTIVITY.read,
    actorKind: (denial: BundleDenial) =>
      denial.channel === 'worker-binding' ? 'workload' : 'service',
    attributes: () => ({}),
  },
  token: {
    type: 'ai.kilo.sts.token.denied',
    activityId: () => OCSF_API_ACTIVITY.create,
    actorKind: (denial: TokenDenial) =>
      denial.channel === 'worker-binding' ? 'workload' : 'service',
    attributes: (denial: TokenDenial) => {
      const attributes: AuditEvent['data']['attributes'] = { workload: denial.actor };
      if (denial.audience !== undefined) attributes.audience = denial.audience;
      if (denial.scope !== undefined) attributes.scope = denial.scope;
      return attributes;
    },
  },
  deploy_token: {
    type: 'ai.kilo.sts.deploy_token.denied',
    activityId: (denial: DeployTokenDenial) =>
      denialOperation(denial) === 'revoke' ? OCSF_API_ACTIVITY.delete : OCSF_API_ACTIVITY.create,
    actorKind: () => 'service',
    attributes: (denial: DeployTokenDenial) => {
      const attributes: AuditEvent['data']['attributes'] = {
        workload: denial.actor,
        provider: 'cloudflare',
      };
      if (denial.tokenId !== undefined) attributes.tokenId = denial.tokenId;
      return attributes;
    },
  },
  github_app_token: {
    type: 'ai.kilo.sts.github_app_token.denied',
    activityId: () => OCSF_API_ACTIVITY.create,
    actorKind: () => 'service',
    attributes: (denial: GithubAppTokenDenial) => ({
      workload: denial.actor,
      provider: 'github-app',
    }),
  },
  db_migration_lease: {
    type: 'ai.kilo.sts.db_migration_lease.denied',
    activityId: (denial: DbMigrationLeaseDenial) =>
      denialOperation(denial) === 'revoke' ? OCSF_API_ACTIVITY.delete : OCSF_API_ACTIVITY.create,
    actorKind: () => 'service',
    attributes: (denial: DbMigrationLeaseDenial) => {
      const attributes: AuditEvent['data']['attributes'] = {
        workload: denial.actor,
        provider: 'postgres',
      };
      if (denial.target !== undefined) attributes.target = denial.target;
      if (denial.leaseId !== undefined) attributes.leaseId = denial.leaseId;
      return attributes;
    },
  },
} satisfies { [K in DenialKind]: DeniedKind<DenialByKind[K]> };

function denialClaims(denial: Denial): string[] {
  return Object.keys(denial.claims)
    .sort()
    .map(name => `${name}=${denial.claims[name]}`.slice(0, 256));
}

function deniedFor<D extends Denial>(
  kind: DeniedKind<D>,
  window: DenialWindow,
  denial: D
): AuditEvent {
  return stsEvent(window.environment, kind.type, {
    classUid: OCSF_CLASS.apiActivity,
    activityId: kind.activityId(denial),
    outcome: 'denied',
    outcomeDetail: denial.reason,
    actor: { kind: kind.actorKind(denial), id: denial.actor },
    attributes: {
      environment: window.environment,
      channel: denial.channel,
      reason: denial.reason,
      ...kind.attributes(denial),
      count: window.count,
      windowStart: window.windowStart,
      overflow: window.overflow,
      claims: denialClaims(denial),
    },
  });
}

/**
 * `count` identical denials in the minute starting at `windowStart` (design 4.3: STS refuses and
 * audits any other read). `overflow` counts unknown workloads and denials past the per-minute
 * distinct limit; it carries no claims. One table entry per denial kind supplies its event type,
 * activity, actor kind and extra attributes, so every refusal audits through one shape.
 */
export function deniedEvent(window: DenialWindow, denial: Denial): AuditEvent {
  return withDenialKind<AuditEvent>(denial, {
    bundle: value => deniedFor(DENIED_KINDS.bundle, window, value),
    token: value => deniedFor(DENIED_KINDS.token, window, value),
    deploy_token: value => deniedFor(DENIED_KINDS.deploy_token, window, value),
    github_app_token: value => deniedFor(DENIED_KINDS.github_app_token, window, value),
    db_migration_lease: value => deniedFor(DENIED_KINDS.db_migration_lease, window, value),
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
  return stsEvent(input.environment, 'ai.kilo.sts.manager.reference_refused', {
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
  return stsEvent(input.environment, 'ai.kilo.sts.manager.duplicate_values', {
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
  });
}

/**
 * `workload:<value>` for every value of one grant list, such as `o11y:O11Y_CF_AE_API_TOKEN`; a
 * deploy-token grant carries its limits, so a changed limit shows.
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
  /** The Worker version and deploy tag that recomputed the policy, when the platform names them. */
  attribution?: BuildAttribution;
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
  const dynamicTruncated =
    dynamic.truncated ||
    dynamic.added.some(entry => entry.length > 256) ||
    dynamic.removed.some(entry => entry.length > 256);
  const aliases = diff(new Set(input.previousAliases ?? []), new Set(input.currentAliases));
  const aliasesTruncated =
    aliases.truncated ||
    aliases.added.some(entry => entry.length > 256) ||
    aliases.removed.some(entry => entry.length > 256);

  return stsEvent(input.environment, 'ai.kilo.sts.policy.changed', {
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
      addedDynamic: dynamic.added.map(entry => entry.slice(0, 256)),
      removedDynamic: dynamic.removed.map(entry => entry.slice(0, 256)),
      workloadsTruncated: workloads.truncated,
      secretsTruncated: secrets.truncated,
      audiencesTruncated: audiences.truncated,
      scopesTruncated: scopes.truncated,
      dynamicTruncated,
      attributionSource: input.attribution?.attributionSource ?? 'unspecified',
      ...(input.attribution?.scriptVersionId === undefined
        ? {}
        : { scriptVersionId: input.attribution.scriptVersionId }),
      ...(input.attribution?.gitSha === undefined ? {} : { gitSha: input.attribution.gitSha }),
      ...(input.attribution?.buildTag === undefined
        ? {}
        : { buildTag: input.attribution.buildTag }),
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
  return stsEvent(
    input.environment,
    'ai.kilo.sts.token.issued',
    {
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
    new Date(input.issuedAt * 1000)
  );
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
  return stsEvent(input.environment, 'ai.kilo.sts.token_key.rotated', {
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
  });
}

/**
 * A key left the ring in an emergency: it never signs again and leaves the key set. `cause` is
 * `listed` for a kid in `TOKEN_SIGNING_KIDS_REVOKED`, or `same_ring` for a key whose lifetime
 * overlaps a listed key's. A dropped current or next key is
 * replaced by a freshly generated one at once.
 */
export function tokenKeyRevokedEvent(input: {
  environment: StsEnvironment;
  revocation: KeyRevocation;
}): AuditEvent {
  const { revocation } = input;
  return stsEvent(input.environment, 'ai.kilo.sts.token_key.revoked', {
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
  });
}

/** Who asked for a Cloudflare deploy token: a verified GitHub job of a policy workload. */
export type DeployTokenAuditCaller = GithubHttpCaller;

/**
 * One Cloudflare deploy token STS handed to its caller (design 4.4: every mint audited): the
 * permission set and its groups, the token's id, name and expiry, and the job's run. Never the
 * token value or the minting credential. `intendedScripts` repeats the policy's list for review;
 * `script` names the one Worker a per-Worker scoped mint pinned the token to.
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
  script?: string;
}): AuditEvent {
  const { caller } = input;
  return stsEvent(input.environment, 'ai.kilo.sts.deploy_token.minted', {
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
      ...(input.script === undefined ? {} : { script: input.script }),
      ...runAttributes(caller.run),
    },
  });
}

/**
 * Why STS deletes a deploy token: its caller asked (`caller`); it expired (`expired`, the reaper);
 * its workload's compiled grant was withdrawn or narrowed (`grant_withdrawn`: the live token's
 * grant is gone, its permission set, identity or policy fingerprint no longer matches, or it
 * violates a reserved script tag); or STS could not hand it over (`late`: the creation outlasted
 * its budget; `expiry_mismatch`: Cloudflare's expiry is not the one asked for or later than it;
 * `grant_mismatch`: the answer names the token but cannot be read otherwise, or the policies
 * Cloudflare returns are unreadable or differ from the ones sent in effect, groups or resources, a
 * group's name is not the one the policy declares for its id, or a group administers tokens or
 * members; `audit_failed`: the mint row could not be written).
 */
export type DeployTokenDeleteCause =
  | 'caller'
  | 'expired'
  | 'late'
  | 'expiry_mismatch'
  | 'grant_mismatch'
  | 'grant_withdrawn'
  | 'audit_failed';

/**
 * What the deletion at Cloudflare gave: `deleted`; `gone` (Cloudflare no longer had it); or
 * `delete_failed` (Cloudflare could not be reached or refused, and the object retries until it
 * succeeds; a later row records the success).
 */
export type DeployTokenDeletionResult = 'deleted' | 'gone' | 'delete_failed';

/**
 * A deletion of a token STS handed over or tried to: the caller's revoke, an active token whose
 * workload's grant was withdrawn or narrowed (`grant_withdrawn`), or a failed hand-over.
 */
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
  return stsEvent(input.environment, 'ai.kilo.sts.deploy_token.revoked', {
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
  return stsEvent(input.environment, 'ai.kilo.sts.deploy_token.reaped', {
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
  return stsEvent(input.environment, 'ai.kilo.sts.deploy_token.mint_failed', {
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
  });
}

/**
 * The window check (design Q65): a Worker script of the account changed while one or more
 * handed-over deploy tokens were live, and none of those tokens' `intendedScripts` names it. Also
 * emitted for a script in the previous complete account list that is gone from the current
 * complete list and that no token live since that list intends; a deletion carries no Cloudflare
 * time, so `modifiedAt` is the check time. A deploy token can change any Worker of the account, so
 * this may be a misused token, or a change by someone else in that window. `unexpectedInCheck` is
 * the number of such scripts in this check; at most
 * `DEPLOY_TOKEN_UNEXPECTED_SCRIPT_EVENTS_PER_CHECK` rows are written per check.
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
  return stsEvent(input.environment, 'ai.kilo.sts.deploy_token.unexpected_script', {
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
  /** Null for a removed route or one disabled to run no Worker; `removed` tells them apart. */
  script: string | null;
  removed?: boolean;
  previousScript: string | null;
  firstListOfZone: boolean;
  tokenIds: string[];
  workloads: string[];
  runIds: string[];
  intendedScripts: string[];
  unexpectedInCheck: number;
}): AuditEvent {
  return stsEvent(input.environment, 'ai.kilo.sts.deploy_token.unexpected_route', {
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
      ...(input.script === null
        ? { removed: input.removed === true }
        : { script: input.script.slice(0, 256) }),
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
  });
}

/**
 * A Workers Custom Domain added, repointed or removed since the previous list, while no token
 * live since then intended its Worker. A removed domain has no `service`, only `previousService`.
 */
export function deployTokenUnexpectedDomainEvent(input: {
  environment: StsEnvironment;
  hostname: string;
  service: string | null;
  previousService: string | null;
  firstListOfDomains: boolean;
  tokenIds: string[];
  workloads: string[];
  runIds: string[];
  intendedScripts: string[];
  unexpectedInCheck: number;
}): AuditEvent {
  return stsEvent(input.environment, 'ai.kilo.sts.deploy_token.unexpected_domain', {
    classUid: OCSF_CLASS.apiActivity,
    activityId: OCSF_API_ACTIVITY.other,
    outcome: 'failure',
    outcomeDetail: 'unexpected_domain',
    actor: { kind: 'system', id: `sts:${input.environment}` },
    attributes: {
      environment: input.environment,
      provider: 'cloudflare',
      hostname: input.hostname.slice(0, 256),
      ...(input.service === null ? { removed: true } : { service: input.service.slice(0, 256) }),
      ...(input.previousService === null
        ? {}
        : { previousService: input.previousService.slice(0, 256) }),
      firstListOfDomains: input.firstListOfDomains,
      tokenIds: input.tokenIds.slice(0, 256),
      workloads: input.workloads.slice(0, 256),
      runIds: input.runIds.slice(0, 256),
      intendedScripts: input.intendedScripts.slice(0, 256),
      unexpectedInCheck: input.unexpectedInCheck,
    },
  });
}

/**
 * The window check of one handed-over token failed `attempts` times (Cloudflare refused or failed
 * the lists, the rows could not be written, or evidence kept changing while paging): it gives up,
 * so the scripts, routes and Workers Custom Domains changed while that token was live are not
 * compared. The check covers scripts, zone routes and Custom Domains; a failed Custom Domains list
 * only warns and skips that comparison, but a failure of the domain audit or its paging fails the
 * check. `reason` is the last failure detail string, truncated to 256 characters (a credential or
 * provider detail, dropped unreadable script count, evidence paging instability, or `audit append
 * failed: <errorName>`), not only status codes.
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
  return stsEvent(input.environment, 'ai.kilo.sts.deploy_token.script_check_failed', {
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
  });
}

/**
 * Who asked for a GitHub App installation token: a verified GitHub job, or a runless Vercel or GCP
 * workload.
 */
export type GithubAppTokenAuditCaller = GithubAppTokenCaller;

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
  return stsEvent(input.environment, 'ai.kilo.sts.github_app_token.minted', {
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
  });
}

/**
 * A mint that returned no token: GitHub refused the request (`refused`; `httpStatus` says how);
 * its answer could not be verified against what was asked (`invalid_response`, `problem`); or STS
 * created a token it must not hand over (`late`: created after the mint budget, its budget expired
 * after the minted audit row, or revocation material could not be persisted; `problem` names the
 * case). STS attempts to revoke a live token first, and the token, if one exists, is never handed
 * over.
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
  return stsEvent(input.environment, 'ai.kilo.sts.github_app_token.mint_failed', {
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
  });
}

/** Who asked for a CI DB migration lease: a verified GitHub job of a policy workload. */
export type DbMigrationLeaseAuditCaller = GithubHttpCaller;

/** Why STS drops a CI DB migration login. */
export const DB_MIGRATION_LEASE_DROP_CAUSES = [
  'caller',
  'expired',
  'late',
  'audit_failed',
  'grant_withdrawn',
] as const;
export type DbMigrationLeaseDropCause = (typeof DB_MIGRATION_LEASE_DROP_CAUSES)[number];

/** Outcomes where Postgres confirmed the login is gone and only the audit row may remain. */
export const DB_MIGRATION_LEASE_CONFIRMED_DROP_RESULTS = ['dropped', 'gone'] as const;

/** Outcome of dropping a CI DB migration login. */
export const DB_MIGRATION_LEASE_DROP_RESULTS = [
  ...DB_MIGRATION_LEASE_CONFIRMED_DROP_RESULTS,
  'drop_failed',
  'unconfirmed',
] as const;
export type DbMigrationLeaseDropResult = (typeof DB_MIGRATION_LEASE_DROP_RESULTS)[number];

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
  /** Operator-script leases only; never for a DDL-capable migration lease. */
  statementTimeoutMs?: number;
}): AuditEvent {
  const { caller } = input;
  return stsEvent(input.environment, 'ai.kilo.sts.db_migration_lease.issued', {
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
      ...(input.statementTimeoutMs === undefined
        ? {}
        : { statementTimeoutMs: input.statementTimeoutMs }),
      ...runAttributes(caller.run),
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
  errorClass?: string;
  sqlState?: string;
  errno?: string;
}): AuditEvent {
  const { caller } = input;
  return stsEvent(input.environment, 'ai.kilo.sts.db_migration_lease.issue_failed', {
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
      ...(input.errorClass === undefined ? {} : { errorClass: input.errorClass.slice(0, 64) }),
      ...(input.sqlState === undefined ? {} : { sqlState: input.sqlState }),
      ...(input.errno === undefined ? {} : { errno: input.errno.slice(0, 32) }),
      ...runAttributes(caller.run),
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
  return stsEvent(input.environment, 'ai.kilo.sts.db_migration_lease.dropped', {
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
  });
}

/** Every secret-CRUD action with its Worker gate and OCSF activity classification. */
export const SECRET_CRUD_AUDIT_ACTION_META = {
  request_created: { workerGate: null, activity: 'create' },
  approved: { workerGate: null, activity: 'other' },
  rejected: { workerGate: null, activity: 'other' },
  slot_opened: { workerGate: null, activity: 'other' },
  production_write_claimed: { workerGate: null, activity: 'other' },
  production_delete_claimed: { workerGate: null, activity: 'other' },
  production_delete_claim_released: { workerGate: null, activity: 'other' },
  executed: { workerGate: null, activity: 'other' },
  failed: { workerGate: null, activity: 'other' },
  expired: { workerGate: null, activity: 'other' },
  dev_read: { workerGate: 'dev_read', activity: 'read' },
  dev_export: { workerGate: 'dev_read', activity: 'read' },
  dev_write: { workerGate: 'dev_staff', activity: 'update' },
  dev_delete: { workerGate: 'dev_staff', activity: 'delete' },
  dev_write_attempted: { workerGate: 'dev_staff', activity: 'update' },
  dev_write_failed: { workerGate: 'dev_staff', activity: 'update' },
  dev_delete_attempted: { workerGate: 'dev_staff', activity: 'delete' },
  dev_delete_failed: { workerGate: 'dev_staff', activity: 'delete' },
  dev_list: { workerGate: 'dev_read', activity: 'read' },
  metadata_listed: { workerGate: 'staff', activity: 'read' },
  requests_listed: { workerGate: 'staff', activity: 'read' },
  denied: { workerGate: 'staff', activity: 'other' },
} as const satisfies Record<
  string,
  {
    workerGate: 'dev_read' | 'dev_staff' | 'staff' | null;
    activity: keyof typeof OCSF_API_ACTIVITY;
  }
>;
export type SecretCrudAuditAction = keyof typeof SECRET_CRUD_AUDIT_ACTION_META;
export const SECRET_CRUD_AUDIT_ACTIONS = Object.keys(
  SECRET_CRUD_AUDIT_ACTION_META
) as readonly SecretCrudAuditAction[];

/**
 * One secret-CRUD audit record, as the Worker hands it to `SecretCrudDO` (which owns the
 * durable stream) or as the object builds it for its own ledger transitions. Plain data
 * only, and by construction no field can carry a secret value or a slot token: subjects,
 * request ids, folder/key names, structured reason codes and outcomes alone.
 */
export type SecretCrudAuditRecord = {
  action: SecretCrudAuditAction;
  actorSub: string;
  actorKind?: 'user' | 'system';
  outcome: 'success' | 'failure' | 'denied';
  /** The route/action a denied record refused, when `action` itself is `denied`. */
  attemptedAction?: string;
  requestId?: string;
  operation?: string;
  /** The Infisical environment the operation targets (`production` or `dev`). */
  targetEnvironment?: string;
  folder?: string;
  key?: string;
  /** The change request's structured reason code, when one exists. */
  reasonCode?: string;
  ticketRef?: string;
  /** The closed refusal reason of a denied record. */
  refusalReason?: string;
  rejectedBySub?: string;
  /** The request's lifecycle status after the transition, when one exists. */
  status?: string;
  /**
   * Optional deduplication key for a Worker-side retry after an ambiguous RPC reply; the
   * ledger records the key with the audit row but never surfaces it in the audit event.
   */
  idempotencyKey?: string;
};

function secretCrudActivity(record: SecretCrudAuditRecord): number {
  const activity = SECRET_CRUD_AUDIT_ACTION_META[record.action].activity;
  if (activity === 'read' || activity === 'delete') return OCSF_API_ACTIVITY[activity];
  if (record.operation === 'delete') return OCSF_API_ACTIVITY.delete;
  if (activity === 'create' || record.operation === 'create') return OCSF_API_ACTIVITY.create;
  if (activity === 'update' || record.operation === 'update') return OCSF_API_ACTIVITY.update;
  return OCSF_API_ACTIVITY.other;
}

/**
 * One tamper-evident secret-CRUD event for the `sts:<environment>:secret-crud` stream
 * (WORM R2 + `kilo-audit` via AUDIT_QUEUE): who did what to which named secret, under
 * which structured reason, with which outcome. Human-subject attribution lives here on
 * the STS side, so a compromised web BFF calling STS directly cannot act unaudited.
 */
export function secretCrudEvent(
  environment: StsEnvironment,
  record: SecretCrudAuditRecord
): AuditEvent {
  const attributes: AuditEvent['data']['attributes'] = {
    environment,
    action: record.action,
    actorSub: record.actorSub.slice(0, 256),
  };
  const put = (name: string, value: string | undefined) => {
    if (value !== undefined && value.length > 0) attributes[name] = value.slice(0, 512);
  };
  put('attemptedAction', record.attemptedAction);
  put('requestId', record.requestId);
  put('operation', record.operation);
  put('targetEnvironment', record.targetEnvironment);
  put('folder', record.folder);
  put('key', record.key);
  put('reasonCode', record.reasonCode);
  put('ticketRef', record.ticketRef);
  put('refusalReason', record.refusalReason);
  put('rejectedBySub', record.rejectedBySub);
  put('status', record.status);
  return stsEvent(environment, `ai.kilo.sts.secret_crud.${record.action}`, {
    classUid: OCSF_CLASS.apiActivity,
    activityId: secretCrudActivity(record),
    outcome: record.outcome,
    ...(record.refusalReason === undefined ? {} : { outcomeDetail: record.refusalReason }),
    actor: { kind: record.actorKind ?? 'user', id: record.actorSub.slice(0, 256) },
    attributes,
  });
}
