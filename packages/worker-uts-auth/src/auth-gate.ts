import {
  KILO_WEB_CLIENT_ID,
  THIRD_PARTY_CLIENTS,
  UTS_ENDPOINTS,
  UTS_WORKFLOW_TOKEN_MAX_LIFETIME_SECONDS,
  UtsAudienceSchema,
  UtsPatLookupResultSchema,
  UtsScopeSchema,
  WorkflowGrantResponseSchema,
  audienceOfScope,
  feedReaderSources,
  isInteractiveUserUtsGrant,
  resourceOriginOf,
  utsScopeEntry,
  utsVerifierScopeRegistry,
  workflowScopeEligible,
  type UtsEnvironment,
  type UtsScopeEntry as UtsRegistryEntry,
} from '@kilocode/uts-contracts';
import {
  BOT_KEY_PREFIX,
  MAX_AUTHORIZATION_LENGTH,
  NO_STORE,
  PAT_PREFIX,
  bearerChallenge,
  createVerifier,
  failureResponse,
  inspectBearerScope,
  missingCredentialChallenge,
  type PatLookup,
  type PatRecord,
  type RecordCheckResult,
  type UtsScopeRegistry,
  type UtsTokenRecord,
  type Verifier,
  type VerifyFailure,
  type FailureBody,
  type WaitUntil,
} from '@kilocode/verify';
import { runWithFeedAuthWaitUntil } from './feed-auth';
import {
  RESOURCE_METADATA_PATH,
  userBearerFamily,
  utsEnvironmentOf,
  type UserBearerEnv,
  type UtsAccessTokenClaims,
  type UtsFeedBinding,
} from './shared';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_AUTHORITY_PARTITIONS = 16;

// Only the direct workflow mint profile, never a child, targeted or runtime grant.
const WORKFLOW_CLAIMS = new Set([
  'iss',
  'exp',
  'aud',
  'sub',
  'client_id',
  'iat',
  'jti',
  'scope',
  'org',
  'act',
  'req',
  'sid',
  'env',
  'workflow_grant',
]);

/** What live organization membership + SSO policy authorization answers. */
export type UtsAuthOrgDecision = 'admitted' | 'not_member' | 'sso_required' | 'unavailable';

/** Verified credential provenance for `authorizeOrg`. A workflow needs grant-aware authorization. */
export type UtsAuthOrgProof =
  | {
      kind: 'interactive';
      amr: readonly string[] | undefined;
      tokenOrganizationId: string | null;
      ssoOrganizationId: string | null;
    }
  | {
      kind: 'pat';
      tokenOrganizationId: string | null;
      ssoOrganizationId: string | null;
    }
  | {
      kind: 'workflow';
      grantId: string;
      workload: string;
      tokenOrganizationId: string;
    };

/** Live membership + SSO policy authorizer required whenever any route admits org context. */
export type UtsAuthOrgAuthorizer<Env extends UserBearerEnv> = (
  env: Env,
  input: {
    userId: string;
    orgId: string;
    proof: UtsAuthOrgProof;
  }
) => Promise<UtsAuthOrgDecision>;

/** One route's authentication contract in {@link createUtsAuthGate}. */
export type UtsAuthRoute = {
  /** Allowed scopes for this route (all must share the gate's one audience). */
  scopes: readonly [string, ...string[]];
  /** Tenant context admitted on this route. */
  tenant: 'personal' | 'org' | 'personal_or_org';
  /** Whether a personal access token (`kilo_pat_...`) is accepted on this route. */
  allowPat?: boolean;
  /** Opt in one workload and one of `scopes`. Requires an explicit matching org header. */
  workflow?: { workload: string; scope: string };
  /** Whether interactive JWTs require a live session (`sid`). Defaults to `true`. */
  requiresSession?: boolean;
  feed?: 'refresh';
};

/**
 * True when at least one route in `Routes` (distributing over union route maps) admits an
 * organization context.
 */
