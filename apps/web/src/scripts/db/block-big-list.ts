import { kilocode_users } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { inArray } from 'drizzle-orm';
import { open, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ACCOUNT_BLOCK_BATCH_SIZE, blockUsersAndCloseSockets } from '@/lib/user/block';

export async function run(directory = __dirname) {
  const list = (await readFile(join(directory, 'block-list.txt'), 'utf8'))
    .split('\n')
    .map(email => email.trim())
    .filter(Boolean);

  const outputFile = await open(join(directory, 'block-log.txt'), 'w');
  try {
    for (let i = 0; i < list.length; i += ACCOUNT_BLOCK_BATCH_SIZE) {
      const emails = list.slice(i, i + ACCOUNT_BLOCK_BATCH_SIZE);
      const { blockedIds } = await blockUsersAndCloseSockets({
        where: inArray(kilocode_users.google_user_email, emails),
        reason: 'stytch-attacker-list',
      });
      const blockedUsers = await db
        .select({
          email: kilocode_users.google_user_email,
          validatedCard: kilocode_users.has_validation_novel_card_with_hold,
          used: kilocode_users.microdollars_used,
        })
        .from(kilocode_users)
        .where(inArray(kilocode_users.id, blockedIds));
      const byEmail = new Map(blockedUsers.map(user => [user.email, user]));

      const log: string[] = [];
      for (const email of emails) {
        console.log('blocking', email);
        log.push(`blocking: ${email}`);
        const user = byEmail.get(email);
        if (user) {
          const message = `blocked: ${user.email} - ${user.validatedCard} - ${user.used}`;
          log.push(message);
          console.log(message);
          byEmail.delete(email);
        } else {
          console.log('no user');
        }
      }
      await outputFile.writeFile(`${log.join('\n')}\n`);
    }
  } finally {
    await outputFile.close();
  }
}
