import { isCurrentAuthEpoch } from './auth-epoch';
import { isSignOutTeardownActive } from './auth-transition-state';
import { MOBILE_USES_UTS } from './token-issuer';
import { MobileUtsError } from './uts-error';
import { chainSave } from '@/lib/hooks/save-chain';

const PUSH_REGISTRATION_QUEUE = 'mobile-push-registration';

export async function retirePushRegistration(retire: () => Promise<void>): Promise<void> {
  await chainSave(PUSH_REGISTRATION_QUEUE, retire);
}

export async function registerPushAtEpoch<T>(
  epoch: number,
  register: () => Promise<T>
): Promise<T> {
  if (!MOBILE_USES_UTS) {
    const result = await register();
    return result;
  }
  const result = await chainSave(PUSH_REGISTRATION_QUEUE, async () => {
    if (!isCurrentAuthEpoch(epoch) || isSignOutTeardownActive()) {
      throw new MobileUtsError('superseded');
    }
    const registration = await register();
    return registration;
  });
  return result;
}