export type RoutesAllowOrg<Routes extends Readonly<Record<string, UtsAuthRoute>>> =
  Routes extends Readonly<Record<string, UtsAuthRoute>>
    ? Extract<Routes[keyof Routes]['tenant'], 'org' | 'personal_or_org'> extends never
      ? false
      : true
    : never;

export type UtsAuthPatConfig<Env extends UserBearerEnv> = {
  /** Resolves a PAT's lowercase-hex SHA-256 through the unified `/internal/pats/lookup` route. */
  lookup: (env: Env, hash: string, signal: AbortSignal) => Promise<unknown>;
  /** Workload name used for `@kilocode/verify` PAT cache keying. Defaults to the derived audience. */
  workload?: string;
  /**
   * Stable key identifying the trusted PAT lookup authority behind `env` when multiple authorities
   * can share one feed binding and environment label. Defaults to `'default'` (one issuer per
   * environment, matching `UTS_ENDPOINTS[environment].issuer`).
   */
  authorityKey?: (env: Env) => string;
};

type BaseAuthGateConfig<
  Routes extends Readonly<Record<string, UtsAuthRoute>>,
  Env extends UserBearerEnv,
> = {
  routes: Routes;
  /** Optional explicit audience; otherwise derived from the route scopes' `<audience>:` prefix. */
  audience?: string;
  /** Optional PAT lookup port; required to admit `kilo_pat_...` credentials on `allowPat` routes. */
  pat?: UtsAuthPatConfig<Env>;
  resourceOriginOf?: (environment: UtsEnvironment) => string | null;
  scopeRegistry?: (scope: string) => UtsRegistryEntry | null;
};

/**
 * Compile-time-enforced gate configuration: when any route declares `tenant: 'org'` or
 * `'personal_or_org'`, `authorizeOrg` is REQUIRED so an implementer cannot forget live org
 * membership + SSO enforcement on either JWTs or PATs.
 */
export type UtsAuthGateConfig<
  Routes extends Readonly<Record<string, UtsAuthRoute>>,
  Env extends UserBearerEnv = UserBearerEnv,
> = BaseAuthGateConfig<Routes, Env> &
  (true extends RoutesAllowOrg<Routes>
    ? { authorizeOrg: UtsAuthOrgAuthorizer<Env> }
    : { authorizeOrg?: UtsAuthOrgAuthorizer<Env> });

/** The verified, org-authorized principal returned only after all token + SSO checks pass. */
export type UtsAuthPrincipal<Scope extends string = string> = {
  userId: string;
  orgId: string | null;
  scope: Scope;
};

export type UtsAuthDecision<Scope extends string = string> =
  | {
      kind: 'admitted';
      credential: 'access_token';
      principal: UtsAuthPrincipal<Scope>;
      claims: UtsAccessTokenClaims;
      /** Null for workflows: `claims.sid` identifies the grant, not a browser session. */
      sessionId: string | null;
      clientId: string;
      kid?: string;
    }
  | {
      kind: 'admitted';
      credential: 'pat';
      principal: UtsAuthPrincipal<Scope>;
      pat: PatRecord;
      scopes: readonly string[];
      ssoOrg: string | null;
    }
  | {
      kind: 'refused';
      status: number;
      code: string;
      reason: string;
      response: Response;
      retryAfterSeconds?: number;
    };

export type UtsAuthRequest = {
  authorization: string | null;
  /** Raw `X-KiloCode-OrganizationId` header value, if sent. */
  organizationHeader?: string | null;
  /** Platform-observed client address (required for PAT rate limiting). */
  clientAddress?: string | null;
};

export type UtsAuthGate<
  Routes extends Readonly<Record<string, UtsAuthRoute>>,
  Env extends UserBearerEnv = UserBearerEnv,
