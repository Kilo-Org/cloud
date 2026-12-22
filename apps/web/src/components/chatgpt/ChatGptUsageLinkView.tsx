import * as React from 'react';
import { ExternalLink } from 'lucide-react';
import { OpenAILogo } from '@/components/auth/OpenAILogo';
import { Button } from '@/components/ui/button';
import { CHATGPT_USAGE_SETTINGS_URL } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/usage-limit';

/**
 * The usage link from the "Sign in with ChatGPT" partner guidelines: a "Manage
 * usage" action that opens the person's ChatGPT usage settings, where the plan
 * allowance and its reset time live.
 *
 * This module stays client-safe on purpose. The BYOK cards render the link from
 * a client component, and the store that reads the connection is server-only.
 */
export const USAGE_LINK_SUMMARY = 'View and manage your ChatGPT usage';
const MANAGE_USAGE_LABEL = 'Manage usage';

/**
 * The link without the connection read, so both surfaces that already know the
 * connection is live can render it: the usage page through `ChatGptUsageLink`
 * below, and the BYOK card in its connected state.
 */
export function ChatGptUsageLinkView({ compact = false }: { compact?: boolean } = {}) {
  if (compact) {
    return (
      <a
        href={CHATGPT_USAGE_SETTINGS_URL}
        target="_blank"
        rel="noreferrer noopener"
        title={USAGE_LINK_SUMMARY}
        className="text-muted-foreground hover:text-foreground focus-visible:ring-ring pointer-coarse:min-h-11 inline-flex items-center gap-1 rounded-sm text-sm underline underline-offset-4 focus-visible:ring-2 focus-visible:outline-none"
      >
        {MANAGE_USAGE_LABEL}
        <ExternalLink className="size-3.5" aria-hidden />
      </a>
    );
  }
  return (
    <div className="border-border flex flex-wrap items-center justify-between gap-2 rounded-lg border p-3">
      <div className="flex items-center gap-2">
        <OpenAILogo className="size-5" />
        <span className="type-body text-foreground">{USAGE_LINK_SUMMARY}</span>
      </div>
      <Button asChild size="sm">
        <a href={CHATGPT_USAGE_SETTINGS_URL} target="_blank" rel="noreferrer noopener">
          {MANAGE_USAGE_LABEL}
          <ExternalLink aria-hidden="true" />
        </a>
      </Button>
    </div>
  );
}
