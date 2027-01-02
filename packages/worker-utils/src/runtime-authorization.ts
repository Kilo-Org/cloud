import { ORGANIZATION_SESSION_ACCESS_ROLES } from '@kilocode/app-shared/organizations';
import { getWorkerDb, kilocode_users, organization_memberships, organizations } from '@kilocode/db';
import { liveDeviceSessionCondition } from '@kilocode/db/device-session-condition';
import { device_sessions } from '@kilocode/db/schema';
import { and, eq } from 'drizzle-orm';
import { jwtVerify, SignJWT } from 'jose';
import { z } from 'zod';
import { isBlockedAccount } from './account-access';
import { signModernKiloToken, verifyKiloTokenForPolicy } from './kilo-token-policy';
import { activeMembershipAccountCondition } from './organization-membership';
import { sha256Hex } from './sha256';
import type {
  RuntimeAuthorization,
  RuntimeEnvironment,
  RuntimeTokenAudienceMode,
  RuntimeTokenDestination,
  RuntimeTokens,
} from './runtime-authorization-contract';
import {
  RUNTIME_TOKEN_DESTINATIONS,
  RuntimeAuthorizationSchema,
  runtimeAuthorizationMaximumLifetimeMs,
  RuntimeEnvironmentSchema,
  RuntimeResourceKindSchema,
  RuntimeTokenAudienceModeSchema,
  RuntimeTokenDestinationSchema,
  type RuntimeAdmissionSource,
} from './runtime-authorization-contract';
export { RuntimeAuthorizationSchema };
export type { RuntimeAuthorization };

/*
 * The role set for runtime delegation: a direct membership whose role is
 * owner, admin or member, matching the direct-membership-only lookup in
 * `getMembership` below. Organization-scoped session creation uses its own
 * gate: the Cloud Agent Next `assertOrganizationMembership` requires a direct
 * membership whatever its role, and the Discord bot session surface also
 * requires a direct membership. The read predicate
 * `activeOrganizationAccessSql` in `./organization-membership.js` accepts
 * every direct role, and also honours an inherited parent-organization role.
 */
const membershipRole = z.enum(ORGANIZATION_SESSION_ACCESS_ROLES);
const principalSchema = z.object({
  id: z.string().min(1),
  apiTokenPepper: z.string().nullable(),
  blockedAt: z.string().nullable(),
  blockedReason: z.string().nullable(),
  isBot: z.boolean(),
});
const membershipSchema = z.object({
  id: z.string().min(1),
  role: z.string(),
  organizationDeletedAt: z.string().nullable(),
});

export type RuntimeAuthorizationPrincipal = z.infer<typeof principalSchema>;
export type RuntimeAuthorizationMembership = z.infer<typeof membershipSchema>;
export type RuntimeAuthorizationAdapters = {
  getPrincipal?: (input: {
    connectionString: string;
    userId: string;
  }) => Promise<RuntimeAuthorizationPrincipal | null>;
  getMembership?: (input: {
    connectionString: string;
    userId: string;
    organizationId: string;
  }) => Promise<RuntimeAuthorizationMembership | null>;
  isDeviceSessionActive?: (input: {
    connectionString: string;
    deviceSessionId: string;
    userId: string;
  }) => Promise<boolean>;
};

export type RuntimeAuthorizationBindingRejectionReason =
  | 'principal_missing'
  | 'principal_blocked'
  | 'pepper_changed'
  | 'membership_missing'
  | 'organization_deleted'
  | 'membership_role_invalid'
  | 'membership_changed'
  | 'device_session_inactive';

type BindingDiagnostics = {
  onBindingRejected?: (reason: RuntimeAuthorizationBindingRejectionReason) => void;
};

/**
 * Admission refusal reasons a runtime operator must be able to tell apart from
 * a generic refusal, because they report a deployment configuration problem
 * rather than a bad credential.
 */
export type RuntimeAuthorizationAdmissionRejectionReason = 'environment_mismatch';

