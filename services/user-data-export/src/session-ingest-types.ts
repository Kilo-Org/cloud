import type { ExportCursor } from './contracts';

/**
 * Wire shapes for session-ingest's dedicated user-data-export RPC. They mirror
 * `@kilocode/session-ingest-contracts` across the Worker boundary; the export Worker keeps
 * its own consumer view so its bundled dependencies stay unchanged.
 */

export const CLI_SESSIONS_V2_EXPORT_FIELDS = [
  'session_id',
  'version',
  'title',
  'public_id',
  'parent_session_id',
  'profile_id',
  'cloud_agent_session_id',
  'cloud_agent_session_scope_id',
  'cloud_agent_worktree_id',
  'ingest_scope_revision',
  'created_on_platform',
  'git_url',
  'git_branch',
  'platform',
  'pr_url',
  'pr_number',
  'pr_head_ref',
  'pr_head_sha',
  'pr_link_verified_at',
  'status',
  'status_updated_at',
  'status_transition_id',
  'last_activity_at',
  'total_cost_microdollars',
  'live_summary',
  'briefing_excerpt',
  'briefing_excerpt_scope_changed_at',
  'created_at',
  'updated_at',
] as const;

export const SESSION_CLOSED_TURN_EXPORT_FIELDS = [
  'session_id',
  'turn_message_id',
  'closed_at',
  'reason',
  'requested_model',
  'auto',
  'continuation_message_ids',
] as const;

export type UserDataExportSubject =
  | { type: 'user'; kiloUserId: string }
  | { type: 'organization'; organizationId: string };

export type UserDataExportPageParams = {
  subject: UserDataExportSubject;
  cursor: ExportCursor | null;
  limit: number;
};

export type CliSessionsV2ExportRow = {
  session_id: string;
  kilo_user_id?: string;
  organization_id?: string | null;
  [field: string]: unknown;
};

export type CliSessionsV2ExportPage = {
  rows: CliSessionsV2ExportRow[];
  nextCursor: ExportCursor | null;
};

export type SessionClosedTurnExportRow = {
  session_id: string;
  turn_message_id: string;
  kilo_user_id?: string;
  organization_id?: string | null;
  [field: string]: unknown;
};

export type SessionClosedTurnExportPage = {
  rows: SessionClosedTurnExportRow[];
  nextCursor: ExportCursor | null;
};

export type SessionTranscriptExportItem = {
  kiloUserId: string;
  sessionId: string;
  itemId: string;
  itemType: string;
  itemData: string;
  ingestedAt: number | null;
};

export type SessionTranscriptExportPage = {
  items: SessionTranscriptExportItem[];
  nextCursor: ExportCursor | null;
};
