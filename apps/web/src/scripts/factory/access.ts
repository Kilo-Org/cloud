import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { openFactoryDatabase } from '@/lib/factory/database';
import { changeFactoryGrant } from '@/lib/factory/grants';

export async function run(
  action?: string,
  userId?: string,
  operatorId?: string,
  ...extra: string[]
) {
  if (
    (action !== 'grant' && action !== 'revoke') ||
    !userId?.trim() ||
    !operatorId?.trim() ||
    extra.length
  ) {
    throw new Error(
      'Usage: pnpm --filter web script:run factory access <grant|revoke> <userId> <operatorId>'
    );
  }
  const { db, pool } = openFactoryDatabase(process.env.FACTORY_MIGRATION_DATABASE_URL);
  try {
    if (action === 'grant') {
      const { findUserById } = await import('@kilocode/web-shared/lib/user/find-user-by-id');
      const [user, operator] = await Promise.all([findUserById(userId), findUserById(operatorId)]);
      if (!user || isBlockedAccount(user) || !operator || isBlockedAccount(operator)) {
        throw new Error('Both the target and operator must be active Kilo users for a grant');
      }
    }

    const changed = await changeFactoryGrant(db, action, operatorId, userId);
    console.log(
      changed ? 'Factory access updated and journaled' : 'Factory access already matched'
    );
  } catch {
    throw new Error(
      'Factory access update failed; verify the target/operator and database configuration'
    );
  } finally {
    await pool.end();
  }
}
