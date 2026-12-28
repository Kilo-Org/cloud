import { ANDROID_PACKAGE_NAME } from '@kilocode/app-shared/universal-links';

export const APP_STORE_URL = 'https://apps.apple.com/app/id6761193135';
export const PLAY_STORE_URL = `https://play.google.com/store/apps/details?id=${ANDROID_PACKAGE_NAME}`;

export function storeUrlForPlatform(os: string): string {
  return os === 'ios' ? APP_STORE_URL : PLAY_STORE_URL;
}

export function reviewUrlForPlatform(os: string): string {
  return os === 'ios' ? `${APP_STORE_URL}?action=write-review` : PLAY_STORE_URL;
}
