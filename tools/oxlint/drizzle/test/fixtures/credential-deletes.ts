import {
  kilocode_users,
  passkey_credentials,
  user_auth_provider as methods,
} from '@kilocode/db/schema';
import * as schema from '@kilocode/db/schema';

declare const tx: { delete(table: unknown): { where(condition: unknown): Promise<void> } };
declare const cache: Map<string, number>;
declare const capture: boolean;
declare function load(): unknown;
declare const helpers: { deleteUserPasskeys(tx: unknown, id: string): Promise<number> };
declare function deleteUserPasskeys(tx: unknown, id: string): Promise<number>;
declare function anonymizeCloudUserData(tx: unknown, id: string, capture?: boolean): Promise<void>;
declare const sql: ((strings: TemplateStringsArray, ...values: unknown[]) => unknown) & {
  raw(text: string): unknown;
};

const passkeyTable = passkey_credentials;
const methodTable = methods;
const users = kilocode_users;

export async function credentialDeletes(userId: string) {
  await tx.delete(passkey_credentials).where(true); // reported
  await tx.delete(methods).where(true); // reported
  await tx.delete(schema.user_auth_provider).where(true); // reported
  await tx.delete(passkeyTable).where(true); // reported
  await tx.delete(methodTable).where(true); // reported
  await tx.delete(lateAlias).where(true); // reported
  {
    const methods = load();
    await tx.delete(methods).where(true); // reported
  }
  await tx.delete(schema.kilocode_users).where(true);
  await tx.delete(users).where(true);
  cache.delete('user_auth_provider');
  // oxlint-disable-next-line drizzle/credential-delete-owner -- credential-removal identity
  await tx.delete(methods).where(true);

  await deleteUserPasskeys(tx, userId); // reported
  await helpers.deleteUserPasskeys(tx, userId); // reported
  await anonymizeCloudUserData(tx, userId, false); // reported
  await anonymizeCloudUserData(tx, userId, capture); // reported
  await anonymizeCloudUserData(tx, userId);
  await anonymizeCloudUserData(tx, userId, true);
  // oxlint-disable-next-line drizzle/credential-delete-owner -- account-deleted
  await deleteUserPasskeys(tx, userId);

  sql`DELETE FROM user_auth_provider WHERE kilo_user_id = ${userId}`; // reported
  sql`delete from "public"."passkey_credentials" where kilo_user_id = ${userId}`; // reported
  sql`DELETE FROM ${methods} WHERE kilo_user_id = ${userId}`; // reported
  sql`DELETE FROM ${methodTable} WHERE kilo_user_id = ${userId}`; // reported
  sql.raw('DELETE FROM user_auth_provider'); // reported
  sql`DELETE FROM kilocode_users WHERE id = ${userId}`;
  sql`DELETE FROM ${users} WHERE id = ${userId}`;
  sql`SELECT * FROM user_auth_provider WHERE kilo_user_id = ${userId}`;
  sql`DELETE FROM user_auth_provider_archive WHERE kilo_user_id = ${userId}`;
  // oxlint-disable-next-line drizzle/credential-delete-owner -- revoke account_deleted
  sql`DELETE FROM passkey_credentials WHERE kilo_user_id = ${userId}`;
}

const lateAlias = passkey_credentials;
