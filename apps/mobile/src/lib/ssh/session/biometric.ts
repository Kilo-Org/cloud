import { AppState } from 'react-native';

import {
  currentKeyAccessPeriod,
  getPendingKeyAccess,
  isKeyAccessUnlocked,
  resetKeyAccess,
  setKeyAccessUnlocked,
  setPendingKeyAccess,
} from './biometric-state';

export { resetKeyAccess };

/**
 * The device-auth gate in front of a stored SSH key.
 *
 * One unlock covers every key in one foreground period: the person proved it
 * is them when they picked up the phone, and asking again per session would
 * train them to dismiss the prompt. Sending the app to the background ends the
 * period, so the next key use asks again.
 */
let watching = false;

function watchAppState(): void {
  if (watching) {
    return;
  }
  watching = true;
  AppState.addEventListener('change', state => {
    if (state === 'background') {
      resetKeyAccess();
    }
  });
}

/**
 * True when this foreground period may use a stored key. `false` covers a
 * refused prompt, a device with no enrolled biometric or passcode, and a
 * native module this build does not carry — all of which mean no key is sent.
 */
export async function requireKeyAccess(
  promptMessage: string,
  signal?: AbortSignal
): Promise<boolean> {
  watchAppState();
  const foregroundWait = waitForForeground(signal);
  if (signal?.aborted || (foregroundWait !== null && !(await foregroundWait))) {
    return false;
  }
  if (isKeyAccessUnlocked()) {
    return true;
  }
  const active = getPendingKeyAccess();
  if (active !== null) {
    return active;
  }
  const period = currentKeyAccessPeriod();
  const request = unlock(promptMessage, period);
  setPendingKeyAccess(request);
  try {
    return await request;
  } finally {
    if (getPendingKeyAccess() === request) {
      setPendingKeyAccess(null);
    }
  }
}

export function waitForForeground(signal?: AbortSignal): Promise<boolean> | null {
  if (signal?.aborted) {
    return Promise.resolve(false);
  }
  if (AppState.currentState === 'active') {
    return null;
  }
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const finish = (active: boolean) => {
    subscription.remove();
    signal?.removeEventListener('abort', abort);
    resolve(active);
  };
  const abort = () => {
    finish(false);
  };
  const subscription = AppState.addEventListener('change', state => {
    if (state === 'active') {
      finish(true);
    }
  });
  signal?.addEventListener('abort', abort, { once: true });
  return promise;
}

async function unlock(promptMessage: string, period: number): Promise<boolean> {
  try {
    // Imported inside the guard: `requireNativeModule` throws at module load
    // when the build carries no such module, so a static import would take
    // every consumer of this file down with it on an older dev client.
    const native = await import('expo-local-authentication');
    const [hardware, enrolled] = await Promise.all([
      native.hasHardwareAsync(),
      native.isEnrolledAsync(),
    ]);
    if (!hardware || !enrolled) {
      return false;
    }
    const result = await native.authenticateAsync({
      promptMessage,
      disableDeviceFallback: false,
    });
    if (currentKeyAccessPeriod() !== period || AppState.currentState === 'background') {
      return false;
    }
    setKeyAccessUnlocked(result.success);
    return result.success;
  } catch {
    return false;
  }
}
