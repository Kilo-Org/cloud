import { z } from 'zod';
import { AccountImportAnswerSchema, AccountImportRequestSchema } from './subjects';
import { EnrolledAccountImportRequestSchema } from './authority-enrollment';

export const UTS_ACCOUNT_IMPORT_BATCH_PATH = '/internal/accounts/import-batch';
export const ACCOUNT_IMPORT_BATCH_MAX_ACCOUNTS = 50;
export const ACCOUNT_IMPORT_BATCH_MAX_BYTES = 512 * 1024;

const accounts = z
  .array(EnrolledAccountImportRequestSchema)
  .refine(
    rows => new Set(rows.map(row => row.app_user_id)).size === rows.length,
    'each app user id once'
  );

export const AccountImportBatchRequestSchema = z.strictObject({
  accounts: z.preprocess((value, ctx): unknown => {
    if (
      !Array.isArray(value) ||
      value.length === 0 ||
      value.length > ACCOUNT_IMPORT_BATCH_MAX_ACCOUNTS
    ) {
      ctx.addIssue({ code: 'custom', message: 'invalid batch size' });
      return z.NEVER;
    }
    return value;
  }, accounts),
});
export type AccountImportBatchRequest = z.infer<typeof AccountImportBatchRequestSchema>;

const appUserId = AccountImportRequestSchema.shape.app_user_id;
const [imported, alreadyImported, retry, refused] = AccountImportAnswerSchema.options;
const AccountImportBatchItemSchema = z.discriminatedUnion('outcome', [
  imported.extend({ app_user_id: appUserId }),
  alreadyImported.extend({ app_user_id: appUserId }),
  retry.extend({ app_user_id: appUserId }),
  refused.extend({ app_user_id: appUserId }),
]);

export const AccountImportBatchAnswerSchema = z.strictObject({
  results: z
    .array(AccountImportBatchItemSchema)
    .min(1)
    .max(ACCOUNT_IMPORT_BATCH_MAX_ACCOUNTS)
    .refine(
      rows => new Set(rows.map(row => row.app_user_id)).size === rows.length,
      'each app user id once'
    ),
});
export type AccountImportBatchAnswer = z.infer<typeof AccountImportBatchAnswerSchema>;

/** A 200 is usable only if it settles exactly this request's ids, independent of response order. */
export function validateAccountImportBatchAnswer(
  accounts: readonly { app_user_id: string }[],
  body: unknown
): AccountImportBatchAnswer | undefined {
  const parsed = AccountImportBatchAnswerSchema.safeParse(body);
  if (!parsed.success || parsed.data.results.length !== accounts.length) return undefined;
  const expected = new Set(accounts.map(account => account.app_user_id));
  for (const result of parsed.data.results) {
    if (!expected.delete(result.app_user_id)) return undefined;
    if ('account_id' in result && result.account_id !== result.app_user_id) return undefined;
  }
  return parsed.data;
}