type AdmissionDiagnostics = {
  onAdmissionRejected?: (reason: RuntimeAuthorizationAdmissionRejectionReason) => void;
};

type CommonInput = {
  secret: string;
  connectionString: string;
  adapters?: RuntimeAuthorizationAdapters;
  /** Defaults to `combined`, the rollout fallback; per-destination tokens are opt-in. */
  audienceMode?: RuntimeTokenAudienceMode;
};

type RuntimeTokenSet = { tokens: RuntimeTokens; expiresAt: string };
type RuntimeToken = { token: string; expiresAt: string };

export class RuntimeAuthorizationRevokedError extends Error {
  constructor() {
    super('Runtime authorization has been revoked');
    this.name = 'RuntimeAuthorizationRevokedError';
  }
}

export class RuntimeAuthorizationExpiredError extends Error {
  constructor() {
    super('Runtime authorization delegation has expired');
    this.name = 'RuntimeAuthorizationExpiredError';
  }
}

function currentDate(now?: Date): Date {
  const value = now ?? new Date();
  if (!Number.isFinite(value.getTime())) throw new Error('Invalid runtime authorization time');
  return new Date(value.getTime());
}

async function digest(value: string | null): Promise<string> {
  if (value === null) return 'null';
  return sha256Hex(value);
}

type PrincipalLookup = Pick<CommonInput, 'connectionString' | 'adapters'>;

type WorkerDb = ReturnType<typeof getWorkerDb>;
type LazyWorkerDb = () => WorkerDb;

function lazyWorkerDb(input: Pick<CommonInput, 'connectionString'>): LazyWorkerDb {
  let db: WorkerDb | undefined;
  return () => (db ??= getWorkerDb(input.connectionString));
}

async function getPrincipal(
  input: PrincipalLookup,
  userId: string,
  getDb: LazyWorkerDb = lazyWorkerDb(input)
): Promise<RuntimeAuthorizationPrincipal | null> {
  if (input.adapters?.getPrincipal) {
    const principal = await input.adapters.getPrincipal({
      connectionString: input.connectionString,
      userId,
    });
    return principal === null ? null : principalSchema.parse(principal);
  }
  const db = getDb();
  const [row] = await db
    .select({
      id: kilocode_users.id,
      apiTokenPepper: kilocode_users.api_token_pepper,
      blockedAt: kilocode_users.blocked_at,
      blockedReason: kilocode_users.blocked_reason,
      isBot: kilocode_users.is_bot,
    })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, userId));
  return row ? principalSchema.parse(row) : null;
}

async function getMembership(
  input: CommonInput,
  userId: string,
  organizationId: string,
  getDb: LazyWorkerDb = lazyWorkerDb(input)
): Promise<RuntimeAuthorizationMembership | null> {
  if (input.adapters?.getMembership) {
    const membership = await input.adapters.getMembership({
      connectionString: input.connectionString,
      userId,
      organizationId,
    });
    return membership === null ? null : membershipSchema.parse(membership);
  }
  const db = getDb();
  // The lookup is deliberately the direct membership row only: an inherited
  // parent-organization role authorizes reads and organization-scoped session
  // creation on the Discord bot surface, not runtime delegation.
  const [row] = await db
    .select({
      id: organization_memberships.id,
      role: organization_memberships.role,
      organizationDeletedAt: organizations.deleted_at,
    })
    .from(organization_memberships)
    .innerJoin(organizations, eq(organization_memberships.organization_id, organizations.id))
    .where(
      and(
        eq(organization_memberships.kilo_user_id, userId),
        eq(organization_memberships.organization_id, organizationId),
        activeMembershipAccountCondition(organization_memberships)
      )
    );
  return row ? membershipSchema.parse(row) : null;
}

const deviceSessionIdShape = z.string().uuid();

