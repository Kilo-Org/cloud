/* eslint-disable import/max-dependencies */
import { storage } from '#imports';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { JSX, ReactNode } from 'react';
import type { SignedInAccount } from '@/src/shared/account-credential';
import type { AccountCredential } from '@/src/shared/account-credential';
import { normalizeOrganizationId } from '@/src/shared/organization-normalization';
import { loadSidePanelMode, saveSidePanelMode } from '@/src/shared/side-panel-mode';
import type { SidePanelMode } from '@/src/shared/side-panel-mode';
import { AccountCredentialProvider } from './account-credential-context';
import { AgentChatPanel } from './agent-chat-panel';
import { AgentsMode } from './agents-mode';
import { AgentsModeSwitch } from './agents-mode-switch';
import { ExtensionAgentsProvider } from './agents-provider';
import { Shell, ShellHeader, SignedInHeaderActions } from './auth-shell';
import { useOrganizationCreditAccount } from './organization-credit-account';
import { PendingMemorySaveCard } from './pending-memory-save-card';
import { PendingWorkflowSaveCard } from './pending-workflow-save-card';

export const SignedInView = ({
  auth,
  credential,
  onSignOut,
}: {
  auth: SignedInAccount;
  credential: AccountCredential;
  onSignOut: () => void;
}): JSX.Element => {
  const [headerBeforeSettings, setHeaderBeforeSettings] = useState<ReactNode>();
  const [mode, setMode] = useState<SidePanelMode>('browser');
  const userSelectedMode = useRef(false);
  const { organizationOptions, selectOrganization, selectedOrganizationId } =
    useOrganizationCreditAccount(credential, auth.identity);

  // Hydrate persisted panel mode on mount (async WXT storage).
  useEffect(() => {
    void (async () => {
      const persisted = await loadSidePanelMode(storage);
      if (!userSelectedMode.current) {
        setMode(persisted);
      }
    })();
  }, []);

  const handleModeChange = useCallback((nextMode: SidePanelMode) => {
    userSelectedMode.current = true;
    setMode(nextMode);
    void (async () => {
      try {
        await saveSidePanelMode(storage, nextMode);
      } catch {
        // Persistence is best-effort; mode is already applied locally.
      }
    })();
  }, []);

  const agentsOrgId = normalizeOrganizationId(selectedOrganizationId);

  return (
    <AccountCredentialProvider value={credential}>
      <Shell>
        <ShellHeader>
          <SignedInHeaderActions
            auth={auth}
            beforeSettings={mode === 'browser' ? headerBeforeSettings : undefined}
            onOrganizationChange={selectOrganization}
            onSignOut={onSignOut}
            organizationOptions={organizationOptions}
            selectedOrganizationId={selectedOrganizationId}
          />
        </ShellHeader>
        <AgentsModeSwitch mode={mode} onModeChange={handleModeChange} />
        {mode === 'browser' ? (
          <>
            <PendingMemorySaveCard />
            <PendingWorkflowSaveCard />
          </>
        ) : null}
        <AgentChatPanel
          auth={auth}
          isVisible={mode === 'browser'}
          onHeaderBeforeSettingsChange={setHeaderBeforeSettings}
          organizationId={selectedOrganizationId === '' ? undefined : selectedOrganizationId}
        />
        <div
          className={mode === 'agents' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}
          data-mode={mode}
        >
          <ExtensionAgentsProvider
            credential={credential}
            isActive={mode === 'agents'}
            key={`${auth.identity}:${selectedOrganizationId}`}
            organizationId={agentsOrgId}
          >
            <AgentsMode />
          </ExtensionAgentsProvider>
        </div>
      </Shell>
    </AccountCredentialProvider>
  );
};
