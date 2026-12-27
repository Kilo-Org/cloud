declare const capturedAt: string;
declare const created_at: string;
declare const statusSince: string;
declare const status_since: string;
declare const timestamp: string;
declare const data_createdAt: string;
declare const row: {
  createdAt: string;
  updatedAt: string;
  observedAt: string;
  addedAt: string;
  checkedAt: string;
  retiresOn: string;
  expiryDate: string;
  inviteDate: string;
  timestamp: string;
  data_createdAt: string;
  payload: { scheduledAt: string };
};

export const identifier = new Date(capturedAt); // reported
export const snakeCase = new Date(created_at); // reported
export const statusCamel = new Date(statusSince); // reported
export const statusSnake = new Date(status_since); // reported
export const member = new Date(row.createdAt); // reported
export const nested = new Date(row.payload.scheduledAt); // reported
export const computed = new Date(row['addedAt']); // reported
export const globalDate = new globalThis.Date(row.updatedAt); // reported
// Keep the redundant parentheses: they exercise unwrap()'s ParenthesizedExpression branch.
// prettier-ignore
export const parenthesized = new Date((row.observedAt)); // reported
export const asserted = new Date(row.updatedAt as string); // reported
export const timestampIdentifier = new Date(timestamp); // reported
export const timestampMember = new Date(row.timestamp); // reported
export const checkedAtString = new Date(row.checkedAt); // reported
export const retiresOn = new Date(row.retiresOn); // reported
export const expiryDate = new Date(row.expiryDate); // reported
export const inviteDate = new Date(row.inviteDate); // reported
export const mixedSnake = new Date(data_createdAt); // reported
export const mixedSnakeMember = new Date(row.data_createdAt); // reported
