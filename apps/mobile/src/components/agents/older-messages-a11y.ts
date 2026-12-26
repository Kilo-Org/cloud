import { i18n } from '@/i18n';

export { shouldAnnounceOlderMessagesArrival } from '@kilocode/cloud-agent-sdk';

/** Screen-reader copy when an older page actually prepends items. */
export function getOlderMessagesArrivedAnnouncement(): string {
  return i18n.t('agentChat.olderMessages.arrived');
}
