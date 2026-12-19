import { getPgDb } from '../db/pg.js';
import {
  createProfileWithContent,
  deleteProfile,
  getProfile,
  listProfiles,
  updateProfile,
  verifyProfileOwnership,
  type ProfileOwner,
} from '@kilocode/cloud-agent-profile';
import { environmentActorAccess } from '../environment-build/access.js';
import { requestContext } from '../request-context.js';
import type { Env } from '../types.js';
import type { V1Auth } from './auth.js';
import {
  agentPublicKeyForWrite,
  isTrpcNotFound,
  isUuid,
  mapConfigServiceFailure,
  uniqueViolation,
} from './config-support.js';
import { claimIdempotency, readIdempotencyKey, replayResponse } from './idempotency.js';
import {
  createProfileBodySchema,
  createProfileResponseSchema,
  profileListResponseSchema,
  profileResponseSchema,
  successResponseSchema,
  updateProfileBodySchema,
} from './config-schemas.js';
import { conflict, forbidden, invalid, notFound, parseBody, readJsonBody } from './errors.js';
import { json, requireAuth, type V1Handler } from './http.js';

/** A profile create may carry up to 50 variables and 20 commands in one transaction. */
export const PROFILE_BODY_BYTES = 1_024 * 1_024;

export function profileOwner(auth: V1Auth): ProfileOwner {
  return auth.principal.orgId === null
    ? { type: 'user', id: auth.principal.userId }
    : { type: 'organization', id: auth.principal.orgId };
}

/**
 * Reading a profile needs membership of its organization, or personal ownership. Writing one
 * is reserved for organization owners and admins; a plain member keeps read access. This is the
 * same authority the Web app's profile router enforces.
 */
async function requireProfileAccess(
  env: Env,
  auth: V1Auth,
  profileId: string,
  required: 'read' | 'manage'
): Promise<ProfileOwner> {
  if (!isUuid(profileId)) throw notFound('No such profile');
  const owner = profileOwner(auth);
  if (owner.type === 'organization') {
    // Membership and ownership are independent reads; settle both so the access
    // verdict keeps precedence over a missing-row or database error. Each client
    // owns a max-1 pool, so sharing one would serialize the two reads.
    const [accessResult, ownershipResult] = await Promise.all([
      environmentActorAccess(
        getPgDb(env),
        { type: 'organization', id: owner.id },
        auth.principal.userId
      ).then(
        value => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error })
      ),
      verifyProfileOwnership(getPgDb(env), profileId, owner).then(
        value => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error })
      ),
    ]);
    if (!accessResult.ok) throw accessResult.error;
    const access = accessResult.value;
    if (access === 'none') throw notFound('No such profile');
    if (required === 'manage' && access !== 'manage') {
      throw forbidden(
        'insufficient_role',
        'Managing an organization profile requires an organization owner or admin'
      );
    }
    if (!ownershipResult.ok) {
      if (isNotFound(ownershipResult.error)) throw notFound('No such profile');
      mapConfigServiceFailure(ownershipResult.error);
    }
    return owner;
  }
  await verifyProfileOwnership(getPgDb(env), profileId, owner).catch(error => {
    if (isNotFound(error)) throw notFound('No such profile');
    mapConfigServiceFailure(error);
  });
  return owner;
}

/** `verifyProfileOwnership` reports another owner's profile as a missing row. */
function isNotFound(error: unknown): boolean {
  return isTrpcNotFound(error);
}

/** `getProfile` checks ownership and reports another owner's profile as missing. */
function mapProfileReadFailure(error: unknown): never {
  if (isTrpcNotFound(error)) throw notFound('No such profile');
  mapConfigServiceFailure(error);
}

// A profile a webhook trigger still names cannot be deleted.
function profileInUse(): never {
  throw conflict('profile_in_use', 'A webhook trigger still uses this profile');
}

function sqlState(error: unknown): string | null {
  let current: unknown = error;
  for (let depth = 0; depth < 5; depth++) {
    if (current === null || typeof current !== 'object') return null;
    const candidate = current as { code?: unknown; cause?: unknown };
    if (typeof candidate.code === 'string' && /^[0-9A-Z]{5}$/.test(candidate.code)) {
      return candidate.code;
    }
    current = candidate.cause;
  }
  return null;
}

