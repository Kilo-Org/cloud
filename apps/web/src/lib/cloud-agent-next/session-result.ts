import 'server-only';

import type { SessionSnapshot } from '@/lib/session-ingest-client';

export function extractLastAssistantText(snapshot: SessionSnapshot): string | null {
  for (let index = snapshot.messages.length - 1; index >= 0; index -= 1) {
    const message = snapshot.messages[index];
    if (message.info.role !== 'assistant') {
      continue;
    }

    const text = message.parts
      .filter(part => part.type === 'text' && typeof part.text === 'string')
      .map(part => part.text)
      .join('');

    if (text.length > 0) {
      return text;
    }
  }

  return null;
}