/**
 * Whether the device session that admitted a credential can still act for its
 * owner. Ids that are not UUIDs cannot name a row, so they are inactive; that
 * matches the HTTP path, which refuses the same credential rather than falling
 * back to an unbound request.
 */
async function readDeviceSessionActive(
  input: CommonInput,
  deviceSessionId: string,
  userId: string,
  getDb: LazyWorkerDb = lazyWorkerDb(input)
): Promise<boolean> {
  if (!deviceSessionIdShape.safeParse(deviceSessionId).success) return false;
  if (input.adapters?.isDeviceSessionActive) {
    return await input.adapters.isDeviceSessionActive({
      connectionString: input.connectionString,
      deviceSessionId,
      userId,
    });
  }
  const db = getDb();
  const [row] = await db
    .select({ id: device_sessions.id })
    .from(device_sessions)
    .where(liveDeviceSessionCondition({ deviceSessionId, userId }));
  return row !== undefined;
}

function rejectBinding(
  input: BindingDiagnostics,
  reason: RuntimeAuthorizationBindingRejectionReason
): never {
  try {
    input.onBindingRejected?.(reason);
  } catch {
    // Diagnostics must not replace the authorization rejection.
  }
  throw new RuntimeAuthorizationRevokedError();
}

async function requireBindings(
  input: CommonInput & BindingDiagnostics,
  record: RuntimeAuthorization
): Promise<{
  user: RuntimeAuthorizationPrincipal;
  authorizationUser: RuntimeAuthorizationPrincipal;
}> {
  const getDb = lazyWorkerDb(input);
  const user = await getPrincipal(input, record.userId, getDb);
  const authorizationUser =
    record.userId === record.authorizationUserId
      ? user
      : await getPrincipal(input, record.authorizationUserId, getDb);
  if (user === null || authorizationUser === null) return rejectBinding(input, 'principal_missing');
  if (isBlockedAccount(user) || isBlockedAccount(authorizationUser))
    return rejectBinding(input, 'principal_blocked');
  if (
    (await digest(user.apiTokenPepper)) !== record.bindings.userPepperDigest ||
    (await digest(authorizationUser.apiTokenPepper)) !== record.bindings.authorizationPepperDigest
  )
    return rejectBinding(input, 'pepper_changed');
  if (record.organizationId) {
    const userMembership = await getMembership(input, user.id, record.organizationId, getDb);
    const authorizationMembership =
      user.id === authorizationUser.id
        ? userMembership
        : await getMembership(input, authorizationUser.id, record.organizationId, getDb);
    if (userMembership === null || authorizationMembership === null)
      return rejectBinding(input, 'membership_missing');
    if (
      userMembership.organizationDeletedAt !== null ||
      authorizationMembership.organizationDeletedAt !== null
    )
      return rejectBinding(input, 'organization_deleted');
    if (
      !membershipRole.safeParse(userMembership.role).success ||
      !membershipRole.safeParse(authorizationMembership.role).success
    )
      return rejectBinding(input, 'membership_role_invalid');
    if (
      userMembership.id !== record.bindings.userMembershipId ||
      authorizationMembership.id !== record.bindings.authorizationUserMembershipId
    )
      return rejectBinding(input, 'membership_changed');
  }
  // A delegation that recorded the device session which admitted it renews
  // only while that session is still live. A record minted without the field
  // keeps its own lifetime.
  if (record.bindings.deviceSessionId !== undefined) {
    const active = await readDeviceSessionActive(
      input,
      record.bindings.deviceSessionId,
      record.userId,
      getDb
    );
    if (!active) return rejectBinding(input, 'device_session_inactive');
  }
  return { user, authorizationUser };
}

