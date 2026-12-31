import { i18n } from '@/i18n';
import { type ShareFailureKind } from '@/lib/share-remote-file';
import { assertSurfaceFailureHandled } from '@/lib/surface-feedback';

/**
 * Localized copy for a failed file-part share on attachment surfaces.
 */
export function selectFilePartShareFailureMessage(kind: ShareFailureKind): string {
  switch (kind) {
    case 'sharing-unavailable': {
      return i18n.t('agentChat.filePart.sharingUnavailable');
    }
    case 'file-unavailable': {
      return i18n.t('common.fileUnavailable');
    }
    case 'retry': {
      return i18n.t('agentChat.filePart.shareFailedRetry');
    }
    case 'general': {
      return i18n.t('agentChat.filePart.shareFailed');
    }
    default: {
      return assertSurfaceFailureHandled(kind);
    }
  }
}

/**
 * Localized copy for a failed share, keyed by what the user can do about it.
 * The fallback stays lazy so only the retry/general outcomes evaluate it.
 */
export function selectShareFailureMessage(
  kind: ShareFailureKind,
  fallbackMessage: () => string
): string {
  switch (kind) {
    case 'sharing-unavailable': {
      return i18n.t('organization.invoices.sharingUnavailable');
    }
    case 'file-unavailable': {
      return i18n.t('common.fileUnavailable');
    }
    case 'retry':
    case 'general': {
      return fallbackMessage();
    }
    default: {
      return assertSurfaceFailureHandled(kind);
    }
  }
}
