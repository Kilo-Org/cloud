import { parseCloudAgentSandboxAttachmentUrl } from '@kilocode/app-shared/cloud-agent';
import { i18n } from '@/i18n';

import { isMarkdownPath } from './read-tool-markdown';

/** A cloud-agent attachment reference parsed from the wrapper's sandbox URL. */
export type CloudAgentAttachmentRef = { messageUuid: string; filename: string };

export function parseCloudAgentAttachmentUrl(url: string): CloudAgentAttachmentRef | undefined {
  const parsed = parseCloudAgentSandboxAttachmentUrl(url);
  return parsed ? { messageUuid: parsed.messageUuid, filename: parsed.filename } : undefined;
}

export type FilePartKind = 'image' | 'video' | 'markdown' | 'other';

export function isMarkdownFilePart(filename: string | undefined): boolean {
  return isMarkdownPath(filename ?? '');
}

export function getFilePartKind(input: { mime: string; filename?: string }): FilePartKind {
  if (input.mime.startsWith('image/')) {
    return 'image';
  }
  if (input.mime.startsWith('video/')) {
    return 'video';
  }
  if (isMarkdownFilePart(input.filename)) {
    return 'markdown';
  }
  return 'other';
}

function hasName(filename: string | undefined): filename is string {
  return filename !== undefined && filename.trim() !== '';
}

export function getFilePartAccessibilityLabel(kind: FilePartKind, filename?: string): string {
  if (kind === 'image') {
    // An image with no name — a photo attached to a chat — is named as an
    // image, never as the generic "File" the other kinds fall back to.
    return hasName(filename)
      ? i18n.t('agentChat.filePart.openFullScreen', { name: filename })
      : i18n.t('agentChat.filePart.viewImage');
  }
  // i18n-dup-ok: prReview.overview.file_* is a numeral count unit ('1 file'), which
  // languages inflect by number; this key is the standalone noun label.
  const name = hasName(filename) ? filename : i18n.t('common.file');
  if (kind === 'markdown') {
    return i18n.t('agentChat.filePart.preview', { name });
  }
  // 'video' lands here: the player's own fullscreen control is what "Open"
  // names, and the app has no video-specific copy to add.
  return i18n.t('common.open', { name });
}