export async function createRuntimeAuthorization(
  input: CommonInput &
    AdmissionDiagnostics &
    BindingDiagnostics & {
      token: string;
      resourceKind: RuntimeAuthorization['resourceKind'];
      resourceId: string;
      environment: RuntimeEnvironment;
      organizationId?: string;
      /** A shorter delegation than the resource maximum; local expiry tests only. */
      lifetimeMs?: number;
      now?: Date;
    }
): Promise<{ authorization: RuntimeAuthorization } & RuntimeTokenSet> {
  const resourceKind = RuntimeResourceKindSchema.parse(input.resourceKind);
  const resourceId = z.string().min(1).parse(input.resourceId);
  const environment = RuntimeEnvironmentSchema.parse(input.environment);
  const lifetimeMs = z
    .number()
    .int()
    .positive()
    .max(runtimeAuthorizationMaximumLifetimeMs(resourceKind))
    .default(runtimeAuthorizationMaximumLifetimeMs(resourceKind))
    .parse(input.lifetimeMs);
  const auth = await verifyKiloTokenForPolicy(input.token, input.secret, {
    audience: resourceKind,
    mode: 'allow-legacy',
  });
  const claims = auth.claims;
  const admission = claims.runtimeAdmission;
  const soleAudience =
    typeof claims.aud === 'string'
      ? claims.aud
      : claims.aud?.length === 1
        ? claims.aud[0]
        : undefined;
  if (
    admission === undefined ||
    claims.runtimeAuthorization !== undefined ||
    soleAudience !== resourceKind ||
    claims.credentialExchange !== false ||
    claims.apiTokenPepper === undefined ||
    (admission.source === 'user' &&
      claims.tokenPurpose !== 'human-api' &&
      claims.tokenPurpose !== 'device-access') ||
    (admission.source === 'automation' && claims.tokenPurpose !== 'internal-service') ||
    (admission.factoryGrantId !== undefined &&
      (admission.source !== 'automation' ||
        !claims.organizationId ||
        claims.deviceSessionId !== undefined ||
        admission.authorizationUserId !== claims.kiloUserId)) ||
    claims.tokenPurpose === 'delegated-workload' ||
    claims.kiloUserId.length === 0 ||
    input.organizationId !== claims.organizationId
  )
    throw new Error('Invalid runtime admission');
  // The token names another deployment environment. That is a configuration
  // mismatch rather than a bad credential, so it reports a distinct diagnostic
  // while the public error stays generic.
  if (claims.env !== environment) {
    try {
      input.onAdmissionRejected?.('environment_mismatch');
    } catch {
      // Diagnostics must not replace the authorization rejection.
    }
    throw new Error('Invalid runtime admission');
  }
  const getDb = lazyWorkerDb(input);
  const user = await getPrincipal(input, claims.kiloUserId, getDb);
  const authorizationUser =
    claims.kiloUserId === admission.authorizationUserId
      ? user
      : await getPrincipal(input, admission.authorizationUserId, getDb);
  if (
    user === null ||
    authorizationUser === null ||
    isBlockedAccount(user) ||
    isBlockedAccount(authorizationUser) ||
    (admission.factoryGrantId !== undefined && user.isBot) ||
    user.apiTokenPepper !== claims.apiTokenPepper ||
    authorizationUser.apiTokenPepper !== admission.authorizationPepper ||
    (user.id !== authorizationUser.id && (admission.source !== 'automation' || !user.isBot))
  )
    throw new Error('Invalid runtime admission');
  // A credential bound to a device session may only mint a delegation while
  // that session can still act for its owner, and the delegation records the
  // session so every renewal re-checks the same fact. A `device-access`
  // admission always carries one; the HTTP path refuses one that does not.
  if (claims.tokenPurpose === 'device-access' && claims.deviceSessionId === undefined)
    throw new Error('Invalid runtime admission');
  if (claims.deviceSessionId !== undefined) {
    const active = await readDeviceSessionActive(input, claims.deviceSessionId, user.id, getDb);
    if (!active) rejectBinding(input, 'device_session_inactive');
  }
  return await assembleRuntimeAuthorization(
    {
      ...input,
      user,
      authorizationUser,
      admissionSource: admission.source,
      factoryGrantId: admission.factoryGrantId,
      deviceSessionId: claims.deviceSessionId,
      tokenSource: claims.tokenSource,
      botId: claims.botId,
      createdOnPlatform: claims.createdOnPlatform,
      resourceKind,
      resourceId,
      environment,
      lifetimeMs,
      now: currentDate(input.now),
    },
    getDb
  );
}

