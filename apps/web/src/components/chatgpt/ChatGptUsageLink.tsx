import * as React from 'react';
import { ChatGptUsageLinkView } from '@/components/chatgpt/ChatGptUsageLinkView';
import { CredentialKmsError } from '@kilocode/web-shared/lib/ai-gateway/byok/kms-credential';
import { hasLiveOpenAiChatGptConnectionFromPrimary } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store';

/**
 * The usage-page link, which renders only for a live connection. It reads the
 * connection on the server, so the action is never shown to a person whose
 * requests do not use the plan.
 */
export async function ChatGptUsageLink({ kiloUserId }: { kiloUserId: string }) {
  // A payload the KMS service cannot open hides the link instead of failing the page.
  // A connection turned off without disconnecting still says `connected`, but
  // requests no longer use the plan, so the live check requires an enabled row.
  const live = await hasLiveOpenAiChatGptConnectionFromPrimary({
    kiloUserId,
    organizationId: null,
  }).catch((error: unknown) => {
    if (!(error instanceof CredentialKmsError)) throw error;
    console.warn(
      '[openai-chatgpt] usage link hidden: stored connection unreadable: %s',
      error.causeName
    );
    return false;
  });
  if (!live) return null;

  return <ChatGptUsageLinkView />;
}
