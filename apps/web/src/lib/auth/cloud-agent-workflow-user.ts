import { eq } from 'drizzle-orm';
import { kilocode_users, type User } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';

export async function prepareCloudAgentWorkflowUser(user: User): Promise<User> {
  if (user.api_token_pepper !== null) {
    return user;
  }

  // Reload null snapshots from the primary without revoking existing credentials.
  // Another issuer or revocation may have assigned a pepper since this user was loaded.
  const [currentUser] = await db
    .select()
    .from(kilocode_users)
    .where(eq(kilocode_users.id, user.id));
  if (!currentUser) throw new Error(`User ${user.id} not found`);
  return currentUser;
}
