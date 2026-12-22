'use client';

import { useState } from 'react';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import { OrganizationPageHeader } from './OrganizationPageHeader';
import {
  OrganizationAdminContextProvider,
  useEffectiveOrganizationRole,
} from './OrganizationContextWrapper';
import { BYOKKeysManager } from './byok/BYOKKeysManager';
import { ByokConnections } from './byok/ByokConnections';
import { OpenAiChatGptCard } from './byok/OpenAiChatGptCard';
import {
  canManageSharedServices,
  ChatGptSharedServicesCard,
} from '@/components/chatgpt/ChatGptSharedServicesCard';
import { canManageOrganization } from '@kilocode/app-shared/organizations';
import { ClaudeBillingCard } from './byok/ClaudeBillingCard';
import { ByokKiloCreditsFallbackCard } from './byok/ByokKiloCreditsFallbackCard';
import { ByokPropagationNote } from './byok/ByokPropagationNote';
import type { SignInMethodChallenge } from '@/components/profile/SignInMethodCodeDialog';

export function BYOKContent({
  organizationId,
  role,
}: {
  organizationId: string;
  role?: OrganizationRole;
}) {
  // Both ChatGPT cards ask for a sign-in method code, and the server keeps one
  // live code per account, so they share the last one this page requested.
  const [codeChallenge, setCodeChallenge] = useState<SignInMethodChallenge | null>(null);

  const { userRole: currentRole } = useEffectiveOrganizationRole(role);

  // Check if user has permission to access BYOK (must be org owner or admin)
  const hasPermission = canManageOrganization(currentRole);

  return (
    <OrganizationAdminContextProvider role={role ?? 'member'}>
      <div className="flex w-full flex-col gap-y-4">
        <OrganizationPageHeader
          organizationId={organizationId}
          title="Bring Your Own Key"
          showBackButton={false}
        />
        <ByokPropagationNote />
        <div className="space-y-8">
          <ByokConnections organization>
            <OpenAiChatGptCard
              organizationId={organizationId}
              codeChallenge={codeChallenge}
              onCodeChallengeChange={setCodeChallenge}
            />
            <ClaudeBillingCard organizationId={organizationId} scope="organization" />
            {hasPermission && canManageSharedServices(currentRole) ? (
              <ChatGptSharedServicesCard
                organizationId={organizationId}
                codeChallenge={codeChallenge}
                onCodeChallengeChange={setCodeChallenge}
              />
            ) : null}
          </ByokConnections>
          {hasPermission ? <BYOKKeysManager organizationId={organizationId} /> : null}
          <ByokKiloCreditsFallbackCard organizationId={organizationId} canEdit={hasPermission} />
        </div>
      </div>
    </OrganizationAdminContextProvider>
  );
}
