/* eslint-disable import/max-dependencies */
import { storage } from '#imports';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { JSX, ReactNode } from 'react';
import { utsCredential } from '@/src/shared/account-credential';
import type { AccountCredential, SignedInAccount } from '@/src/shared/account-credential';
import type { AccountGrant } from '@/src/shared/account-lifecycle';
import type { UtsTarget } from '@/src/shared/uts-target';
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
import { useOrgGrant } from './use-org-grant';
import type { OrgGrantState } from './use-org-grant';

const orgGrantButtonLabel = (state: OrgGrantState): string => {
  if (state === 'authorizing') {
    return 'Authorizing...';
  }
  if (state === 'failed') {
    return 'Retry organization authorization';
  }
  return 'Authorize organization';
};

export const SignedInView = ({
  auth,
  credential,
  grant,
  onSignOut,
  target,
}: {
  auth: SignedInAccount;
  credential: AccountCredential;
  grant: AccountGrant;
  onSignOut: () => void;
  target: UtsTarget;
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
  const orgGrant = useOrgGrant(target, grant.subject, agentsOrgId);
  const agentsCredential =
    agentsOrgId !== null && orgGrant.grant !== null
      ? utsCredential(target, grant, undefined, {
          account: orgGrant.grant,
          organizationId: agentsOrgId,
        })
      : credential;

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
          {agentsOrgId !== null && orgGrant.state !== 'ready' ? (
            <div className="mx-4 mt-3 flex flex-col gap-2 rounded-xl border border-border bg-surface-raised p-3">
              <p className="type-label text-foreground">
                {orgGrant.state === 'unsupported'
                  ? 'Organization requires SSO'
                  : 'Organization repositories need access'}
              </p>
              <p className="type-body text-foreground-muted">
                Authorize this organization to use its Cloud Agents, sessions and repositories.
              </p>
              {orgGrant.state === 'checking' ? (
                <p className="type-body text-foreground-muted">Checking organization access...</p>
              ) : null}
              {orgGrant.state === 'unsupported' ? (
                <p className="type-body text-foreground-muted">
                  Sign in to Kilo with this organization&apos;s SSO in the web app, then select the
                  organization here again.
                </p>
              ) : null}
              {orgGrant.state !== 'checking' && orgGrant.state !== 'unsupported' ? (
                <button
                  className="type-label h-9 self-start rounded-md border border-border bg-surface-overlay px-3 text-foreground-on-secondary transition hover:bg-surface-hover disabled:opacity-60"
                  disabled={orgGrant.state === 'authorizing'}
                  onClick={() => {
                    orgGrant.onAuthorize();
                  }}
                  type="button"
                >
                  {orgGrantButtonLabel(orgGrant.state)}
                </button>
              ) : null}
            </div>
          ) : null}
          <ExtensionAgentsProvider
            credential={agentsCredential}
            isActive={mode === 'agents'}
            key={`${auth.identity}:${selectedOrganizationId}:${orgGrant.grant?.grantId ?? 'personal'}`}
            organizationId={agentsOrgId}
          >
            <AgentsMode />
          </ExtensionAgentsProvider>
        </div>
      </Shell>
    </AccountCredentialProvider>
  );
};
