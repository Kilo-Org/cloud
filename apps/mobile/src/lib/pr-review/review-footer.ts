// PR-review attribution footer appended to the review summary when the
// default-on preference is enabled. The input is the running platform's OS,
// so iOS gets the iOS App Store link and every other platform (Android
// included) gets the Play Store link.

import { storeUrlForPlatform } from '@/lib/store-links';

export function buildReviewFooter(os: 'ios' | 'android' | string): string {
  if (os === 'ios') {
    return `\n\n---\nReviewed via the [Kilo iOS app](${storeUrlForPlatform(os)})`;
  }
  return `\n\n---\nReviewed via the [Kilo Android app](${storeUrlForPlatform(os)})`;
}
