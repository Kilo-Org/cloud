import { isCurrentAuthEpoch } from './auth-epoch';
import { isSignOutTeardownActive } from './auth-transition-state';
import { MOBILE_USES_UTS } from './token-issuer';
import { MobileUtsError } from './uts-error';
import { chainSave } from '@/lib/hooks/save-chain';
import { readStoredValue, writeStoredValue } from './secure-store-value';

const PUSH_REGISTRATION_QUEUE = 'mobile-push-registration';
const INSTALLATION_PUSH_TOKEN_KEY = 'mobile-installation-push-registration';

export async function readRecordedInstallationPushToken(): Promise<string | null> {
  const token = await readStoredValue(INSTALLATION_PUSH_TOKEN_KEY);
  return token;
}

export async function retirePushRegistration(retire: () => Promise<void>): Promise<void> {
  await chainSave(PUSH_REGISTRATION_QUEUE, retire);
}

export async function registerPushAtEpoch<T>(
  epoch: number,
  token: string,
  register: () => Promise<T>
): Promise<T> {
  const managed = MOBILE_USES_UTS;
  const result = await chainSave(PUSH_REGISTRATION_QUEUE, async () => {
    if (managed && (!isCurrentAuthEpoch(epoch) || isSignOutTeardownActive())) {
      throw new MobileUtsError('superseded');
    }
    await writeStoredValue(INSTALLATION_PUSH_TOKEN_KEY, token).catch(() => undefined);
    if (managed && (!isCurrentAuthEpoch(epoch) || isSignOutTeardownActive())) {
      throw new MobileUtsError('superseded');
    }
    const registration = await register();
    return registration;
  });
  return result;
}
