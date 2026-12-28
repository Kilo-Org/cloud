import { sql, type SQL } from 'drizzle-orm';

/**
 * Single source of truth for advisory lock namespace prefixes. PostgreSQL functions in
 * `services/uts/migrations` acquire some of the same locks, so every prefix here must stay
 * byte-for-byte identical to those SQL literals; callers share these helpers instead of
 * spelling prefixes themselves.
 */
export const advisoryLockNamespaces = {
  subject: 'uts.subject:',
  organization: 'uts.organization:',
  ssoDomain: 'uts.sso_domain:',
  primaryEmail: 'uts.primary_email:',
  orgBotKeys: 'uts.org_bot_keys:',
  sandboxSession: 'uts.sandbox_session:',
  issuance: 'uts.issuance:',
  worktreeRuntimeGrant: 'worktree_runtime_grant:',
  workspaceSidebarGrant: 'workspace_sidebar_grant:',
  botRuntime: 'bot_runtime:',
  oidcPolicy: 'oidc_policy:',
} as const;

export type AdvisoryLockNamespace = keyof typeof advisoryLockNamespaces;

export type AdvisoryLockMode = 'shared' | 'exclusive';

function namespaceLiteral(namespace: AdvisoryLockNamespace): SQL {
  return sql.raw(`'${advisoryLockNamespaces[namespace]}'`);
}

/** `hashtextextended('<namespace>' || <key>, 0)` with the namespace as an inline SQL literal. */
export function advisoryLockExpression(namespace: AdvisoryLockNamespace, key: SQL): SQL {
  return sql`hashtextextended(${namespaceLiteral(namespace)} || ${key}, 0)`;
}

export function advisoryLockSql(
  namespace: AdvisoryLockNamespace,
  key: SQL,
  mode: AdvisoryLockMode = 'exclusive'
): SQL {
  const expression = advisoryLockExpression(namespace, key);
  return mode === 'shared'
    ? sql`pg_advisory_xact_lock_shared(${expression})`
    : sql`pg_advisory_xact_lock(${expression})`;
}

export function advisoryTryLockSharedSql(namespace: AdvisoryLockNamespace, key: SQL): SQL {
  return sql`pg_try_advisory_xact_lock_shared(${advisoryLockExpression(namespace, key)})`;
}

export function advisoryTryLockSql(namespace: AdvisoryLockNamespace, key: SQL): SQL {
  return sql`pg_try_advisory_xact_lock(${advisoryLockExpression(namespace, key)})`;
}

/** The 32-bit `hashtext` variant used by the OIDC policy create lock. */
export function advisoryHashLockSql(namespace: AdvisoryLockNamespace, key: SQL): SQL {
  return sql`pg_advisory_xact_lock(hashtext(${namespaceLiteral(namespace)} || ${key}))`;
}

/**
 * The issuance lock hashes one text key as a single bound parameter, kept that way so its
 * statement text and parameter order stay identical.
 */
export function issuanceLockSql(kind: 'code' | 'grant', accountId: string): SQL {
  const key = `${advisoryLockNamespaces.issuance}${kind}:${accountId}`;
  return sql`pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
}
