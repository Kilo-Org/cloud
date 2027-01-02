import { displaySafeText } from '@kilocode/app-shared/display-text';

import { isolateLtrBidiText } from '@/lib/bidi';

/** Text a backup carries, on one line and unable to reorder what stands around it. */
export function untrustedBackupText(text: string): string {
  return isolateLtrBidiText(displaySafeText(text));
}
