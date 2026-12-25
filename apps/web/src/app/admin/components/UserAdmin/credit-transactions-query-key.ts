export function adminUserCreditTransactionsUserKey(userId: string) {
  return ['admin-user-credit-transactions', userId] as const;
}

export function adminUserCreditTransactionsPageKey(userId: string, cursor: string | null) {
  return [...adminUserCreditTransactionsUserKey(userId), cursor] as const;
}
