import * as React from 'react';
import { ChatGptUsageLinkView } from '@/components/chatgpt/ChatGptUsageLinkView';
import { CredentialKmsError } from '@kilocode/web-shared/lib/ai-gateway/byok/kms-credential';
import { getOpenAiChatGptStoredConnectionFromPrimary } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store';

/**
 * The usage-page link, which renders only for a live connection. It reads the
 * connection on the server, so the action is never shown to a person whose
 * requests do not use the plan.
 */
export async function ChatGptUsageLink({ kiloUserId }: { kiloUserId: string }) {
  // A payload the KMS service cannot open hides the link instead of failing the page.
  // The enabled flag is read with the payload: a connection turned off without
  // disconnecting still says `connected`, but requests no longer use the plan.
  const stored = await getOpenAiChatGptStoredConnectionFromPrimary({
    kiloUserId,
    organizationId: null,
  }).catch((error: unknown) => {
    if (!(error instanceof CredentialKmsError)) throw error;
    console.warn(
      '[openai-chatgpt] usage link hidden: stored connection unreadable: %s',
      error.causeName
    );
    return null;
  });
  if (!stored?.isEnabled || stored.connection.status !== 'connected') return null;

  return <ChatGptUsageLinkView />;
}
