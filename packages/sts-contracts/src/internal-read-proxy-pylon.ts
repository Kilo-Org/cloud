import { z } from 'zod';
import { InternalReadProxyServiceErrorSchema } from './internal-read-proxy';
import internalReadProxyCliContract from './internal-read-proxy-cli';

/** Opaque Pylon pagination cursor, echoed back verbatim to the next page request. */
export const PylonCursorSchema = z
  .string()
  .regex(new RegExp(internalReadProxyCliContract.cursors.pylon));
/** A Pylon issue UUID or its numeric issue number. */
export const PylonIssueIdSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$|^\d{1,10}$/i);
export const PylonTimeFieldSchema = z.enum(internalReadProxyCliContract.pylonTimeFields);

export const PYLON_MAX_WINDOW_DAYS = internalReadProxyCliContract.bounds.pylon.maxWindowDays;
const PYLON_MAX_WINDOW_MS = PYLON_MAX_WINDOW_DAYS * 24 * 60 * 60 * 1000;
export const PYLON_SEARCH_DEFAULT_LIMIT =
  internalReadProxyCliContract.bounds.pylon.searchDefaultLimit;
export const PYLON_SEARCH_MAX_LIMIT = internalReadProxyCliContract.bounds.pylon.searchMaxLimit;
export const PYLON_MESSAGES_DEFAULT_LIMIT =
  internalReadProxyCliContract.bounds.pylon.messagesDefaultLimit;
export const PYLON_MESSAGES_MAX_LIMIT = internalReadProxyCliContract.bounds.pylon.messagesMaxLimit;
export const PYLON_TITLE_MAX_CHARS = 300;
export const PYLON_BODY_MAX_CHARS = 4000;
export const PYLON_MESSAGE_MAX_CHARS = 3000;

/**
 * Safe, non-identifying Pylon custom-field keys the proxy forwards; every other custom field
 * (free-form customer data) is dropped server-side.
 */
export const PYLON_ALLOWED_CUSTOM_FIELD_KEYS = [
  'campaign',
  'kiloclaw',
  'kilopass',
  'question_type',
  'priority',
  'ai_assistant_sender',
] as const;

export const PylonIssuesSearchRequestSchema = z
  .strictObject({
    startTime: z.iso.datetime(),
    endTime: z.iso.datetime(),
    timeField: PylonTimeFieldSchema.default('updated_at'),
    cursor: PylonCursorSchema.optional(),
    limit: z
      .number()
      .int()
      .min(internalReadProxyCliContract.bounds.pylon.searchMinLimit)
      .max(PYLON_SEARCH_MAX_LIMIT)
      .default(PYLON_SEARCH_DEFAULT_LIMIT),
  })
  .superRefine((value, ctx) => {
    const startMs = Date.parse(value.startTime);
    const endMs = Date.parse(value.endTime);
    if (!(endMs > startMs)) {
      ctx.addIssue({
        code: 'custom',
        message: 'endTime must be after startTime',
        path: ['endTime'],
      });
      return;
    }
    if (endMs - startMs > PYLON_MAX_WINDOW_MS) {
      ctx.addIssue({
        code: 'custom',
        message: `the window must be at most ${PYLON_MAX_WINDOW_DAYS} days`,
        path: ['startTime'],
      });
    }
  });
export type PylonIssuesSearchRequest = z.infer<typeof PylonIssuesSearchRequestSchema>;

export const PylonIssuesGetRequestSchema = z.strictObject({
  issueId: PylonIssueIdSchema,
});
export type PylonIssuesGetRequest = z.infer<typeof PylonIssuesGetRequestSchema>;

export const PylonIssuesMessagesRequestSchema = z.strictObject({
  issueId: PylonIssueIdSchema,
  limit: z
    .number()
    .int()
    .min(internalReadProxyCliContract.bounds.pylon.messagesMinLimit)
    .max(PYLON_MESSAGES_MAX_LIMIT)
    .default(PYLON_MESSAGES_DEFAULT_LIMIT),
  cursor: PylonCursorSchema.optional(),
});
export type PylonIssuesMessagesRequest = z.infer<typeof PylonIssuesMessagesRequestSchema>;

export const PylonIssueProjectionSchema = z.strictObject({
  id: z.string(),
  number: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
  latestMessageTime: z.string().nullable(),
  state: z.string(),
  source: z.string(),
  type: z.string(),
  tags: z.array(z.string()),
  customFields: z.partialRecord(z.enum(PYLON_ALLOWED_CUSTOM_FIELD_KEYS), z.string()),
  numberOfTouches: z.number().int().nonnegative(),
  title: z.string().max(PYLON_TITLE_MAX_CHARS),
  bodyText: z.string().max(PYLON_BODY_MAX_CHARS),
});
export type PylonIssueProjection = z.infer<typeof PylonIssueProjectionSchema>;

export const PylonAuthorRoleSchema = z.enum(['customer', 'agent', 'bot', 'unknown']);
export type PylonAuthorRole = z.infer<typeof PylonAuthorRoleSchema>;

export const PylonMessageProjectionSchema = z.strictObject({
  id: z.string(),
  timestamp: z.string(),
  isPrivate: z.boolean(),
  authorRole: PylonAuthorRoleSchema,
  hasAttachments: z.boolean(),
  text: z.string().max(PYLON_MESSAGE_MAX_CHARS),
});
export type PylonMessageProjection = z.infer<typeof PylonMessageProjectionSchema>;

const Ok = { status: z.literal('ok'), durationMs: z.number().int().nonnegative() };

export const PylonIssuesSearchOkSchema = z.strictObject({
  ...Ok,
  nextCursor: PylonCursorSchema.nullable(),
  issues: z.array(PylonIssueProjectionSchema),
});
export const PylonIssuesGetOkSchema = z.strictObject({
  ...Ok,
  issue: PylonIssueProjectionSchema,
});
export const PylonIssuesMessagesOkSchema = z.strictObject({
  ...Ok,
  nextCursor: PylonCursorSchema.nullable(),
  messages: z.array(PylonMessageProjectionSchema),
});

export const InternalReadProxyPylonResultSchema = z.union([
  PylonIssuesSearchOkSchema,
  PylonIssuesGetOkSchema,
  PylonIssuesMessagesOkSchema,
  InternalReadProxyServiceErrorSchema,
]);
export type InternalReadProxyPylonResult = z.infer<typeof InternalReadProxyPylonResultSchema>;