> = {
  /** Derived audience shared by every route in this gate. */
  readonly audience: string;
  decide<R extends keyof Routes & string>(
    input: UtsAuthRequest,
    route: R,
    env: Env,
    waitUntil: WaitUntil
  ): Promise<UtsAuthDecision<Routes[R]['scopes'][number]>>;
  checkTokenRecord(
    record: UtsTokenRecord,
    env: Env,
    waitUntil: WaitUntil,
    feed?: 'refresh' | 'held-only'
  ): Promise<RecordCheckResult>;
  checkPatRecord(
    record: { sub: string; patId: string },
    env: Env,
    waitUntil: WaitUntil,
    feed?: 'refresh'
  ): Promise<RecordCheckResult>;
  metadata(env: Env): Response;
};

function refused(
  status: number,
  code: string,
  reason: string,
  extraHeaders: Record<string, string> = {},
  retryAfterSeconds?: number,
  body: Record<string, string> | FailureBody | null = { error: code }
): Extract<UtsAuthDecision, { kind: 'refused' }> {
  const headers = { ...NO_STORE, ...extraHeaders };
  return {
    kind: 'refused',
    status,
    code,
    reason,
    ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
    response:
      body === null
        ? new Response(null, { status, headers })
        : Response.json(body, { status, headers }),
  };
}

function challenged(
  reason: string,
  metadataUrl: string | null,
  insufficientScope?: string
): Extract<UtsAuthDecision, { kind: 'refused' }> {
  const { status, code, header, body } = bearerChallenge(metadataUrl, insufficientScope);
  return refused(status, code, reason, { 'www-authenticate': header }, undefined, body);
}

function missingCredential(
  reason: string,
  metadataUrl: string | null
): Extract<UtsAuthDecision, { kind: 'refused' }> {
  const { status, header } = missingCredentialChallenge(metadataUrl);
  return refused(status, 'invalid_token', reason, { 'www-authenticate': header }, undefined, null);
}

function refusalFromFailure(failure: VerifyFailure): Extract<UtsAuthDecision, { kind: 'refused' }> {
  const retryHeader = failure.headers['retry-after'];
  const retry = retryHeader === undefined ? undefined : Number(retryHeader);
  const retryAfterSeconds =
    retry !== undefined && Number.isFinite(retry) && retry > 0 ? retry : undefined;
  return {
    kind: 'refused',
    status: failure.status,
    code: failure.error ?? 'invalid_token',
    reason: failure.reason,
    ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
    response: failureResponse(failure),
  };
}

function parseOrganizationHeader(raw: string | null | undefined): {
  orgId: string | null;
  invalid: boolean;
} {
  if (raw === undefined || raw === null || raw === '') return { orgId: null, invalid: false };
  const canonical = raw.trim().toLowerCase();
  return UUID_RE.test(canonical)
    ? { orgId: canonical, invalid: false }
    : { orgId: null, invalid: true };
}

function resolveAudience(
  explicit: string | undefined,
  routes: Readonly<Record<string, UtsAuthRoute>>
): string {
  const allScopes = Object.values(routes).flatMap(route => route.scopes);
  const firstScope = allScopes[0];
  if (firstScope === undefined) {
    throw new Error('createUtsAuthGate requires at least one route scope');
  }
  for (const scope of allScopes) {
    if (!UtsScopeSchema.safeParse(scope).success) {
      throw new Error(`route scope ${scope} is not a valid <audience>:<capability> scope`);
    }
  }
  const derived = explicit ?? audienceOfScope(firstScope);
  if (!UtsAudienceSchema.safeParse(derived).success) {
    throw new Error(`gate audience ${derived} is not a valid UTS audience`);
  }
  for (const scope of allScopes) {
    if (audienceOfScope(scope) !== derived) {
      throw new Error(`route scope ${scope} does not belong to audience ${derived}`);
    }
  }
  return derived;
}

/**
 * Verifies interactive and opt-in workflow UTS JWTs and PATs, resolves tenant context and
 * enforces live organization authorization before returning an admitted principal.
 */
export function createUtsAuthGate<
  const Routes extends Readonly<Record<string, UtsAuthRoute>>,
  Env extends UserBearerEnv = UserBearerEnv,
