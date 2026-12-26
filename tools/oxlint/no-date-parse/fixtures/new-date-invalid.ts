declare const capturedAt: string;
declare const created_at: string;
declare const statusSince: string;
declare const status_since: string;
declare const row: {
  createdAt: string;
  updatedAt: string;
  observedAt: string;
  addedAt: string;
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
export const parenthesized = new Date(row.observedAt); // reported
export const asserted = new Date(row.updatedAt as string); // reported
