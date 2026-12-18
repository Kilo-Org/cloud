'use client';

import { useState } from 'react';
import { PageLayout } from '@/components/PageLayout';
import { BYOKKeysManager } from '@/components/organizations/byok/BYOKKeysManager';
import { OpenAiChatGptCard } from '@/components/organizations/byok/OpenAiChatGptCard';
import { ClaudeBillingCard } from '@/components/organizations/byok/ClaudeBillingCard';
import { ByokKiloCreditsFallbackCard } from '@/components/organizations/byok/ByokKiloCreditsFallbackCard';
import { ByokPropagationNote } from '@/components/organizations/byok/ByokPropagationNote';
import type { SignInMethodChallenge } from '@/components/profile/SignInMethodCodeDialog';

export default function PersonalBYOKPage() {
  const [codeChallenge, setCodeChallenge] = useState<SignInMethodChallenge | null>(null);

  return (
    <PageLayout title="Bring Your Own Key">
      <div className="space-y-4">
        <ByokPropagationNote />
        <OpenAiChatGptCard
          codeChallenge={codeChallenge}
          onCodeChallengeChange={setCodeChallenge}
        />
        <ClaudeBillingCard />
        <BYOKKeysManager />
        <ByokKiloCreditsFallbackCard />
      </div>
    </PageLayout>
  );
}