/** The caller-verified browser session a runtime authorization is sealed from: no bearer. */
export type VerifiedRuntimeAdmission = {
  userId: string;
  /** The account's current API-token pepper, read by the caller that verified the session. */
  pepper: string | null;
  organizationId?: string;
  tokenSource?: string;
  createdOnPlatform?: string;
};

function validateAdmittedPrincipal(
  admission: VerifiedRuntimeAdmission,
  user: RuntimeAuthorizationPrincipal | null
): RuntimeAuthorizationPrincipal {
  if (
    user === null ||
    user.id !== admission.userId ||
    isBlockedAccount(user) ||
    admission.pepper === null ||
    user.apiTokenPepper !== admission.pepper
  ) {
    throw new Error('Invalid runtime admission');
  }
  return user;
}

async function requireAdmittedPrincipal(
  input: PrincipalLookup & { admission: VerifiedRuntimeAdmission },
  getDb?: LazyWorkerDb
): Promise<RuntimeAuthorizationPrincipal> {
  const user = await getPrincipal(input, input.admission.userId, getDb);
  return validateAdmittedPrincipal(input.admission, user);
}

const runtimeAdmissionSnapshotMaximumAgeMs = 60_000;

declare const runtimeAdmissionSnapshotBrand: unique symbol;

/**
 * An opaque, single-use principal snapshot minted only by `assertRuntimeAdmissionActive`.
 * Callers pass it back to `createRuntimeAuthorizationForAdmission` instead of re-reading the
 * account; a plain principal object is refused.
 */
export type RuntimeAdmissionSnapshot = {
  readonly [runtimeAdmissionSnapshotBrand]: true;
};

type StoredRuntimeAdmissionSnapshot = {
  principal: RuntimeAuthorizationPrincipal;
  admission: VerifiedRuntimeAdmission;
  expiresAt: number;
};

const runtimeAdmissionSnapshots = new WeakMap<object, StoredRuntimeAdmissionSnapshot>();

function sameAdmission(a: VerifiedRuntimeAdmission, b: VerifiedRuntimeAdmission): boolean {
  return (
    a.userId === b.userId &&
    a.pepper === b.pepper &&
    (a.organizationId ?? undefined) === (b.organizationId ?? undefined) &&
    (a.tokenSource ?? undefined) === (b.tokenSource ?? undefined) &&
    (a.createdOnPlatform ?? undefined) === (b.createdOnPlatform ?? undefined)
  );
}

/**
 * Re-read the account behind a verified admission before the first side effect of a create.
 * A block or pepper rotation between admission and the write refuses the call there instead of
 * after a session or ownership row already exists. The returned opaque snapshot records that
 * verification for one matching seal, bounded to 60 seconds; sealing from it does not re-read
 * the account, and a block or pepper rotation after this check is rejected at token use.
 */
export async function assertRuntimeAdmissionActive(
  input: PrincipalLookup & { admission: VerifiedRuntimeAdmission }
): Promise<RuntimeAdmissionSnapshot> {
  const principal = await requireAdmittedPrincipal(input);
  const snapshot = Object.freeze({}) as unknown as RuntimeAdmissionSnapshot;
  runtimeAdmissionSnapshots.set(snapshot, {
    principal: { ...principal },
    admission: { ...input.admission },
    expiresAt: Date.now() + runtimeAdmissionSnapshotMaximumAgeMs,
  });
  return snapshot;
}

