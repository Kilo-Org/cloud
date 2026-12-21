import { z } from 'zod';

/**
 * Contracts for the user-data-export workload reading the live session stores that
 * session-ingest owns. The warehouse export cannot see these stores: `cli_sessions_v2` and
 * `session_closed_turns` live in the primary Postgres database, and transcript items live in
 * the session Durable Object with bodies offloaded to R2. The user-data-export Worker pages
 * them through a dedicated, STS-authenticated RPC on session-ingest rather than reading the
 * primary or another Worker's Durable Objects directly.
 *
 * Every request names one subject. A user subject reads only that user's rows; an
 * organization subject reads only rows carrying that organization's id and never personal
 * rows. Cursors are composite keyset positions: each page is ordered on a key that is unique
 * for the subject, so a page boundary cannot skip a row whose sort column repeats.
 */

export const USER_DATA_EXPORT_PAGE_MAX = 2_000;
export const USER_DATA_EXPORT_PAGE_DEFAULT = 500;

export const userDataExportSubjectSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('user'), kiloUserId: z.string().min(1) }),
  z.strictObject({ type: z.literal('organization'), organizationId: z.string().min(1) }),
]);
export type UserDataExportSubject = z.infer<typeof userDataExportSubjectSchema>;

/** Same shape as the export Worker's own key cursor, so adapters pass cursors through. */
export const userDataExportCursorSchema = z
  .object({ key: z.array(z.string()).min(1).max(8) })
  .strict();
export type UserDataExportCursor = z.infer<typeof userDataExportCursorSchema>;

export const userDataExportPageParamsSchema = z
  .object({
    subject: userDataExportSubjectSchema,
    cursor: userDataExportCursorSchema.nullable(),
    limit: z.number().int().positive().max(USER_DATA_EXPORT_PAGE_MAX),
  })
  .strict();
export type UserDataExportPageParams = z.infer<typeof userDataExportPageParamsSchema>;

export const cliSessionsV2ExportRowSchema = z.looseObject({
  session_id: z.string().min(1),
  kilo_user_id: z.string().min(1).optional(),
  organization_id: z.string().nullable().optional(),
});
export type CliSessionsV2ExportRow = {
  session_id: string;
  kilo_user_id?: string;
  organization_id?: string | null;
  [field: string]: unknown;
};

export const cliSessionsV2ExportPageSchema = z.looseObject({
  rows: z.array(cliSessionsV2ExportRowSchema),
  nextCursor: userDataExportCursorSchema.nullable(),
});
export type CliSessionsV2ExportPage = {
  rows: CliSessionsV2ExportRow[];
  nextCursor: UserDataExportCursor | null;
};

export const sessionClosedTurnExportRowSchema = z.looseObject({
  session_id: z.string().min(1),
  turn_message_id: z.string().min(1),
  kilo_user_id: z.string().min(1).optional(),
  organization_id: z.string().nullable().optional(),
});
export type SessionClosedTurnExportRow = {
  session_id: string;
  turn_message_id: string;
  kilo_user_id?: string;
  organization_id?: string | null;
  [field: string]: unknown;
};

export const sessionClosedTurnExportPageSchema = z.looseObject({
  rows: z.array(sessionClosedTurnExportRowSchema),
  nextCursor: userDataExportCursorSchema.nullable(),
});
export type SessionClosedTurnExportPage = {
  rows: SessionClosedTurnExportRow[];
  nextCursor: UserDataExportCursor | null;
};

/** One transcript item with its body materialized from R2 when it was offloaded. */
export const sessionTranscriptExportItemSchema = z
  .object({
    kiloUserId: z.string().min(1),
    sessionId: z.string().min(1),
    itemId: z.string().min(1),
    itemType: z.string().min(1),
    itemData: z.string(),
    ingestedAt: z.number().int().nullable(),
  })
  .strict();
export type SessionTranscriptExportItem = z.infer<typeof sessionTranscriptExportItemSchema>;

export const sessionTranscriptExportPageSchema = z
  .object({
    items: z.array(sessionTranscriptExportItemSchema),
    nextCursor: userDataExportCursorSchema.nullable(),
  })
  .strict();
export type SessionTranscriptExportPage = {
  items: SessionTranscriptExportItem[];
  nextCursor: UserDataExportCursor | null;
};

/** The RPC surface session-ingest exposes to the user-data-export workload. */
export type UserDataExportRpcMethods = {
  listCliSessionsV2Page: (
    params: UserDataExportPageParams,
    auth?: string
  ) => Promise<CliSessionsV2ExportPage>;
  listSessionClosedTurnsPage: (
    params: UserDataExportPageParams,
    auth?: string
  ) => Promise<SessionClosedTurnExportPage>;
  readSessionTranscriptsPage: (
    params: UserDataExportPageParams,
    auth?: string
  ) => Promise<SessionTranscriptExportPage>;
};
