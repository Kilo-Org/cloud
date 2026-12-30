import { type NativeSessionConnection, type NativeSessionSummary } from '@kilocode/cloud-agent-sdk';
import {
  createdSession as sharedCreatedSession,
  sendNativePrompt as sharedSendNativePrompt,
  transcriptText,
} from '@kilocode/cloud-agent-sdk/native-command';
import { i18n } from '@/i18n';

export { transcriptText };

export function mergeSessionPage(
  previous: NativeSessionSummary[],
  items: NativeSessionSummary[],
  append: boolean
): NativeSessionSummary[] {
  if (!append) {
    return items;
  }
  const combined = new Map(previous.map(item => [item.sessionID, item]));
  for (const item of items) {
    combined.set(item.sessionID, item);
  }
  return [...combined.values()];
}

export function createdSession(body: unknown) {
  return sharedCreatedSession(body, {
    commandFailed: i18n.t('nativeRemote.commandFailed'),
    creationUnknown: i18n.t('nativeRemote.creationUnknown'),
    invalidReply: i18n.t('nativeRemote.invalidReply'),
  });
}

export function sendNativePrompt(
  connection: Pick<NativeSessionConnection, 'sendMessage' | 'sendCommand' | 'clear'>,
  text: string,
  queueIfOffline: boolean
) {
  return sharedSendNativePrompt(connection, text, queueIfOffline, {
    unsafeCommand: i18n.t('nativeRemote.unsafeCommand'),
  });
}
