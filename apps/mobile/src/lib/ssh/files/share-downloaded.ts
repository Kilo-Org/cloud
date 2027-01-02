import { announcingToast } from '@/lib/a11y/announcing-toast';
import { shareLocalFile } from '@/lib/share-remote-file';
import { registerTempFile } from '@/lib/temp-file-registry';

/** Registers a downloaded copy with the temp-file reaper and opens the share sheet. */
export async function shareDownloadedFile(uri: string, failureMessage: string): Promise<void> {
  try {
    registerTempFile(uri);
    await shareLocalFile(uri);
  } catch {
    announcingToast.error(failureMessage);
  }
}
