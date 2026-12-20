import {
  audienceOfScope,
  type SandboxGrantDenial,
  type SandboxTokenDenial,
  type UtsEnvironment,
  UTS_SANDBOX_GRANT_MAX_SCOPES,
  UTS_SANDBOX_GRANT_MAX_TTL_SECONDS,
  UTS_SANDBOX_GRANT_MIN_TTL_SECONDS,
  UTS_SANDBOX_TOKEN_MAX_LIFETIME_SECONDS,
  UTS_SANDBOX_WORKLOAD,
  UTS_SCOPE_PATTERN,
} from '@kilocode/uts-contracts';
import { sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { auditEventJson } from '../audit/write';
import {
  IdentityStoreError,
  type IdentityStore,
  type IdentityStoreTransactionOptions,
  type UtsDb,
  type WaitUntil,
  createIdentityStoreSession,
} from '../db/client';
import type { FeedEntry } from '../revocation/entries';
import { liveFeedEntries } from '../revocation/store';
import { sandboxGrantBinding, type SandboxGrantBinding } from '../sso-authority/prefetch';
import {
  resolveOrgAuthorityOrNull,
  type AuthorityPorts,
  type OrgAuthorityAnswer,
} from '../sso-authority/ports';
import {
  orgAuthorityIsMember,
  orgAuthorityRole,
  orgAuthorityUnavailable,
  selectedOrgSsoRequirement,
} from '../subjects/selected-sso';

export type SandboxGrantInput = {
  accountId: string;
  orgId: string | null;
  sessionId: string;
  authorizationId: string;
  allocationId: string;
  /** A canonical scope set: strictly ascending, no repeats. */
  scopes: readonly string[];
  ttlSeconds: number;
  /** When the issue request arrived, before its caller was verified. */
  requestedAt: Date;
};

/**
 * `sso_required`: the organization requires SSO, and a sandbox grant carries no WorkOS proof, so
 * no launch under it may act for the organization.
 */
export type SandboxGrantResult =
  | { outcome: 'issued' | 'existing'; grantId: string; expiresAt: number }
  | { outcome: SandboxGrantDenial | 'scope_denied' | 'sso_required' };

export type SandboxTokenInput = { grantId: string; scope: string };

export type SandboxTokenResult =
  | {
      outcome: 'issued';
      tokenId: string;
      accountId: string;
      orgId: string | null;
      grantId: string;
      issuedAt: number;
      expiresAt: number;
    }
  | { outcome: SandboxTokenDenial | 'reset_pending' | 'sso_required' };

type SandboxEndInput = Pick<SandboxGrantInput, 'sessionId' | 'authorizationId' | 'allocationId'> & {
  environment: string;
};

export type SandboxGrantStore = {
  issue(input: SandboxGrantInput): Promise<SandboxGrantResult>;
  mint(input: SandboxTokenInput): Promise<SandboxTokenResult>;
  end(input: SandboxEndInput): Promise<FeedEntry[] | null>;
};

/** Runs `work` with the sandbox grant store of one identity-store connection. */
export type SandboxGrantAccess = <Result>(
  work: (store: SandboxGrantStore) => Promise<Result>
) => Promise<Result>;

function scopeAllowed(scope: string, role: string | null): boolean {
  return (
    scope === 'kilo-api:profile.read' ||
    scope === 'kilo-gateway:inference' ||
    (scope === 'ai-attribution:identity.read' && (role === 'owner' || role === 'member'))
  );
}

// These opaque inputs can contain arbitrary strings. Correlate them without logging their values.
function auditRef(id: string): string {
  return `sha256:${createHash('sha256').update(id).digest('hex')}`;
}

function invalidInput(): never {
  throw new IdentityStoreError('permanent', {
    sqlState: '22023',
    table: undefined,
    constraint: undefined,
    systemCode: undefined,
  });
}

function issueAuthorityOutcome(
  authority: OrgAuthorityAnswer | null,
  scopes: readonly string[]
): 'allowed' | 'membership_denied' | 'sso_required' | 'scope_denied' {
  if (!orgAuthorityIsMember(authority)) return 'membership_denied';
  if (selectedOrgSsoRequirement(authority) === 'required') return 'sso_required';
  if (scopes.some(scope => !scopeAllowed(scope, orgAuthorityRole(authority)))) {
    return 'scope_denied';
  }
  return 'allowed';
}

function mintAuthorityOutcome(
  authority: OrgAuthorityAnswer | null,
  scope: string
): 'allowed' | 'membership_denied' | 'sso_required' | 'scope_denied' | 'fenced' {
  if (authority === null) return scopeAllowed(scope, null) ? 'allowed' : 'scope_denied';
  if (authority.kind === 'unavailable') return 'fenced';
  if (!orgAuthorityIsMember(authority)) return 'membership_denied';
  if (selectedOrgSsoRequirement(authority) === 'required') return 'sso_required';
  if (!scopeAllowed(scope, orgAuthorityRole(authority))) return 'scope_denied';
  return 'allowed';
}

async function resolveBindingAuthority(
  binding: SandboxGrantBinding | null,
  ports: AuthorityPorts,
  release: () => void
): Promise<OrgAuthorityAnswer | null> {
  if (binding === null || binding.orgId === null) return null;
  release();
  return resolveOrgAuthorityOrNull(ports, binding.accountId, binding.orgId);
}

type SandboxGrantStoreConnection = Pick<IdentityStore, 'drizzle' | 'transaction'>;

function sandboxGrantStore(
  store: SandboxGrantStoreConnection,
  ports: AuthorityPorts,
  environment: UtsEnvironment,
  release: () => void
): SandboxGrantStore {
  return {
    async issue(input) {
      if (
        !Number.isInteger(input.ttlSeconds) ||
        input.ttlSeconds < UTS_SANDBOX_GRANT_MIN_TTL_SECONDS ||
        input.ttlSeconds > UTS_SANDBOX_GRANT_MAX_TTL_SECONDS ||
        input.scopes.length < 1 ||
        input.scopes.length > UTS_SANDBOX_GRANT_MAX_SCOPES ||
        input.scopes.some(
          (scope, i) => !UTS_SCOPE_PATTERN.test(scope) || (i > 0 && input.scopes[i - 1] >= scope)
        ) ||
        !/^.+:(0|[1-9][0-9]*)$/s.test(input.sessionId) ||
        [input.sessionId, input.authorizationId, input.allocationId].some(id => {
          const length = [...id].length;
          return length < 1 || length > 256;
        })
      )
        invalidInput();
      if (input.orgId !== null) release();
      const authority = await resolveOrgAuthorityOrNull(ports, input.accountId, input.orgId);
      if (authority !== null && authority.kind === 'unavailable') orgAuthorityUnavailable();
      const authorityVersion = authority === null ? undefined : authority.authorityVersion;
      const stale =
        authorityVersion === undefined
          ? sql`false`
          : sql`EXISTS (
              SELECT 1 FROM uts.subject_operations
              WHERE target = ${input.accountId} AND source_version > ${String(authorityVersion)}::bigint
            )`;
      const authorityOutcome = issueAuthorityOutcome(authority, input.scopes);
      const scopes = [...input.scopes];
      const eventId = crypto.randomUUID();
      const eventTime = new Date().toISOString();
      const eventJson = auditEventJson(
        eventId,
        {
          environment,
          type: 'ai.kilo.uts.sandbox_grant.created',
          classUid: 3002,
          activityId: 1,
          outcome: 'success',
          accountId: input.accountId,
          actor: { kind: 'workload', id: UTS_SANDBOX_WORKLOAD },
          attributes: {
            org: input.orgId,
            scopes,
            sessionRef: auditRef(input.sessionId),
            authorizationRef: auditRef(input.authorizationId),
            allocationRef: auditRef(input.allocationId),
          },
        },
        eventTime
      );
      return store.transaction<SandboxGrantResult>(async tx => {
        await tx.execute(sql`
          SELECT
            pg_advisory_xact_lock(hashtextextended('uts.sandbox_session:' || ${input.sessionId}, 0)),
            pg_advisory_xact_lock_shared(hashtextextended('uts.subject:' || ${input.accountId}::text, 0))
        `);
        const {
          rows: [row],
        } = await tx.execute<{
          outcome: string;
          grant_id: string | null;
          expires_at: number | null;
        }>(sql`
          WITH precheck AS MATERIALIZED (
            SELECT
              r.sandbox_session_id IS NOT NULL AS retired,
              EXISTS (
                SELECT 1 FROM uts.authority_holds
                WHERE subject = ${input.accountId} AND state = 'prepared'
              ) AS held,
              ${stale} AS stale,
              a.status::text AS account_status,
              coalesce(
                a.revoked_before >= least(${input.requestedAt.toISOString()}::timestamptz, now()),
                false
              ) AS subject_reset
            FROM (SELECT 1) AS anchor
            LEFT JOIN uts.retired_sandbox_sessions AS r
              ON r.sandbox_session_id = ${input.sessionId}
            LEFT JOIN uts.accounts AS a
              ON a.id = ${input.accountId}
          ),
          decision AS MATERIALIZED (
            SELECT CASE
              WHEN retired THEN 'session_conflict'
              WHEN held OR stale THEN 'fenced'
              WHEN account_status IS DISTINCT FROM 'active' THEN 'account_inactive'
              WHEN subject_reset THEN 'subject_reset'
              ELSE ${authorityOutcome}::text
            END AS outcome
            FROM precheck
          ),
          created AS (
            INSERT INTO uts.sandbox_grants (
              account_id,
              sandbox_session_id,
              authorization_id,
              allocation_id,
              allowed_scopes,
              org_id,
              expires_at
            )
            SELECT
              ${input.accountId},
              ${input.sessionId},
              ${input.authorizationId},
              ${input.allocationId},
              ${sql.param(scopes)}::uts.scope_set,
              ${input.orgId}::uuid,
              date_trunc('second', statement_timestamp()) + make_interval(secs => ${input.ttlSeconds}::integer)
            FROM decision
            WHERE decision.outcome = 'allowed'
            ON CONFLICT (sandbox_session_id) DO NOTHING
            RETURNING id, floor(extract(epoch from expires_at))::integer AS expires_at
          ),
          audited AS (
            INSERT INTO uts.audit_events (event_id, event_type, account_id, event)
            SELECT
              ${eventId}::uuid,
              'ai.kilo.uts.sandbox_grant.created',
              ${input.accountId},
              jsonb_set(
                jsonb_set(
                  ${eventJson}::jsonb,
                  '{data,attributes,grantId}',
                  to_jsonb(created.id::text)
                ),
                '{data,attributes,expiresAt}',
                to_jsonb(created.expires_at)
              )
            FROM created
          ),
          existing AS (
            SELECT
              g.id,
              floor(extract(epoch from g.expires_at))::integer AS expires_at
            FROM uts.sandbox_grants AS g
            CROSS JOIN decision
            WHERE decision.outcome = 'allowed'
              AND NOT EXISTS (SELECT 1 FROM created)
              AND g.sandbox_session_id = ${input.sessionId}
              AND g.status = 'active'
              AND g.expires_at > clock_timestamp()
              AND g.account_id = ${input.accountId}
              AND g.authorization_id = ${input.authorizationId}
              AND g.allocation_id = ${input.allocationId}
              AND g.org_id IS NOT DISTINCT FROM ${input.orgId}::uuid
              AND g.allowed_scopes = ${sql.param(scopes)}::text[]
          )
          SELECT
            CASE
              WHEN decision.outcome <> 'allowed' THEN decision.outcome
              WHEN created.id IS NOT NULL THEN 'issued'
              WHEN existing.id IS NOT NULL THEN 'existing'
              ELSE 'session_conflict'
            END AS outcome,
            coalesce(created.id, existing.id) AS grant_id,
            coalesce(created.expires_at, existing.expires_at) AS expires_at
          FROM decision
          LEFT JOIN created ON true
          LEFT JOIN existing ON true
        `);
        if (row === undefined) throw new Error('Sandbox issue returned no outcome');
        if (row.outcome === 'fenced') orgAuthorityUnavailable();
        if (row.outcome === 'issued' || row.outcome === 'existing') {
          if (row.grant_id === null || row.expires_at === null) {
            throw new Error('Sandbox issue returned no grant');
          }
          return { outcome: row.outcome, grantId: row.grant_id, expiresAt: row.expires_at };
        }
        return { outcome: row.outcome as unknown as SandboxGrantDenial };
      });
    },
    async mint(input) {
      if (!UTS_SCOPE_PATTERN.test(input.scope)) invalidInput();
      const binding = await store.drizzle(db => sandboxGrantBinding(db, input.grantId));
      if (binding !== null) {
        if (binding.status !== 'active' || binding.expired) return { outcome: 'grant_ended' };
        if (!binding.allowedScopes.includes(input.scope)) return { outcome: 'scope_not_granted' };
      }
      const authority = await resolveBindingAuthority(binding, ports, release);
      return store.transaction<SandboxTokenResult>(async tx => {
        if (binding !== null) {
          await tx.execute(
            sql`select pg_advisory_xact_lock_shared(hashtextextended('uts.subject:' || ${binding.accountId}::text, 0))`
          );
        } else {
          const { rows: located } = await tx.execute<{ locked: boolean }>(sql`
            SELECT pg_advisory_xact_lock_shared(
              hashtextextended('uts.subject:' || g.account_id::text, 0)
            ) AS locked
            FROM uts.sandbox_grants AS g
            WHERE g.id = ${input.grantId}
          `);
          if (located.length === 0) return { outcome: 'unknown_grant' };
        }

        const authorityVersion =
          authority === null || authority.kind === 'unavailable'
            ? undefined
            : authority.authorityVersion;
        const stale =
          authorityVersion === undefined
            ? sql`false`
            : sql`EXISTS (
                SELECT 1 FROM uts.subject_operations
                WHERE target = g.account_id AND source_version > ${String(authorityVersion)}::bigint
              )`;
        const authorityOutcome = mintAuthorityOutcome(authority, input.scope);
        const missingAuthority = authority === null;
        const tokenId = crypto.randomUUID();
        const eventId = crypto.randomUUID();
        const eventJson = auditEventJson(
          eventId,
          {
            environment,
            type: 'ai.kilo.uts.sandbox_token.issued',
            classUid: 6003,
            activityId: 1,
            outcome: 'success',
            accountId: binding?.accountId ?? null,
            actor: { kind: 'workload', id: UTS_SANDBOX_WORKLOAD },
            attributes: {
              grantType: 'sandbox_grant',
              tokenRefs: [tokenId],
              scopes: [input.scope],
              audiences: [audienceOfScope(input.scope)],
            },
          },
          new Date().toISOString()
        );
        const {
          rows: [grant],
        } = await tx.execute<{
          id: string;
          account_id: string;
          org_id: string | null;
          outcome: string;
          issued_at: number;
          expires_at: number;
        }>(sql`
          WITH locked AS MATERIALIZED (
            SELECT id, account_id, allowed_scopes, org_id, status, expires_at
            FROM uts.sandbox_grants
            WHERE id = ${input.grantId}
            FOR SHARE
          ),
          timing AS MATERIALIZED (
            SELECT clock_timestamp() AS now_ts
          ),
          checked AS MATERIALIZED (
            SELECT
              g.id,
              g.account_id,
              g.org_id,
              g.status::text AS status,
              g.expires_at <= timing.now_ts AS expired,
              ${input.scope}::text = ANY(g.allowed_scopes::text[]) AS scope_granted,
              a.status::text AS account_status,
              EXISTS (
                SELECT 1 FROM uts.authority_holds
                WHERE subject = g.account_id AND state = 'prepared'
              ) AS held,
              ${stale} AS stale,
              coalesce(
                to_timestamp(floor(extract(epoch from timing.now_ts))::integer) <= a.revoked_before::timestamptz,
                false
              ) AS reset_pending,
              floor(extract(epoch from timing.now_ts))::integer AS issued_at,
              least(
                floor(extract(epoch from timing.now_ts))::integer + ${UTS_SANDBOX_TOKEN_MAX_LIFETIME_SECONDS}::integer,
                floor(extract(epoch from g.expires_at))::integer
              ) AS expires_at
            FROM locked AS g
            CROSS JOIN timing
            LEFT JOIN uts.accounts AS a ON a.id = g.account_id
          ),
          decision AS MATERIALIZED (
            SELECT
              *,
              CASE
                WHEN status IS DISTINCT FROM 'active' OR expired THEN 'grant_ended'
                WHEN NOT scope_granted THEN 'scope_not_granted'
                WHEN account_status IS DISTINCT FROM 'active' THEN 'account_inactive'
                WHEN (org_id IS NOT NULL AND ${missingAuthority}::boolean)
                  OR held
                  OR stale
                  OR ${authorityOutcome}::text = 'fenced' THEN 'fenced'
                WHEN ${authorityOutcome}::text = 'membership_denied' THEN 'membership_denied'
                WHEN ${authorityOutcome}::text = 'sso_required' THEN 'sso_required'
                WHEN ${authorityOutcome}::text = 'scope_denied' THEN 'scope_not_granted'
                WHEN reset_pending THEN 'reset_pending'
                WHEN expires_at <= issued_at THEN 'grant_ended'
                ELSE 'issued'
              END AS outcome
            FROM checked
          ),
          audited AS (
            INSERT INTO uts.audit_events (event_id, event_type, account_id, event)
            SELECT
              ${eventId}::uuid,
              'ai.kilo.uts.sandbox_token.issued',
              decision.account_id,
              jsonb_set(
                ${eventJson}::jsonb,
                '{data,attributes}',
                (${eventJson}::jsonb #> '{data,attributes}')
                  || jsonb_build_object(
                    'grantId', decision.id::text,
                    'expiresAt', decision.expires_at
                  )
                  || CASE
                    WHEN decision.org_id IS NULL THEN '{}'::jsonb
                    ELSE jsonb_build_object('org', decision.org_id::text)
                  END
              )
            FROM decision
            WHERE decision.outcome = 'issued'
          )
          SELECT id, account_id, org_id, issued_at, expires_at, outcome
          FROM decision
        `);
        if (grant === undefined) return { outcome: 'unknown_grant' };
        if (grant.outcome === 'fenced') orgAuthorityUnavailable();
        if (grant.outcome === 'issued') {
          return {
            outcome: 'issued',
            tokenId,
            grantId: grant.id,
            accountId: grant.account_id,
            orgId: grant.org_id,
            issuedAt: grant.issued_at,
            expiresAt: grant.expires_at,
          };
        }
        return {
          outcome: grant.outcome as unknown as
            | SandboxTokenDenial
            | 'reset_pending'
            | 'sso_required',
        };
      });
    },
    end(input) {
      return store.transaction<FeedEntry[] | null>(async tx => {
        await tx.execute(sql`
          SELECT pg_advisory_xact_lock(
            hashtextextended('uts.sandbox_session:' || ${input.sessionId}, 0)
          )
        `);
        const eventId = crypto.randomUUID();
        const eventJson = auditEventJson(
          eventId,
          {
            environment: input.environment,
            type: 'ai.kilo.uts.grant.revoked',
            classUid: 3002,
            activityId: 2,
            outcome: 'success',
            accountId: null,
            actor: { kind: 'system', id: 'uts' },
            attributes: { reason: 'sandbox_ended' },
          },
          new Date().toISOString()
        );
        const {
          rows: [row],
        } = await tx.execute<{ mismatch: boolean; grant_id: string | null }>(sql`
          WITH locked_grant AS MATERIALIZED (
            SELECT id, authorization_id, allocation_id, status
            FROM uts.sandbox_grants
            WHERE sandbox_session_id = ${input.sessionId}
            FOR UPDATE
          ),
          precheck AS MATERIALIZED (
            SELECT
              r.sandbox_session_id IS NOT NULL AS retired,
              r.authorization_id AS retired_authorization_id,
              r.allocation_id AS retired_allocation_id,
              g.id AS grant_id,
              g.authorization_id AS grant_authorization_id,
              g.allocation_id AS grant_allocation_id,
              g.status::text AS grant_status
            FROM (SELECT 1) AS anchor
            LEFT JOIN uts.retired_sandbox_sessions AS r
              ON r.sandbox_session_id = ${input.sessionId}
            LEFT JOIN locked_grant AS g ON true
          ),
          decision AS MATERIALIZED (
            SELECT
              *,
              (
                (retired AND (
                  retired_authorization_id IS DISTINCT FROM ${input.authorizationId}
                  OR retired_allocation_id IS DISTINCT FROM ${input.allocationId}
                ))
                OR
                (grant_id IS NOT NULL AND (
                  grant_authorization_id IS DISTINCT FROM ${input.authorizationId}
                  OR grant_allocation_id IS DISTINCT FROM ${input.allocationId}
                ))
              ) AS mismatch
            FROM precheck
          ),
          tombstone AS (
            INSERT INTO uts.retired_sandbox_sessions (
              sandbox_session_id,
              authorization_id,
              allocation_id
            )
            SELECT ${input.sessionId}, ${input.authorizationId}, ${input.allocationId}
            FROM decision
            WHERE NOT retired AND NOT mismatch
            ON CONFLICT DO NOTHING
          ),
          ended AS (
            UPDATE uts.sandbox_grants AS g
            SET status = 'ended', ended_at = statement_timestamp()
            FROM decision AS d
            WHERE d.mismatch = false
              AND d.grant_id IS NOT NULL
              AND d.grant_status = 'active'
              AND g.id = d.grant_id
              AND g.status = 'active'
            RETURNING g.id, g.account_id, g.org_id
          ),
          audited AS (
            INSERT INTO uts.audit_events (event_id, event_type, account_id, event)
            SELECT
              ${eventId}::uuid,
              'ai.kilo.uts.grant.revoked',
              ended.account_id,
              jsonb_set(
                ${eventJson}::jsonb,
                '{data,attributes}',
                (${eventJson}::jsonb #> '{data,attributes}')
                  || jsonb_build_object('grantId', ended.id::text)
                  || CASE
                    WHEN ended.org_id IS NULL THEN '{}'::jsonb
                    ELSE jsonb_build_object('org', ended.org_id::text)
                  END
              )
            FROM ended
          )
          SELECT d.mismatch, d.grant_id
          FROM decision AS d
        `);
        if (row === undefined) throw new Error('Sandbox retirement returned no outcome');
        if (row.mismatch) return null;
        if (row.grant_id === null) return [];
        return liveFeedEntries(tx, 'sandbox_grant', row.grant_id);
      });
    },
  };
}

export function identityStoreSandboxGrants(
  store: IdentityStore,
  ports: AuthorityPorts,
  environment: UtsEnvironment
): SandboxGrantStore {
  return sandboxGrantStore(store, ports, environment, () => undefined);
}

/** Each call opens one identity-store connection for its work and closes it in the background. */
export function sandboxGrantAccess(
  connectionString: string,
  context: WaitUntil,
  ports: AuthorityPorts,
  environment: UtsEnvironment
): SandboxGrantAccess {
  return work => {
    const session = createIdentityStoreSession(connectionString, context);
    return session.scope(() => {
      const store: SandboxGrantStoreConnection = {
        drizzle: <Result>(run: (db: UtsDb) => PromiseLike<Result>) =>
          session.access(inner => inner.drizzle(run)),
        transaction: <Result>(
          run: (tx: UtsDb) => PromiseLike<Result>,
          options?: IdentityStoreTransactionOptions
        ) => session.access(inner => inner.transaction(run, options)),
      };
      return work(sandboxGrantStore(store, ports, environment, () => session.release()));
    });
  };
}
