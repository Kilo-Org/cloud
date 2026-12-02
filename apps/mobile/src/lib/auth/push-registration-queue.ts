import { isCurrentAuthEpoch } from './auth-epoch';
import { MOBILE_GUIDED_RECONNECT } from './token-issuer';
import { MobileUtsError } from './uts-error';
import { chainSave } from '@/lib/hooks/save-chain';

export const PUSH_REGISTRATION_QUEUE = 'mobile-push-registration';

export async function registerPushAtEpoch<T>(
  epoch: number,
  register: () => Promise<T>
): Promise<T> {
  if (!MOBILE_GUIDED_RECONNECT) {
    const result = await register();
    return result;
  }
  const result = await chainSave(PUSH_REGISTRATION_QUEUE, async () => {
    if (!isCurrentAuthEpoch(epoch)) {
      throw new MobileUtsError('superseded');
    }
    const registration = await register();
    return registration;
  });
  return result;
}
