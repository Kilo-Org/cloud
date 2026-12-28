export const adminUserCreditTransactionsQueryKey = (userId: string, cursor?: string | null) =>
  cursor === undefined
    ? (['admin-user-credit-transactions', userId] as const)
    : (['admin-user-credit-transactions', userId, cursor] as const);