/**
 * Seal a destination runtime authorization from a caller-verified admission instead of a bearer,
 * and the named organization must be the one the admission proved. Without a snapshot the
 * principal is re-read so a block or pepper change between verification and sealing refuses.
 * With the single-use snapshot returned by `assertRuntimeAdmissionActive` for this exact
 * admission, the principal is revalidated against the admission but not re-read, so a block or
 * pepper rotation after that assertion is instead refused when the destination token is verified
 * or renewed. Nothing here is a credential: a captured admission string cannot be replayed
 * against any other procedure.
 */
export async function createRuntimeAuthorizationForAdmission(
  input: CommonInput &
    BindingDiagnostics & {
      admission: VerifiedRuntimeAdmission;
      /** The opaque single-use snapshot from `assertRuntimeAdmissionActive`; consumed on use. */
      verifiedPrincipal?: RuntimeAdmissionSnapshot;
      resourceKind: RuntimeAuthorization['resourceKind'];
      resourceId: string;
      environment: RuntimeEnvironment;
      organizationId?: string;
      /** A shorter delegation than the resource maximum; local expiry tests only. */
      lifetimeMs?: number;
      now?: Date;
    }
): Promise<{ authorization: RuntimeAuthorization } & RuntimeTokenSet> {
  const resourceKind = RuntimeResourceKindSchema.parse(input.resourceKind);
  const resourceId = z.string().min(1).parse(input.resourceId);
  const environment = RuntimeEnvironmentSchema.parse(input.environment);
  const lifetimeMs = z
    .number()
    .int()
    .positive()
    .max(runtimeAuthorizationMaximumLifetimeMs(resourceKind))
    .default(runtimeAuthorizationMaximumLifetimeMs(resourceKind))
    .parse(input.lifetimeMs);
  if ((input.organizationId ?? undefined) !== (input.admission.organizationId ?? undefined)) {
    throw new Error('Invalid runtime admission');
  }
  const { verifiedPrincipal, ...rest } = input;
  const getDb = lazyWorkerDb(input);
  let user: RuntimeAuthorizationPrincipal;
  if (verifiedPrincipal === undefined) {
    user = await requireAdmittedPrincipal(input, getDb);
  } else {
    const snapshot =
      typeof verifiedPrincipal === 'object' && verifiedPrincipal !== null
        ? runtimeAdmissionSnapshots.get(verifiedPrincipal)
        : undefined;
    if (typeof verifiedPrincipal === 'object' && verifiedPrincipal !== null) {
      runtimeAdmissionSnapshots.delete(verifiedPrincipal);
    }
    if (
      snapshot === undefined ||
      snapshot.expiresAt <= Date.now() ||
      !sameAdmission(snapshot.admission, input.admission)
    ) {
      throw new Error('Invalid runtime admission');
    }
    user = validateAdmittedPrincipal(input.admission, snapshot.principal);
  }
  return await assembleRuntimeAuthorization(
    {
      ...rest,
      user,
      authorizationUser: user,
      admissionSource: 'user',
      tokenSource: input.admission.tokenSource,
      createdOnPlatform: input.admission.createdOnPlatform,
      resourceKind,
      resourceId,
      environment,
      lifetimeMs,
      now: currentDate(input.now),
    },
    getDb
  );
}

type AssembleRuntimeAuthorizationInput = CommonInput &
  BindingDiagnostics & {
    user: RuntimeAuthorizationPrincipal;
    authorizationUser: RuntimeAuthorizationPrincipal;
    admissionSource: RuntimeAdmissionSource;
    factoryGrantId?: string;
    organizationId?: string;
    deviceSessionId?: string;
    tokenSource?: string;
    botId?: string;
    createdOnPlatform?: string;
    resourceKind: RuntimeAuthorization['resourceKind'];
    resourceId: string;
    environment: RuntimeEnvironment;
    lifetimeMs: number;
    now: Date;
  };