export const profileHandlers = {
  'GET /v1/profiles': async c => {
    const auth = requireAuth(c);
    const items = await listProfiles(getPgDb(c.env), profileOwner(auth)).catch(
      mapConfigServiceFailure
    );
    return json(profileListResponseSchema.parse({ items }));
  },

  'POST /v1/profiles': async c => {
    const auth = requireAuth(c);
    const body = parseBody(
      createProfileBodySchema,
      await readJsonBody(c.req.raw, PROFILE_BODY_BYTES)
    );
    const owner = profileOwner(auth);
    if (owner.type === 'organization') {
      const access = await environmentActorAccess(
        getPgDb(c.env),
        { type: 'organization', id: owner.id },
        auth.principal.userId
      );
      if (access !== 'manage') {
        throw forbidden(
          'insufficient_role',
          'Managing an organization profile requires an organization owner or admin'
        );
      }
    }
    const key = readIdempotencyKey(c.req.raw);
    if (key === null) {
      throw invalid(
        'idempotency_key_required',
        'An Idempotency-Key header is required to create a profile'
      );
    }
    const claim = await claimIdempotency(c.env, {
      userId: auth.principal.userId,
      orgId: auth.principal.orgId,
      operation: 'profiles.create',
      key,
      intent: body,
      activeForMs: 2 * 60_000,
    });
    if (claim.kind === 'replay') {
      if (claim.status !== 201 || claim.resourceId === null) return replayResponse(claim);
      // A create replay must not advertise a resource that was deleted in between.
      const exists = await verifyProfileOwnership(getPgDb(c.env), claim.resourceId, owner).then(
        () => true,
        error => {
          if (isTrpcNotFound(error)) return false;
          throw error;
        }
      );
      if (!exists) throw notFound('No such profile');
      return replayResponse(claim, `/v1/profiles/${claim.resourceId}`);
    }
    try {
      const database = getPgDb(c.env);
      if (!claim.isNew) {
        // A lost acknowledgement or takeover leaves the claimed id behind; only a claim that
        // admitted this request may have already created the row. A generated UUID cannot.
        const exists = await verifyProfileOwnership(database, claim.resourceId, owner).then(
          () => true,
          error => {
            if (isTrpcNotFound(error)) return false;
            throw error;
          }
        );
        if (exists) {
          const createdBody = { id: claim.resourceId };
          await claim.complete({ status: 201, body: createdBody, resourceId: claim.resourceId });
          return json(createdBody, 201, { location: `/v1/profiles/${claim.resourceId}` });
        }
      }
      const publicKey = await agentPublicKeyForWrite(
        c.env,
        requestContext(c),
        (body.vars ?? []).some(
          variable => variable.isSecret || variable.networkSecret !== undefined
        )
      );
      const created = await createProfileWithContent(
        database,
        publicKey,
        owner,
        auth.principal.userId,
        { ...body, id: claim.resourceId }
      ).catch(error => {
        if (uniqueViolation(error)) {
          throw conflict('profile_exists', 'A profile with this name already exists');
        }
        mapConfigServiceFailure(error);
      });
      await claim.complete({ status: 201, body: created, resourceId: created.id });
      return json(createProfileResponseSchema.parse(created), 201, {
        location: `/v1/profiles/${created.id}`,
      });
    } catch (error) {
      await claim.fail();
      throw error;
    }
  },

  'GET /v1/profiles/:id': async c => {
    const auth = requireAuth(c);
    const id = c.req.param('id') ?? '';
    if (!isUuid(id)) throw notFound('No such profile');
    const owner = profileOwner(auth);
    let profile: Awaited<ReturnType<typeof getProfile>>;
    if (owner.type === 'organization') {
      // getProfile checks ownership itself, so membership runs alongside it.
      // Each client owns a max-1 pool, so sharing one would serialize the reads.
      const [accessResult, profileResult] = await Promise.all([
        environmentActorAccess(
          getPgDb(c.env),
          { type: 'organization', id: owner.id },
          auth.principal.userId
        ).then(
          value => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error })
        ),
        getProfile(getPgDb(c.env), id, owner).then(
          value => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error })
        ),
      ]);
      if (!accessResult.ok) throw accessResult.error;
      if (accessResult.value === 'none') throw notFound('No such profile');
      if (!profileResult.ok) mapProfileReadFailure(profileResult.error);
      profile = profileResult.value;
    } else {
      profile = await getProfile(getPgDb(c.env), id, owner).catch(mapProfileReadFailure);
    }
    return json(profileResponseSchema.parse(profile));
  },

  'PATCH /v1/profiles/:id': async c => {
    const auth = requireAuth(c);
    const id = c.req.param('id') ?? '';
    const body = parseBody(
      updateProfileBodySchema,
      await readJsonBody(c.req.raw, PROFILE_BODY_BYTES)
    );
    if (body.name === undefined && body.description === undefined) {
      throw invalid('invalid_request', 'Specify a name or a description');
    }
    const owner = await requireProfileAccess(c.env, auth, id, 'manage');
    await updateProfile(getPgDb(c.env), id, owner, {
      name: body.name,
      description: body.description,
    }).catch(error => {
      if (uniqueViolation(error)) {
        throw conflict('profile_exists', 'A profile with this name already exists');
      }
      mapConfigServiceFailure(error);
    });
    return json(successResponseSchema.parse({ success: true }));
  },

  'DELETE /v1/profiles/:id': async c => {
    const auth = requireAuth(c);
    const id = c.req.param('id') ?? '';
    const owner = await requireProfileAccess(c.env, auth, id, 'manage');
    await deleteProfile(getPgDb(c.env), id, owner).catch(error => {
      const state = sqlState(error);
      if (state === '23001' || state === '23503') profileInUse();
      mapConfigServiceFailure(error);
    });
    return json(successResponseSchema.parse({ success: true }));
  },
} satisfies Readonly<
  Record<
    | 'GET /v1/profiles'
    | 'POST /v1/profiles'
    | 'GET /v1/profiles/:id'
    | 'PATCH /v1/profiles/:id'
    | 'DELETE /v1/profiles/:id',
    V1Handler
  >
>;
