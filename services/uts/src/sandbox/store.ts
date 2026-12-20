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
import { auditInsertRowForAttributes, writeAuditEvent } from '../audit/write';
import {
  IdentityStoreError,
  type IdentityStore,
  type WaitUntil,
  withIdentityStore,
} from '../db/client';
import type { FeedEntry } from '../revocation/entries';
import { liveFeedEntries } from '../revocation/store';
import { sandboxGrantBinding } from '../sso-authority/prefetch';
import { resolveOrgAuthorityOrNull, type AuthorityPorts } from '../sso-authority/ports';
import {
  authorityForBoundRow,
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

/** Runs one phase of sandbox work on an identity-store connection. */
type SandboxStoreRun = <Result>(work: (store: IdentityStore) => Promise<Result>) => Promise<Result>;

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

function mintTransaction(
  store: IdentityStore,
  binding: { accountId: string; orgId: string | null } | null,
  authority: Awaited<ReturnType<typeof resolveOrgAuthorityOrNull>>,
  input: SandboxTokenInput,
  environment: UtsEnvironment
): Promise<SandboxTokenResult> {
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
    const {
      rows: [grant],
    } = await tx.execute<{
      id: string;
      account_id: string;
      allowed_scopes: string[];
      org_id: string | null;
      status: string;
      expired: boolean;
      account_status: string | null;
      held: boolean;
      hold_saved_status: string | null;
      stale: boolean;
      reset_pending: boolean;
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
      )
      SELECT
        g.id,
        g.account_id,
        g.allowed_scopes,
        g.org_id,
        g.status::text AS status,
        g.expires_at <= timing.now_ts AS expired,
        a.status::text AS account_status,
        h.intent_id IS NOT NULL AS held,
        h.saved_status::text AS hold_saved_status,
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
      LEFT JOIN uts.authority_holds AS h
        ON h.subject = g.account_id AND h.state = 'prepared'
    `);
    if (grant === undefined) return { outcome: 'unknown_grant' };
    if (grant.status !== 'active' || grant.expired !== false) return { outcome: 'grant_ended' };
    if (!grant.allowed_scopes.includes(input.scope)) return { outcome: 'scope_not_granted' };
    // A prepared hold masks an active account as blocked; its fence below answers retryable
    // instead of turning that transient hold into a terminal refusal.
    const maskedByPreparedHold =
      grant.account_status === 'blocked' &&
      grant.held === true &&
      grant.hold_saved_status === 'active';
    if (grant.account_status !== 'active' && !maskedByPreparedHold)
      return { outcome: 'account_inactive' };
    authorityForBoundRow(grant.org_id, authority);
    if (grant.held === true || grant.stale === true) orgAuthorityUnavailable();
    if (!orgAuthorityIsMember(authority)) return { outcome: 'membership_denied' };
    if (selectedOrgSsoRequirement(authority) === 'required') return { outcome: 'sso_required' };
    if (!scopeAllowed(input.scope, orgAuthorityRole(authority)))
      return { outcome: 'scope_not_granted' };
    if (grant.reset_pending === true) return { outcome: 'reset_pending' };
    if (grant.expires_at <= grant.issued_at) return { outcome: 'grant_ended' };
    const tokenId = crypto.randomUUID();
    await writeAuditEvent(tx, {
      environment,
      type: 'ai.kilo.uts.sandbox_token.issued',
      classUid: 6003,
      activityId: 1,
      outcome: 'success',
      accountId: grant.account_id,
      actor: { kind: 'workload', id: UTS_SANDBOX_WORKLOAD },
      attributes: {
        grantType: 'sandbox_grant',
        grantId: grant.id,
        org: grant.org_id,
        tokenRefs: [tokenId],
        scopes: [input.scope],
        audiences: [audienceOfScope(input.scope)],
        expiresAt: grant.expires_at,
      },
    });
    return {
      outcome: 'issued',
      tokenId,
      grantId: grant.id,
      accountId: grant.account_id,
      orgId: grant.org_id,
      issuedAt: grant.issued_at,
      expiresAt: grant.expires_at,
    };
  });
}

function sandboxGrants(
  run: SandboxStoreRun,
  ports: AuthorityPorts,
  environment: UtsEnvironment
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
      const authority = await resolveOrgAuthorityOrNull(ports, input.accountId, input.orgId);
      const authorityVersion =
        authority === null || authority.kind === 'unavailable'
          ? undefined
          : authority.authorityVersion;
      const stale =
        authorityVersion === undefined
          ? sql`false`
          : sql`EXISTS (SELECT 1 FROM uts.subject_operations WHERE target = i.account_id AND source_version > ${String(authorityVersion)}::bigint)`;
      // Database refusals precede authority denials, so the combined statement evaluates the
      // authority answer only in its verdict's final branch after the precheck.
      const authorityOutcome =
        authority === null || authority.kind === 'member'
          ? selectedOrgSsoRequirement(authority) === 'required'
            ? 'sso_required'
            : input.scopes.some(scope => !scopeAllowed(scope, orgAuthorityRole(authority)))
              ? 'scope_denied'
              : 'ok'
          : authority.kind === 'unavailable'
            ? 'fenced'
            : 'membership_denied';
      const scopes = [...input.scopes];
      const scopesParam = sql.param(scopes);
      const eventId = crypto.randomUUID();
      const auditRow = auditInsertRowForAttributes(
        eventId,
        {
          environment,
          type: 'ai.kilo.uts.sandbox_grant.created',
          classUid: 3002,
          activityId: 1,
          outcome: 'success',
          accountId: sql`i.account_id`,
          actor: { kind: 'workload', id: UTS_SANDBOX_WORKLOAD },
        },
        sql`jsonb_build_object('grantId', c.id, 'org', i.org_id, 'scopes', to_jsonb(${scopesParam}::uts.scope_set),
          'sessionRef', ${auditRef(input.sessionId)}::text, 'authorizationRef', ${auditRef(input.authorizationId)}::text,
          'allocationRef', ${auditRef(input.allocationId)}::text, 'expiresAt', c.expires_at)`
      );
      return run(store =>
        store.transaction<SandboxGrantResult>(async tx => {
          await tx.execute(sql`
            SELECT
              pg_advisory_xact_lock(hashtextextended('uts.sandbox_session:' || ${input.sessionId}, 0)),
              pg_advisory_xact_lock_shared(hashtextextended('uts.subject:' || ${input.accountId}::text, 0))
          `);
          const {
            rows: [result],
          } = await tx.execute<{
            precheck_outcome: string;
            created_grant_id: string | null;
            created_expires_at: number | null;
            existing_grant_id: string | null;
            existing_expires_at: number | null;
          }>(sql`
            WITH inp AS MATERIALIZED (
              SELECT ${input.accountId}::text AS account_id, ${input.orgId}::uuid AS org_id,
                ${input.sessionId}::text AS session_id, ${input.authorizationId}::text AS authorization_id,
                ${input.allocationId}::text AS allocation_id,
                ${input.requestedAt.toISOString()}::timestamptz AS requested_at
            ),
            precheck AS MATERIALIZED (
              SELECT i.account_id, i.org_id, i.session_id, i.authorization_id, i.allocation_id,
                r.sandbox_session_id IS NOT NULL AS retired,
                EXISTS (SELECT 1 FROM uts.authority_holds WHERE subject = i.account_id AND state = 'prepared') AS held,
                ${stale} AS stale,
                a.status::text AS account_status,
                coalesce(a.revoked_before >= least(i.requested_at, now()), false) AS subject_reset
              FROM inp AS i
              LEFT JOIN uts.retired_sandbox_sessions AS r ON r.sandbox_session_id = i.session_id
              LEFT JOIN uts.accounts AS a ON a.id = i.account_id
            ),
            verdict AS MATERIALIZED (
              SELECT p.*, CASE WHEN retired THEN 'session_conflict' WHEN held OR stale THEN 'fenced' WHEN account_status IS DISTINCT FROM 'active' THEN 'account_inactive' WHEN subject_reset THEN 'subject_reset' ELSE ${authorityOutcome}::text END AS outcome
              FROM precheck AS p
            ),
            created AS (
              INSERT INTO uts.sandbox_grants (account_id, sandbox_session_id, authorization_id, allocation_id, allowed_scopes, org_id, expires_at)
              SELECT v.account_id, v.session_id, v.authorization_id, v.allocation_id, ${scopesParam}::uts.scope_set, v.org_id,
                date_trunc('second', statement_timestamp()) + make_interval(secs => ${input.ttlSeconds}::integer)
              FROM verdict AS v WHERE v.outcome = 'ok'
              ON CONFLICT (sandbox_session_id) DO NOTHING
              RETURNING id, floor(extract(epoch from expires_at))::integer AS expires_at
            ),
            audited AS (
              INSERT INTO uts.audit_events (event_id, event_type, account_id, event)
              SELECT ${auditRow} FROM created AS c CROSS JOIN inp AS i
              RETURNING event_id
            ),
            existing AS (
              SELECT g.id AS grant_id, floor(extract(epoch from g.expires_at))::integer AS expires_at
              FROM uts.sandbox_grants AS g CROSS JOIN verdict AS v
              WHERE v.outcome = 'ok' AND NOT EXISTS (SELECT 1 FROM created)
                AND g.sandbox_session_id = v.session_id AND g.status = 'active'
                AND g.expires_at > clock_timestamp() AND g.account_id = v.account_id
                AND g.authorization_id = v.authorization_id AND g.allocation_id = v.allocation_id
                AND g.org_id IS NOT DISTINCT FROM v.org_id AND g.allowed_scopes = ${scopesParam}::uts.scope_set
            )
            SELECT verdict.outcome AS precheck_outcome, created.id AS created_grant_id,
              created.expires_at AS created_expires_at, existing.grant_id AS existing_grant_id,
              existing.expires_at AS existing_expires_at
            FROM verdict LEFT JOIN created ON true LEFT JOIN existing ON true
          `);
          if (result === undefined)
            throw new Error('Sandbox grant issue combined statement returned no row');
          if (result.precheck_outcome === 'fenced') orgAuthorityUnavailable();
          if (result.precheck_outcome === 'session_conflict')
            return { outcome: 'session_conflict' };
          if (result.precheck_outcome === 'account_inactive')
            return { outcome: 'account_inactive' };
          if (result.precheck_outcome === 'subject_reset') return { outcome: 'subject_reset' };
          if (result.precheck_outcome === 'membership_denied')
            return { outcome: 'membership_denied' };
          if (result.precheck_outcome === 'sso_required') return { outcome: 'sso_required' };
          if (result.precheck_outcome === 'scope_denied') return { outcome: 'scope_denied' };
          if (result.created_grant_id !== null)
            return {
              outcome: 'issued',
              grantId: result.created_grant_id,
              expiresAt: Number(result.created_expires_at),
            };
          if (result.existing_grant_id !== null)
            return {
              outcome: 'existing',
              grantId: result.existing_grant_id,
              expiresAt: Number(result.existing_expires_at),
            };
          return { outcome: 'session_conflict' };
        })
      );
    },
    async mint(input) {
      if (!UTS_SCOPE_PATTERN.test(input.scope)) invalidInput();
      const first = await run(async store => {
        const binding = await store.drizzle(db => sandboxGrantBinding(db, input.grantId));
        if (binding !== null) {
          if (binding.status !== 'active' || binding.expired)
            return { phase: 'result', result: { outcome: 'grant_ended' } } as const;
          if (!binding.allowedScopes.includes(input.scope))
            return { phase: 'result', result: { outcome: 'scope_not_granted' } } as const;
        }
        if (binding === null || binding.orgId === null) {
          return {
            phase: 'result',
            result: await mintTransaction(store, binding, null, input, environment),
          } as const;
        }
        return { phase: 'binding', binding } as const;
      });
      if (first.phase === 'result') return first.result;

      const { binding } = first;
      const authority = await resolveOrgAuthorityOrNull(ports, binding.accountId, binding.orgId);
      // mintTransaction applies the authority answer after the database refusal checks, so a
      // stale or held grant retries and an account blocked outside a hold still refuses first.
      return run(store => mintTransaction(store, binding, authority, input, environment));
    },
    end(input) {
      const eventId = crypto.randomUUID();
      const auditRow = auditInsertRowForAttributes(
        eventId,
        {
          environment: input.environment,
          type: 'ai.kilo.uts.grant.revoked',
          classUid: 3002,
          activityId: 2,
          outcome: 'success',
          accountId: sql`u.account_id`,
          actor: { kind: 'system', id: 'uts' },
        },
        sql`jsonb_build_object('grantId', u.id, 'reason', 'sandbox_ended', 'org', u.org_id)`
      );
      return run(store =>
        store.transaction<FeedEntry[] | null>(async tx => {
          await tx.execute(sql`
            SELECT pg_advisory_xact_lock(
              hashtextextended('uts.sandbox_session:' || ${input.sessionId}, 0)
            )
          `);
          const {
            rows: [row],
          } = await tx.execute<{
            grant_id: string | null;
            binding_mismatch: boolean;
          }>(sql`
            WITH locked_grant AS MATERIALIZED (
              SELECT id, authorization_id, allocation_id, status FROM uts.sandbox_grants
              WHERE sandbox_session_id = ${input.sessionId} FOR UPDATE
            ),
            inp AS MATERIALIZED (
              SELECT ${input.sessionId}::text AS session_id, ${input.authorizationId}::text AS authorization_id,
                ${input.allocationId}::text AS allocation_id
            ),
            precheck AS MATERIALIZED (
              SELECT r.sandbox_session_id IS NOT NULL AS retired,
                r.authorization_id AS retired_authorization_id, r.allocation_id AS retired_allocation_id,
                g.id AS grant_id, g.authorization_id AS grant_authorization_id,
                g.allocation_id AS grant_allocation_id, g.status::text AS grant_status,
                i.session_id AS input_session_id, i.authorization_id AS input_authorization_id,
                i.allocation_id AS input_allocation_id
              FROM inp AS i
              LEFT JOIN uts.retired_sandbox_sessions AS r ON r.sandbox_session_id = i.session_id
              LEFT JOIN locked_grant AS g ON true
            ),
            verdict AS MATERIALIZED (
              SELECT p.*, (
                (p.retired AND (p.retired_authorization_id IS DISTINCT FROM p.input_authorization_id OR p.retired_allocation_id IS DISTINCT FROM p.input_allocation_id))
                OR (p.grant_id IS NOT NULL AND (p.grant_authorization_id IS DISTINCT FROM p.input_authorization_id OR p.grant_allocation_id IS DISTINCT FROM p.input_allocation_id))
              ) AS binding_mismatch
              FROM precheck AS p
            ),
            retired_insert AS (
              INSERT INTO uts.retired_sandbox_sessions (sandbox_session_id, authorization_id, allocation_id)
              SELECT input_session_id, input_authorization_id, input_allocation_id FROM verdict
              WHERE NOT binding_mismatch AND NOT retired
              ON CONFLICT DO NOTHING
              RETURNING sandbox_session_id
            ),
            updated AS (
              UPDATE uts.sandbox_grants AS g
              SET status = 'ended', ended_at = statement_timestamp()
              WHERE g.id = (
                SELECT grant_id FROM verdict
                WHERE NOT binding_mismatch AND grant_id IS NOT NULL AND grant_status = 'active'
              )
                AND g.status = 'active'
              RETURNING g.id, g.account_id, g.org_id
            ),
            audited AS (
              INSERT INTO uts.audit_events (event_id, event_type, account_id, event)
              SELECT ${auditRow} FROM updated AS u
              RETURNING event_id
            )
            SELECT verdict.grant_id AS grant_id, verdict.binding_mismatch AS binding_mismatch
            FROM verdict
          `);
          if (row === undefined) throw new Error('Sandbox retirement statement returned no row');
          if (row.binding_mismatch) return null;
          if (row.grant_id === null) return [];
          return liveFeedEntries(tx, 'sandbox_grant', row.grant_id);
        })
      );
    },
  };
}

export function identityStoreSandboxGrants(
  store: IdentityStore,
  ports: AuthorityPorts,
  environment: UtsEnvironment
): SandboxGrantStore {
  return sandboxGrants(work => work(store), ports, environment);
}

/** Each call opens one identity-store connection for its work and closes it in the background. */
export function sandboxGrantAccess(
  connectionString: string,
  context: WaitUntil,
  ports: AuthorityPorts,
  environment: UtsEnvironment
): SandboxGrantAccess {
  return work =>
    work(
      sandboxGrants(
        phase => withIdentityStore(connectionString, context, phase),
        ports,
        environment
      )
    );
}
