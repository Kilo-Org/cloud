import { afterEach } from '@jest/globals';
import type { User } from '@kilocode/db/schema';
import type { dispatchAccountSecurityPush } from '@kilocode/web-shared/lib/notifications-worker-client';
import {
  deleteTransactionalEmailLogForUsers,
  insertTestUser,
} from '@kilocode/web-shared/tests/helpers/user.helper';

// Users that receive a security notice in this suite. The notice leaves an
// outbox row that references the user; a later suite in the same worker that
// deletes every user would hit it, so the rows are cleared after each test,
// while the database connection is still open.
const noticeRecipientIds: string[] = [];

export async function insertNoticeRecipient(fields: Partial<User> = {}): Promise<User> {
  const user = await insertTestUser(fields);
  noticeRecipientIds.push(user.id);
  return user;
}

afterEach(async () => {
  await deleteTransactionalEmailLogForUsers(noticeRecipientIds);
});

type DispatchAccountSecurityPushMock = {
  mock: {
    calls: Parameters<typeof dispatchAccountSecurityPush>[];
  };
};

/** The security-notice pushes sent since the last clear, as (recipient, event, origin). */
export function securityPushesSentBy(mockDispatchSecurityPush: DispatchAccountSecurityPushMock) {
  return mockDispatchSecurityPush.mock.calls.map(([push]) => ({
    recipientUserId: push.recipientUserId,
    event: push.event,
    origin: push.origin,
  }));
}
