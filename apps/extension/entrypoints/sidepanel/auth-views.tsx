/* eslint-disable import/max-dependencies */
import { storage } from '#imports';
import { createElement, useCallback, useEffect, useRef, useState } from 'react';
import type { JSX } from 'react';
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
import { ConversationHistoryHeaderSlot } from './conversation-history-button';
import { useOrganizationCreditAccount } from './organization-credit-account';
import { PendingMemorySaveCard } from './pending-memory-save-card';
import { PendingWorkflowSaveCard } from './pending-workflow-save-card';
import { useOrgGrant } from './use-org-grant';
import type { OrgGrantHandle, OrgGrantState } from './use-org-grant';

// Stable header element so Browser mode does not create a new element as a prop on render.
const conversationHistoryHeaderSlot = createElement(ConversationHistoryHeaderSlot);

const canAuthorize = (state: OrgGrantState): boolean =>
  state === 'authorizing' || state === 'failed' || state === 'missing';

const orgGrantButtonLabel = (state: OrgGrantState): string => {
  if (state === 'authorizing') {
    return 'Authorizing...';
  }
  if (state === 'failed') {
    return 'Retry organization authorization';
  }
  return 'Authorize organization';
};

const AgentsPanel = ({
  auth,
  credential,
  grant,
  orgGrant,
  selectedOrganizationId,
  target,
}: {
  auth: SignedInAccount;
  credential: AccountCredential;
  grant: AccountGrant;
  orgGrant: OrgGrantHandle;
  selectedOrganizationId: string;
  target: UtsTarget;
}): JSX.Element => {
  const agentsOrgId = normalizeOrganizationId(selectedOrganizationId);
  const agentsCredential =
    agentsOrgId !== null && orgGrant.grant !== null
      ? utsCredential(target, grant, undefined, {
          account: orgGrant.grant,
          organizationId: agentsOrgId,
        })
      : credential;
  const agentsReady = agentsOrgId === null || orgGrant.state === 'ready';

  return (
    <>
      {agentsOrgId !== null && orgGrant.state !== 'ready' ? (
        <div className="mx-4 mt-3 flex flex-col gap-2 rounded-xl border border-border bg-surface-raised p-3">
          <p className="type-label text-foreground">Organization repositories need access</p>
          <p className="type-body text-foreground-muted">
            Authorize this organization to use its Cloud Agents, sessions and repositories.
          </p>
          {orgGrant.state === 'checking' ? (
            <p className="type-body text-foreground-muted">Checking organization access...</p>
          ) : null}
          {canAuthorize(orgGrant.state) ? (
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
      {agentsReady ? (
        <ExtensionAgentsProvider
          credential={agentsCredential}
          key={`${auth.identity}:${selectedOrganizationId}:${orgGrant.grant?.grantId ?? 'personal'}`}
          organizationId={agentsOrgId}
        >
          <AgentsMode />
        </ExtensionAgentsProvider>
      ) : null}
    </>
  );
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
  const [mode, setMode] = useState<SidePanelMode>('browser');
  const [isModeHydrated, setIsModeHydrated] = useState(false);
  const userSelectedMode = useRef(false);
  const { isHydrated, organizationOptions, selectOrganization, selectedOrganizationId } =
    useOrganizationCreditAccount(credential, auth.identity);
  const agentsOrgId = isHydrated ? normalizeOrganizationId(selectedOrganizationId) : null;
  const orgGrant = useOrgGrant(
    target,
    grant.subject,
    grant.grantId,
    agentsOrgId,
    isHydrated && isModeHydrated && mode === 'agents',
    auth.email
  );

  // Hydrate persisted panel mode on mount (async WXT storage).
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const persisted = await loadSidePanelMode(storage);
      if (cancelled) {
        return;
      }
      if (!userSelectedMode.current) {
        setMode(persisted);
      }
      setIsModeHydrated(true);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const handleModeChange = useCallback((nextMode: SidePanelMode) => {
    userSelectedMode.current = true;
    setIsModeHydrated(true);
    setMode(nextMode);
    void (async () => {
      try {
        await saveSidePanelMode(storage, nextMode);
      } catch {
        // Persistence is best-effort; mode is already applied locally.
      }
    })();
  }, []);

  return (
    <AccountCredentialProvider value={credential}>
      <Shell>
        <ShellHeader>
          <SignedInHeaderActions
            auth={auth}
            beforeSettings={
              isModeHydrated && mode === 'browser' ? conversationHistoryHeaderSlot : undefined
            }
            onOrganizationChange={selectOrganization}
            onSignOut={onSignOut}
            organizationOptions={organizationOptions}
            selectedOrganizationId={selectedOrganizationId}
          />
        </ShellHeader>
        <AgentsModeSwitch mode={mode} onModeChange={handleModeChange} />
        {isModeHydrated && mode === 'browser' ? (
          <>
            <PendingMemorySaveCard />
            <PendingWorkflowSaveCard />
          </>
        ) : null}
        {isHydrated && isModeHydrated ? (
          <AgentChatPanel
            auth={auth}
            isVisible={mode === 'browser'}
            organizationId={selectedOrganizationId === '' ? undefined : selectedOrganizationId}
          />
        ) : null}
        {isHydrated && isModeHydrated && mode === 'agents' ? (
          <div className="flex min-h-0 flex-1 flex-col" data-mode={mode}>
            <AgentsPanel
              auth={auth}
              credential={credential}
              grant={grant}
              orgGrant={orgGrant}
              selectedOrganizationId={selectedOrganizationId}
              target={target}
            />
          </div>
        ) : null}
      </Shell>
    </AccountCredentialProvider>
  );
};
