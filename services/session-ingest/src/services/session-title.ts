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

  const { title, generated } = params.input;
  const titleIsPlaceholder = isDefaultSessionTitle(title);
  // A late or retried non-generated report can still carry the creation
  // placeholder (`New session - <timestamp>`) after the agent or a user has
  // named the session. That reporter may not know about the newer title, so
  // letting the placeholder through would reset the sidebar row to "New chat".
  // Real renames still win last-write.
  const placeholderOnly = sql`(${cli_sessions_v2.title} is null or ${cli_sessions_v2.title} ~ ${DEFAULT_SESSION_TITLE_PATTERN.source})`;

  // Re-check the stored title inside the UPDATE so the placeholder refusal is
  // atomic: a real title (user rename or generated title) that commits after
  // this request's read still wins. Without this predicate a late or retried
  // placeholder report would overwrite it via the ownership-only WHERE clause.
  const write = async (writeWhere: SQL | undefined) => {
    const [updatedRow] = await db
      .update(cli_sessions_v2)
      .set({ title, updated_at: sql`${cli_sessions_v2.updated_at}` })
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
    return updatedRow;
  };

  // Generated titles compare-and-set the stored title, and legacy interactive
  // credentials must pass organization SSO before any write, so those two
  // cases still need the stored row first.
  if (generated || params.legacyInteractive === true) {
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

    const existingIsPlaceholder = isDefaultSessionTitle(existing.title);
    if (generated && !existingIsPlaceholder) return { kind: 'refused' };
    if (!generated && !existingIsPlaceholder && titleIsPlaceholder) {
      return { kind: 'refused' };
    }

    const writeWhere = generated
      ? and(
          ownership,
          placeholderOnly,
          existing.title == null
            ? isNull(cli_sessions_v2.title)
            : eq(cli_sessions_v2.title, existing.title)
        )
      : titleIsPlaceholder
        ? and(ownership, placeholderOnly)
        : ownership;

    const updatedRow = await write(writeWhere);
    if (!updatedRow) {
      return generated || titleIsPlaceholder ? { kind: 'refused' } : { kind: 'not_found' };
    }
    return { kind: 'applied', row: updatedRow };
  }

  const writeWhere = titleIsPlaceholder ? and(ownership, placeholderOnly) : ownership;
  const updatedRow = await write(writeWhere);
  if (updatedRow) return { kind: 'applied', row: updatedRow };
  if (!titleIsPlaceholder) return { kind: 'not_found' };

  // A placeholder report can miss because the stored title is no longer a
  // placeholder. Re-read with the same accessibility predicates so an
  // accessible refusal is distinct from a missing or inaccessible session.
  const [existing] = await db
    .select({ session_id: cli_sessions_v2.session_id })
    .from(cli_sessions_v2)
    .where(ownership)
    .limit(1);
  return existing ? { kind: 'refused' } : { kind: 'not_found' };
}
