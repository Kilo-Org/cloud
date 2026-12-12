import * as WebBrowser from 'expo-web-browser';
import { AppState, Platform } from 'react-native';

import { type MobileCallback, readMobileCallback } from './uts-callback';
import { MOBILE_UTS_REDIRECT } from './uts-config';

let deliver: ((url: string) => void) | undefined = undefined;

export function takeMobileUtsRedirect(url: string): boolean {
  if (url !== MOBILE_UTS_REDIRECT && !url.startsWith(`${MOBILE_UTS_REDIRECT}?`)) {
    return false;
  }
  deliver?.(url);
  return true;
}

export async function openMobileUtsBrowser(
  url: string,
  state: string,
  issuer: string
): Promise<MobileCallback> {
  if (Platform.OS === 'ios') {
    const result = await WebBrowser.openAuthSessionAsync(url, MOBILE_UTS_REDIRECT);
    if (result.type !== 'success') {
      return null;
    }
    return readMobileCallback(result.url, state, issuer) ?? { kind: 'refused' };
  }
  // As with remote MCP, Android's custom tab delivers its callback via the native intent.
  if (deliver !== undefined) {
    throw new Error('A mobile authorization is already in progress');
  }
  const redirect = Promise.withResolvers<MobileCallback>();
  deliver = urlFromIntent => {
    const result = readMobileCallback(urlFromIntent, state, issuer);
    if (result !== null) {
      redirect.resolve(result);
    }
  };
  let timer: ReturnType<typeof setTimeout> | undefined = undefined;
  const subscription = AppState.addEventListener('change', next => {
    if (next === 'active') {
      timer ??= setTimeout(() => {
        redirect.resolve(null);
      }, 1500);
    }
  });
  try {
    const result = await WebBrowser.openBrowserAsync(url);
    if (result.type !== WebBrowser.WebBrowserResultType.OPENED) {
      return null;
    }
    return await redirect.promise;
  } finally {
    deliver = undefined;
    clearTimeout(timer);
    subscription.remove();
  }
}
