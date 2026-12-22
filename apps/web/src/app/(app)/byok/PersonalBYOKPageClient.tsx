'use client';

import { useState } from 'react';
import { PageLayout } from '@/components/PageLayout';
import { BYOKKeysManager } from '@/components/organizations/byok/BYOKKeysManager';
import { ByokConnections } from '@/components/organizations/byok/ByokConnections';
import { OpenAiChatGptCard } from '@/components/organizations/byok/OpenAiChatGptCard';
import { ClaudeBillingCard } from '@/components/organizations/byok/ClaudeBillingCard';
import { ByokKiloCreditsFallbackCard } from '@/components/organizations/byok/ByokKiloCreditsFallbackCard';
import { ByokPropagationNote } from '@/components/organizations/byok/ByokPropagationNote';
import type { SignInMethodChallenge } from '@/components/profile/SignInMethodCodeDialog';

export function PersonalBYOKPageClient() {
  const [codeChallenge, setCodeChallenge] = useState<SignInMethodChallenge | null>(null);

  return (
    <PageLayout title="Bring Your Own Key">
      <div className="mx-auto flex w-full max-w-4xl flex-col gap-8">
        <header className="space-y-2">
          <h1 className="type-title">Bring Your Own Key</h1>
          <p className="type-body text-muted-foreground max-w-prose">
            Add provider API keys billed directly by each provider, or use your own ChatGPT
            subscription or a linked Claude API organization for eligible requests.
          </p>
          <ByokPropagationNote />
        </header>

        <BYOKKeysManager />

        <ByokConnections>
          <OpenAiChatGptCard
            codeChallenge={codeChallenge}
            onCodeChallengeChange={setCodeChallenge}
          />
          <ClaudeBillingCard />
        </ByokConnections>

        <section className="space-y-3">
          <header className="space-y-1">
            <h2 className="type-heading">Fallback behavior</h2>
            <p className="type-body text-muted-foreground">
              Choose what happens when your keys and connections cannot serve a request.
            </p>
          </header>
          <ByokKiloCreditsFallbackCard />
        </section>
      </div>
    </PageLayout>
  );
}
