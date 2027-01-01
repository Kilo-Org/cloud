import * as z from 'zod';

export const AdminCreditTransactionSchema = z.object({
  id: z.string(),
  amount_microdollars: z.number(),
  expiration_baseline_microdollars_used: z.number().nullable(),
  is_free: z.boolean(),
  description: z.string().nullable(),
  stripe_payment_id: z.string().nullable(),
  credit_category: z.string().nullable(),
  expiry_date: z.string().datetime().nullable(),
  paid_credit_policy: z.string().nullable().optional(),
  credit_source: z.string().nullable().optional(),
  consumed_microdollars: z.number().optional(),
  retired_microdollars: z.number().optional(),
  is_closed: z.boolean().optional(),
  can_edit_expiry: z.boolean().optional(),
  created_at: z.string().datetime(),
  created_by_kilo_user_id: z.string().nullable(),
  created_by_user_name: z.string().nullable(),
  created_by_user_email: z.string().nullable(),
});

export type AdminCreditTransaction = z.infer<typeof AdminCreditTransactionSchema>;

export const AdminCreditTransactionsSummarySchema = z.object({
  total_count: z.number(),
  total_microdollars: z.number(),
});

export type AdminCreditTransactionsSummary = z.infer<typeof AdminCreditTransactionsSummarySchema>;

export const AdminCreditTransactionsPageSchema = z.object({
  credit_transactions: z.array(AdminCreditTransactionSchema),
  next_cursor: z.string().nullable(),
  has_more: z.boolean(),
  summary: AdminCreditTransactionsSummarySchema.nullable(),
});

export type AdminCreditTransactionsPage = z.infer<typeof AdminCreditTransactionsPageSchema>;
