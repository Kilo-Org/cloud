import { getSessionNotificationsDOStub } from '../dos/SessionNotificationsDO';
import type { Env } from '../env';
import type { SessionNotification } from './protocol';

export async function publishNotification(
  env: Env,
  userID: string,
  event: SessionNotification
): Promise<void> {
  try {
    await getSessionNotificationsDOStub(env, userID).publish({ userID, event });
  } catch (error) {
    console.error('Session sync notification delivery failed', {
      type: event.type,
      errorClass: error instanceof Error ? error.name : typeof error,
    });
  }
}