/** The builder both admissions share: membership rows, the sealed digests, the destination tokens. */
async function assembleRuntimeAuthorization(
  input: AssembleRuntimeAuthorizationInput,
  getDb: LazyWorkerDb = lazyWorkerDb(input)
): Promise<{ authorization: RuntimeAuthorization } & RuntimeTokenSet> {
  const { user, authorizationUser } = input;
  let userMembershipId: string | undefined;
  let authorizationUserMembershipId: string | undefined;
  if (input.organizationId) {
    const userMembership = await getMembership(input, user.id, input.organizationId, getDb);
    const authorizationMembership =
      user.id === authorizationUser.id
        ? userMembership
        : await getMembership(input, authorizationUser.id, input.organizationId, getDb);
    if (
      userMembership === null ||
      authorizationMembership === null ||
      userMembership.organizationDeletedAt !== null ||
      authorizationMembership.organizationDeletedAt !== null ||
      !membershipRole.safeParse(userMembership.role).success ||
      !membershipRole.safeParse(authorizationMembership.role).success
    )
      throw new Error('Invalid runtime admission');
    userMembershipId = userMembership.id;
    authorizationUserMembershipId = authorizationMembership.id;
  }
  const authorization = RuntimeAuthorizationSchema.parse({
    version: 1,
    id: crypto.randomUUID(),
    resourceKind: input.resourceKind,
    resourceId: input.resourceId,
    userId: user.id,
    authorizationUserId: authorizationUser.id,
    organizationId: input.organizationId,
    issuedAt: input.now.toISOString(),
    delegationExpiresAt: new Date(input.now.getTime() + input.lifetimeMs).toISOString(),
    state: 'active',
    bindings: {
      userPepperDigest: await digest(user.apiTokenPepper),
      authorizationPepperDigest: await digest(authorizationUser.apiTokenPepper),
      userMembershipId,
      authorizationUserMembershipId,
      ...(input.deviceSessionId === undefined ? {} : { deviceSessionId: input.deviceSessionId }),
      ...(input.factoryGrantId === undefined ? {} : { factoryGrantId: input.factoryGrantId }),
    },
    source: {
      tokenSource: input.tokenSource,
      botId: input.botId,
      createdOnPlatform: input.createdOnPlatform,
      admissionSource: input.admissionSource,
    },
    env: input.environment,
  });
  const signed = await issueRuntimeTokens(
    authorization,
    user.apiTokenPepper,
    input.secret,
    input.now,
    input.audienceMode
  );
  return { authorization, ...signed };
}

function signRuntimeToken(
  authorization: RuntimeAuthorization,
  pepper: string | null,
  secret: string,
  now: Date,
  audience: string | string[]
): Promise<RuntimeToken> {
  const maximumExpiration = Math.floor(Date.parse(authorization.delegationExpiresAt) / 1000);
  const issuedAt = Math.floor(now.getTime() / 1000);
  const expiresInSeconds = Math.min(60 * 60, maximumExpiration - issuedAt);
  if (expiresInSeconds <= 0) throw new RuntimeAuthorizationExpiredError();
  return signModernKiloToken({
    userId: authorization.userId,
    pepper,
    secret,
    expiresInSeconds,
    now,
    audience,
    tokenPurpose: 'delegated-workload',
    credentialExchange: false,
    env: authorization.env,
    extra: {
      organizationId: authorization.organizationId,
      tokenSource: authorization.source.tokenSource,
      botId: authorization.source.botId,
      createdOnPlatform: authorization.source.createdOnPlatform,
      runtimeAuthorization: {
        id: authorization.id,
        resourceKind: authorization.resourceKind,
        resourceId: authorization.resourceId,
      },
    },
  });
}

