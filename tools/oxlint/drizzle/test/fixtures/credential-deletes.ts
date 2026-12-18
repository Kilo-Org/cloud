import { passkey_credentials, user_auth_provider as methods } from '@kilocode/db/schema';
import * as schema from '@kilocode/db/schema';

declare const tx: { delete(table: unknown): { where(condition: unknown): Promise<void> } };
declare const cache: Map<string, number>;

export async function credentialDeletes() {
  await tx.delete(passkey_credentials).where(true);
  await tx.delete(methods).where(true);
  await tx.delete(schema.user_auth_provider).where(true);
  await tx.delete(schema.kilocode_users).where(true);
  cache.delete('user_auth_provider');
}