>(config: UtsAuthGateConfig<Routes, Env>): UtsAuthGate<Routes, Env> {
  const audience = resolveAudience(config.audience, config.routes);
  const registry = config.scopeRegistry ?? utsScopeEntry;
  const scopeRegistry: UtsScopeRegistry = utsVerifierScopeRegistry(registry);
  const resolveOrigin =
    config.resourceOriginOf ??
    ((environment: UtsEnvironment) => resourceOriginOf(environment, audience));

  const resourceOrigins = new Map<UtsEnvironment, string | null>();
  function originOf(environment: UtsEnvironment): string | null {
    if (!resourceOrigins.has(environment)) {
      resourceOrigins.set(environment, resolveOrigin(environment));
    }
    return resourceOrigins.get(environment) ?? null;
  }

  function validatedPatLookup(env: Env): PatLookup {
    const patConfig = config.pat;
    return async (hash: string, signal: AbortSignal) => {
      if (patConfig === undefined) return { status: 'unavailable', retryAfterSeconds: 2 };
      try {
        const raw = await patConfig.lookup(env, hash, signal);
        const parsed = UtsPatLookupResultSchema.safeParse(raw);
        return parsed.success ? parsed.data : { status: 'unavailable', retryAfterSeconds: 2 };
      } catch {
        return { status: 'unavailable', retryAfterSeconds: 2 };
      }
    };
  }

  const verifiersByFeed = new WeakMap<
    ReturnType<typeof feedReaderSources>,
    Map<string, Verifier<boolean>>
  >();

  function verifierFor(
    environment: UtsEnvironment,
    feed: UtsFeedBinding,
    auth: UserBearerEnv['feedAuth'],
    authority = 'default'
  ): Verifier<boolean> {
    const sources = feedReaderSources(feed, auth);
    const partitionKey = `${environment}|${authority}`;
    let byPartition = verifiersByFeed.get(sources);
    const held = byPartition?.get(partitionKey);
    if (held !== undefined) return held;
    const origin = originOf(environment);
    const patConfig = config.pat;
    const pat: { workload: string; lookup: PatLookup } | undefined =
      patConfig === undefined
        ? undefined
        : {
            workload: patConfig.workload ?? audience,
            // Default fallback; every `decide()` call passes its own request-bound `patLookup`.
            lookup: async () => ({ status: 'unavailable', retryAfterSeconds: 2 }),
          };
    const verifier = createVerifier({
      audience,
      environment,
      ...(origin === null ? {} : { resourceMetadataUrl: `${origin}${RESOURCE_METADATA_PATH}` }),
      uts: {
        issuer: UTS_ENDPOINTS[environment].issuer,
        jwks: sources.jwks,
        revocation: sources.feed,
        bootstrap: sources.bootstrap,
        scopeRegistry,
        ...(pat === undefined ? {} : { pat }),
      },
    }) as Verifier<boolean>;
    if (byPartition === undefined) {
      byPartition = new Map();
      verifiersByFeed.set(sources, byPartition);
    } else if (byPartition.size >= MAX_AUTHORITY_PARTITIONS) {
      const oldest = byPartition.keys().next();
      if (oldest.done !== true) byPartition.delete(oldest.value);
    }
    byPartition.set(partitionKey, verifier);
    return verifier;
  }

  function resolveContext(
    tenant: UtsAuthRoute['tenant'],
    tokenOrg: string | null,
    requestOrg: string | null
  ):
    | { ok: true; orgId: string | null }
    | { ok: false; refusal: Extract<UtsAuthDecision, { kind: 'refused' }> } {
    const canonicalTokenOrg = tokenOrg === null ? null : tokenOrg.toLowerCase();
    // Uniform context rule: an org-bound token defaults its org when the header is omitted and
    // refuses any different org; a personal token stays personal and refuses any org header.
    if (canonicalTokenOrg !== null && requestOrg !== null && canonicalTokenOrg !== requestOrg) {
      return { ok: false, refusal: refused(403, 'org_mismatch', 'org_mismatch') };
    }
    if (canonicalTokenOrg === null && requestOrg !== null) {
      return { ok: false, refusal: refused(403, 'org_mismatch', 'personal_token_org_header') };
    }
    const effectiveOrg = canonicalTokenOrg ?? requestOrg;
    if (tenant === 'personal' && effectiveOrg !== null) {
      return { ok: false, refusal: refused(403, 'org_mismatch', 'org_forbidden') };
    }
    if (tenant === 'org' && effectiveOrg === null) {
      return { ok: false, refusal: refused(403, 'org_mismatch', 'org_required') };
    }
    return { ok: true, orgId: effectiveOrg };
  }

  async function enforceOrgPolicy(
    env: Env,
    userId: string,
    orgId: string | null,
    proof: UtsAuthOrgProof
  ): Promise<Extract<UtsAuthDecision, { kind: 'refused' }> | null> {
    if (orgId === null) return null;
    const authorizer = config.authorizeOrg;
    if (authorizer === undefined) {
      return refused(500, 'server_misconfigured', 'org_authorizer_missing');
    }
    let decision: UtsAuthOrgDecision;
    try {
      decision = await authorizer(env, { userId, orgId, proof });
    } catch {
      decision = 'unavailable';
    }
    if (decision === 'admitted') return null;
    if (decision === 'unavailable') {
      return refused(
        503,
        'organization_policy_unavailable',
        'organization_policy_unavailable',
        { 'retry-after': '2' },
        2
      );
    }
    return refused(
      403,
      decision === 'sso_required' ? 'sso_required' : 'organization_not_admitted',
      decision === 'sso_required' ? 'sso_required' : 'organization_not_admitted'
    );
  }

  return {
    audience,

    async decide<R extends keyof Routes & string>(
      input: UtsAuthRequest,
      routeName: R,
      env: Env,
      waitUntil: WaitUntil
    ): Promise<UtsAuthDecision<Routes[R]['scopes'][number]>> {
      const route = config.routes[routeName];
      const environment = utsEnvironmentOf(env.environment);
      const origin = environment === null ? null : originOf(environment);
      const metadataUrl =
        environment !== null && origin !== null && env.feed !== undefined
          ? `${origin}${RESOURCE_METADATA_PATH}`
          : null;

      const rawAuth = input.authorization;
      if (rawAuth === null || rawAuth.trim() === '') {
        return missingCredential('missing_authorization', metadataUrl);
      }
      if (rawAuth.length > MAX_AUTHORIZATION_LENGTH) {
        return challenged('oversized', metadataUrl);
      }
      const match = /^Bearer\s+(.+)$/i.exec(rawAuth.trim());
      if (match === null) {
        return challenged('malformed_authorization', metadataUrl);
      }
      const token = match[1] ?? '';

      const { orgId: requestOrg, invalid } = parseOrganizationHeader(input.organizationHeader);
      if (invalid) {
        return refused(400, 'invalid_organization', 'invalid_organization_header');
      }

      if (token.startsWith(BOT_KEY_PREFIX)) {
        return challenged('bot_key_not_supported', metadataUrl);
      }
      const isPat = token.startsWith(PAT_PREFIX);
      const authorization = `Bearer ${token}`;
      const inspection = isPat ? null : inspectBearerScope(authorization);
      if (!isPat && userBearerFamily(token, inspection?.header ?? undefined) !== 'uts') {
        return challenged('legacy_token_refused', metadataUrl);
      }
      if (environment === null || env.feed === undefined) {
        return refused(
          503,
          'authentication_unavailable',
          environment === null ? 'environment_unknown' : 'feed_missing',
          { 'retry-after': '2' },
          2
        );
      }

      const authority = config.pat?.authorityKey?.(env) ?? 'default';
      const verifier = verifierFor(environment, env.feed, env.feedAuth, authority);

      return await runWithFeedAuthWaitUntil(env.feedAuth, waitUntil, async () => {
        if (isPat) {
          if (route.allowPat !== true || config.pat === undefined) {
            return challenged('pat_not_accepted', metadataUrl);
          }
          const address = input.clientAddress ?? null;
          if (address === null || address.trim() === '') {
            return challenged('pat_client_address_missing', metadataUrl);
          }
          const patLookup = validatedPatLookup(env);
          let lastFailure: VerifyFailure | null = null;
          for (const [index, candidate] of route.scopes.entries()) {
            const result = await verifier.verify(
              authorization,
              {
                issuer: 'uts',
                scope: candidate,
                // Refresh the revocation feed at most once per decision; subsequent candidate
                // checks run against the feed snapshot just fetched.
                ...(index === 0 && route.feed === 'refresh' ? { feed: 'refresh' as const } : {}),
              },
              { waitUntil, clientAddress: address, patLookup }
            );
            if (result.ok) {
              if (result.credential !== 'pat' || result.caller.kind !== 'pat') {
                return challenged('caller_kind', metadataUrl);
              }
              const context = resolveContext(route.tenant, result.caller.org, requestOrg);
              if (!context.ok) return context.refusal;
              const orgRefusal = await enforceOrgPolicy(env, result.caller.subject, context.orgId, {
                kind: 'pat',
                tokenOrganizationId: context.orgId,
                ssoOrganizationId: result.caller.ssoOrg,
              });
              if (orgRefusal !== null) return orgRefusal;
              if (result.pat.expiresAt <= Date.now() / 1000) {
                return challenged('pat_expired', metadataUrl);
              }
              return {
                kind: 'admitted',
                credential: 'pat',
                principal: {
                  userId: result.caller.subject,
                  orgId: context.orgId,
                  scope: candidate,
                },
                pat: result.pat,
                scopes: result.caller.scopes,
                ssoOrg: result.caller.ssoOrg,
              };
            }
            lastFailure = result;
            // Continue only for per-candidate scope refusals; credential-wide failures (revoked,
            // expired, blocked, rate-limited, unavailable, wrong audience) stop immediately.
            if (
              !(
                result.status === 403 &&
                (result.reason === 'scope_mismatch' ||
                  result.reason === 'pat_not_eligible' ||
                  result.reason === 'scope_unknown')
              )
            ) {
              break;
            }
          }
          return lastFailure === null
            ? challenged('verification_failed', metadataUrl)
            : refusalFromFailure(lastFailure);
        }

        const hint = inspection?.scopeHint ?? null;
        const candidate =
          (hint !== null ? route.scopes.find(scope => scope === hint) : undefined) ??
          route.scopes[0];
        const requiresSession = route.requiresSession ?? true;
        const result = await verifier.verify(
          authorization,
          {
            issuer: 'uts',
            scope: candidate,
            requiresSession,
            ...(route.feed === 'refresh' ? { feed: 'refresh' as const } : {}),
          },
          { waitUntil, clientAddress: input.clientAddress ?? null },
          inspection ?? undefined
        );
        if (!result.ok) return refusalFromFailure(result);
        if (result.credential !== 'access_token' || result.caller.kind !== 'user') {
          return challenged('caller_kind', metadataUrl);
        }
        const { caller, claims } = result;
        if (requiresSession && caller.sessionId === null) {
          return challenged('session_required', metadataUrl);
        }
        const entry = registry(candidate);
        const workflow = claims.workflow_grant === true ? route.workflow : undefined;
        if (claims.workflow_grant === true) {
          if (
            workflow === undefined ||
            workflow.scope !== candidate ||
            entry === null ||
            !workflowScopeEligible(candidate, entry) ||
            caller.clientId !== KILO_WEB_CLIENT_ID ||
            caller.actor === null ||
            caller.actor.sub !== workflow.workload ||
            caller.actor.act !== undefined ||
            caller.actor.client_id !== undefined ||
            claims.req !== workflow.workload ||
            Object.keys(claims).some(key => !WORKFLOW_CLAIMS.has(key))
          ) {
            return challenged('delegation', metadataUrl, candidate);
          }
        } else if (!isInteractiveUserUtsGrant(claims)) {
          return challenged('delegation', metadataUrl, candidate);
        }
        const clientAllowed =
          entry !== null &&
          caller.clientId !== THIRD_PARTY_CLIENTS &&
          entry.allowedClients.includes(
            caller.clientId.startsWith('https://') ? THIRD_PARTY_CLIENTS : caller.clientId
          );
        if (!clientAllowed) {
          return challenged('client_not_allowed', metadataUrl, candidate);
        }
        const lifetimeLimit =
          workflow === undefined
            ? entry.maxLifetimeSeconds
            : Math.min(entry.maxLifetimeSeconds, UTS_WORKFLOW_TOKEN_MAX_LIFETIME_SECONDS);
        if (claims.exp - claims.iat > lifetimeLimit) {
          return challenged('lifetime', metadataUrl);
        }
        const context = resolveContext(route.tenant, caller.org, requestOrg);
        if (!context.ok) return context.refusal;
        let proof: UtsAuthOrgProof;
        if (workflow !== undefined) {
          const grantId = WorkflowGrantResponseSchema.shape.grant_id.safeParse(claims.sid);
          if (!grantId.success) return challenged('invalid_workflow_grant', metadataUrl);
          if (context.orgId === null || requestOrg === null) {
            return refused(403, 'org_mismatch', 'org_required');
          }
          proof = {
            kind: 'workflow',
            grantId: grantId.data,
            workload: workflow.workload,
            tokenOrganizationId: context.orgId,
          };
        } else {
          proof = {
            kind: 'interactive',
            amr: claims.amr,
            tokenOrganizationId: context.orgId,
            ssoOrganizationId: claims.sso_org ?? null,
          };
        }
        const orgRefusal = await enforceOrgPolicy(env, caller.subject, context.orgId, proof);
        if (orgRefusal !== null) return orgRefusal;
        if (claims.exp <= Math.floor(Date.now() / 1000)) {
          return challenged('expired', metadataUrl);
        }
        return {
          kind: 'admitted',
          credential: 'access_token',
          principal: {
            userId: caller.subject,
            orgId: context.orgId,
            scope: candidate,
          },
          claims,
          sessionId: workflow === undefined ? caller.sessionId : null,
          clientId: caller.clientId,
          ...(result.kid === undefined ? {} : { kid: result.kid }),
        };
      });
    },

    async checkTokenRecord(record, env, waitUntil, feed) {
      const environment = utsEnvironmentOf(env.environment);
      const feedBinding = env.feed;
      if (environment === null || feedBinding === undefined) {
        return { ok: false, status: 503, reason: 'revocation_unavailable' };
      }
      const authority = config.pat?.authorityKey?.(env) ?? 'default';
      return await runWithFeedAuthWaitUntil(env.feedAuth, waitUntil, () =>
        verifierFor(environment, feedBinding, env.feedAuth, authority).checkUtsTokenRecord(record, {
          waitUntil,
          feed,
        })
      );
    },

    async checkPatRecord(record, env, waitUntil, feed) {
      const environment = utsEnvironmentOf(env.environment);
      const feedBinding = env.feed;
      if (environment === null || feedBinding === undefined) {
        return { ok: false, status: 503, reason: 'revocation_unavailable' };
      }
      const authority = config.pat?.authorityKey?.(env) ?? 'default';
      return await runWithFeedAuthWaitUntil(env.feedAuth, waitUntil, () =>
        verifierFor(environment, feedBinding, env.feedAuth, authority).checkUtsPatRecord(record, {
          waitUntil,
          feed,
        })
      );
    },

    metadata(env) {
      const environment = utsEnvironmentOf(env.environment);
      const origin = environment === null ? null : originOf(environment);
      if (environment === null || origin === null || env.feed === undefined) {
        return Response.json({ error: 'not_found' }, { status: 404, headers: NO_STORE });
      }
      return Response.json(
        {
          resource: origin,
          authorization_servers: [UTS_ENDPOINTS[environment].issuer],
          bearer_methods_supported: ['header'],
          scopes_supported: [...new Set(Object.values(config.routes).flatMap(r => r.scopes))],
        },
        { headers: { 'cache-control': 'public, max-age=300' } }
      );
    },
  };
}