async function issueRuntimeTokens(
  authorization: RuntimeAuthorization,
  pepper: string | null,
  secret: string,
  now: Date,
  audienceMode: RuntimeTokenAudienceMode | undefined
): Promise<RuntimeTokenSet> {
  const sign = (audience: string | string[]) =>
    signRuntimeToken(authorization, pepper, secret, now, audience);
  if (RuntimeTokenAudienceModeSchema.default('combined').parse(audienceMode) === 'combined') {
    const { token, expiresAt } = await sign([...RUNTIME_TOKEN_DESTINATIONS]);
    return {
      tokens: { 'kilo-api': token, 'kilo-gateway': token, 'session-ingest': token },
      expiresAt,
    };
  }
  const [api, gateway, ingest] = await Promise.all([
    sign('kilo-api'),
    sign('kilo-gateway'),
    sign('session-ingest'),
  ]);
  return {
    tokens: {
      'kilo-api': api.token,
      'kilo-gateway': gateway.token,
      'session-ingest': ingest.token,
    },
    expiresAt: api.expiresAt,
  };
}

type RenewalInput = CommonInput &
  BindingDiagnostics & { authorization: RuntimeAuthorization; now?: Date };

/** The live checks every renewal runs before it signs: state, deadline and bindings. */
async function checkLiveAuthorization(input: RenewalInput) {
  const authorization = RuntimeAuthorizationSchema.parse(input.authorization);
  if (authorization.state !== 'active') throw new RuntimeAuthorizationRevokedError();
  const now = currentDate(input.now);
  if (now.getTime() >= Date.parse(authorization.delegationExpiresAt)) {
    throw new RuntimeAuthorizationExpiredError();
  }
  const { user } = await requireBindings(input, authorization);
  return { authorization, pepper: user.apiTokenPepper, now };
}

/** Runs the renewal checks of a stored authorization without issuing any token. */
export async function checkRuntimeAuthorization(input: RenewalInput): Promise<void> {
  await checkLiveAuthorization(input);
}

/** Renews the tokens of every destination after one set of live checks. */
export async function renewRuntimeAuthorization(input: RenewalInput): Promise<RuntimeTokenSet> {
  const live = await checkLiveAuthorization(input);
  return issueRuntimeTokens(
    live.authorization,
    live.pepper,
    input.secret,
    live.now,
    input.audienceMode
  );
}

/**
 * Renews the token of one destination: its own audience in `per-destination`
 * mode, the combined token in `combined` mode.
 */
export async function renewRuntimeToken(
  input: RenewalInput & { destination: RuntimeTokenDestination }
): Promise<RuntimeToken> {
  const destination = RuntimeTokenDestinationSchema.parse(input.destination);
  const live = await checkLiveAuthorization(input);
  const mode = RuntimeTokenAudienceModeSchema.default('combined').parse(input.audienceMode);
  const audience = mode === 'combined' ? [...RUNTIME_TOKEN_DESTINATIONS] : destination;
  return signRuntimeToken(live.authorization, live.pepper, input.secret, live.now, audience);
}

const sealedRecord = z.object({
  type: z.literal('runtime-authorization-record'),
  authorization: RuntimeAuthorizationSchema,
});

export async function sealRuntimeAuthorization(
  record: RuntimeAuthorization,
  secret: string
): Promise<string> {
  const authorization = RuntimeAuthorizationSchema.parse(record);
  return new SignJWT({ type: 'runtime-authorization-record', authorization })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setAudience(`${authorization.resourceKind}:runtime-authorization-record`)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(new TextEncoder().encode(secret));
}

export async function unsealRuntimeAuthorization(
  sealed: string,
  secret: string,
  expected: Pick<RuntimeAuthorization, 'resourceKind' | 'resourceId' | 'userId' | 'organizationId'>
): Promise<RuntimeAuthorization> {
  const { payload } = await jwtVerify(sealed, new TextEncoder().encode(secret), {
    algorithms: ['HS256'],
  });
  const parsed = sealedRecord.parse(payload);
  const record = parsed.authorization;
  if (
    record.resourceKind !== expected.resourceKind ||
    record.resourceId !== expected.resourceId ||
    record.userId !== expected.userId ||
    record.organizationId !== expected.organizationId ||
    payload.aud !== `${expected.resourceKind}:runtime-authorization-record`
  )
    throw new Error('Runtime authorization seal binding mismatch');
  return record;
}
