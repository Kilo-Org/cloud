import { and, eq, isNull, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';

import type { WorkerDb } from '@kilocode/db/client';
import { cli_sessions_v2 } from '@kilocode/db/schema';
import { sessionTitleSchema } from '@kilocode/session-ingest-contracts';
import { activeOrganizationAccessSql } from '@kilocode/worker-utils';

import type { SessionEventDbRow } from '../session-events';
import {
  DEFAULT_SESSION_TITLE_PATTERN,
  isDefaultSessionTitle,
} from '../ingest/default-session-title';
import { checkLegacyOrganizationSso } from './legacy-organization-sso';

export { sessionTitleSchema };

export const reportSessionTitleSchema = z.object({
  title: sessionTitleSchema,
  generated: z.boolean(),
});

export type ReportedSessionTitleInput = z.infer<typeof reportSessionTitleSchema>;

export type ReportedSessionTitleResult =
  | { kind: 'not_found' }
  | { kind: 'refused' }
  | { kind: 'sso_required' }
  | { kind: 'unavailable' }
  | { kind: 'applied'; row: SessionEventDbRow };

// Characters removed by JavaScript `String.prototype.trim`, so the SQL
// placeholder predicate agrees with `isDefaultSessionTitle`. Kept as literal
// characters because PostgreSQL regexes do not interpret `\uXXXX` escapes.
const JS_TRIM_CHARACTERS =
  '\u0009\u000A\u000B\u000C\u000D\u0020\u00A0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF';

export async function applyReportedSessionTitle(
  db: Pick<WorkerDb, 'select' | 'update'>,
  params: {
    sessionId: string;
    kiloUserId: string;
    input: ReportedSessionTitleInput;
    scope?: SQL;
    connectionString?: string;
    legacyInteractive?: boolean;
    legacyOrganizationId?: string;
    legacySsoOrganizationId?: string;
  }
): Promise<ReportedSessionTitleResult> {
  const ownership = and(
    eq(cli_sessions_v2.session_id, params.sessionId),
    eq(cli_sessions_v2.kilo_user_id, params.kiloUserId),
    activeOrganizationAccessSql(cli_sessions_v2.organization_id, params.kiloUserId),
    params.legacyOrganizationId !== undefined
      ? eq(cli_sessions_v2.organization_id, params.legacyOrganizationId)
      : undefined,
    params.scope
  );

  const [existing] =
    params.legacyInteractive === true
      ? await db
          .select({
            title: cli_sessions_v2.title,
            updated_at: cli_sessions_v2.updated_at,
            organization_id: cli_sessions_v2.organization_id,
          })
          .from(cli_sessions_v2)
          .where(ownership)
          .limit(1)
      : await db
          .select({
            title: cli_sessions_v2.title,
            updated_at: cli_sessions_v2.updated_at,
          })
          .from(cli_sessions_v2)
          .where(ownership)
          .limit(1);
  if (!existing) return { kind: 'not_found' };
  if (params.legacyInteractive === true) {
    const organizationId =
      'organization_id' in existing && typeof existing.organization_id === 'string'
        ? existing.organization_id
        : null;
    if (organizationId !== null) {
      if (params.connectionString === undefined) return { kind: 'unavailable' };
      const outcome = await checkLegacyOrganizationSso({
        connectionString: params.connectionString,
        kiloUserId: params.kiloUserId,
        organizationId,
        legacyInteractive: true,
        legacyOrganizationId: params.legacyOrganizationId,
        legacySsoOrganizationId: params.legacySsoOrganizationId,
      });
      if (outcome === 'sso_required') return { kind: 'sso_required' };
      if (outcome === 'unavailable') return { kind: 'unavailable' };
    }
  }

  const { title, generated } = params.input;
  const existingIsPlaceholder = isDefaultSessionTitle(existing.title);
  if (generated && !existingIsPlaceholder) return { kind: 'refused' };
  // A late or retried non-generated report can still carry the creation
  // placeholder (`New session - <timestamp>`) after the agent or a user has
  // named the session. That reporter may not know about the newer title, so
  // letting the placeholder through would reset the sidebar row to "New chat".
  // Real renames still win last-write.
  if (!generated && !existingIsPlaceholder && isDefaultSessionTitle(title)) {
    return { kind: 'refused' };
  }

  // Re-check the stored title inside the UPDATE so the placeholder refusal is
  // atomic: a real title (user rename or generated title) that commits after
  // this request's read still wins. Without this predicate a late or retried
  // placeholder report would overwrite it via the ownership-only WHERE clause.
  // Trim the stored title with JavaScript's whitespace set to mirror
  // `isDefaultSessionTitle`, not just ASCII spaces.
  const placeholderOnly = sql`(${cli_sessions_v2.title} is null or btrim(${cli_sessions_v2.title}, ${JS_TRIM_CHARACTERS}) ~ ${DEFAULT_SESSION_TITLE_PATTERN.source})`;

  const writeWhere = generated
    ? and(
        ownership,
        placeholderOnly,
        existing.title == null
          ? isNull(cli_sessions_v2.title)
          : eq(cli_sessions_v2.title, existing.title)
      )
    : isDefaultSessionTitle(title)
      ? and(ownership, placeholderOnly)
      : ownership;

  const [updatedRow] = await db
    .update(cli_sessions_v2)
    .set({ title, updated_at: existing.updated_at })
    .where(writeWhere)
    .returning({
      session_id: cli_sessions_v2.session_id,
      created_at: cli_sessions_v2.created_at,
      updated_at: cli_sessions_v2.updated_at,
      title: cli_sessions_v2.title,
      created_on_platform: cli_sessions_v2.created_on_platform,
      organization_id: cli_sessions_v2.organization_id,
      git_url: cli_sessions_v2.git_url,
      git_branch: cli_sessions_v2.git_branch,
      parent_session_id: cli_sessions_v2.parent_session_id,
      cloud_agent_worktree_id: cli_sessions_v2.cloud_agent_worktree_id,
      status: cli_sessions_v2.status,
      status_updated_at: cli_sessions_v2.status_updated_at,
    });

  if (!updatedRow)
    return generated || isDefaultSessionTitle(title) ? { kind: 'refused' } : { kind: 'not_found' };
  return { kind: 'applied', row: updatedRow };
}
