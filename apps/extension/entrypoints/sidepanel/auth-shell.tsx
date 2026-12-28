/* eslint-disable import/max-dependencies, max-lines -- the header owns sign-in, identity, organization picker and the settings dialog; splitting it would spread one state machine across files */
import { storage } from '#imports';
import { useAtom } from 'jotai';
import { useEffect, useState } from 'react';
import type { JSX, ReactNode } from 'react';
import { Settings, X } from 'lucide-react';
import {
  getFirefoxUsageDataGranted,
  loadAnalyticsOptOut,
  setAnalyticsOptOut,
} from '@/src/shared/analytics';
import type { SignedInAccount } from '@/src/shared/account-credential';
import type { KiloOrganizationOption } from '@/src/shared/kilo-api-client';
import { KiloLogo } from '@/src/shared/kilo-logo';
import { ErrorNotice } from './error-notice';
import { LocalAgentsSettings } from './local-agents-settings';
import { MemorySettings } from './memory-settings';
import { OrganizationCreditAccountSelect } from './organization-credit-account';
import { RemoteMcpSettings } from './remote-mcp-settings';
import { settingsDialogOpenAtom } from './settings-dialog-state';
import { useModalDialog } from './use-dismiss';
import { WebMcpSettings } from './web-mcp-settings';
import { WorkflowSettings } from './workflow-settings';

const iconButtonClassName =
  'flex size-11 items-center justify-center rounded-md bg-transparent text-foreground transition hover:bg-surface-hover active:bg-surface-selected outline-none focus-visible:ring-2 focus-visible:ring-brand-primary-ring ring-offset-2 ring-offset-surface-background motion-reduce:transition-none';

const ANALYTICS_SAVE_ERROR_MESSAGE = "Couldn't save the setting. Try again.";
const FIREFOX_USAGE_DATA_BLOCKED_HINT = 'Firefox is blocking usage data collection.';

const IconButton = ({
  ariaLabel,
  children,
  onClick,
}: {
  ariaLabel: string;
  children: ReactNode;
  onClick: () => void;
}): JSX.Element => (
  <button aria-label={ariaLabel} className={iconButtonClassName} onClick={onClick} type="button">
    {children}
  </button>
);

export const AnalyticsSettingsRow = ({
  userEmail,
}: {
  userEmail: string | undefined;
}): JSX.Element => {
  const [checked, setChecked] = useState(true);
  const [firefoxUsageDataGranted, setFirefoxUsageDataGranted] = useState(true);
  const [status, setStatus] = useState<'idle' | 'loading' | 'saving'>('loading');
  const [loadError, setLoadError] = useState(false);
  const [saveError, setSaveError] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const interactive = status === 'idle';

  useEffect(() => {
    let cancelled = false;

    void (async () => {
      try {
        const [optedOut, granted] = await Promise.all([
          loadAnalyticsOptOut(storage),
          getFirefoxUsageDataGranted(),
        ]);

        if (cancelled) {
          return;
        }

        setLoadError(false);
        setSaveError(false);
        setChecked(!optedOut);
        setFirefoxUsageDataGranted(granted);
        setStatus('idle');
      } catch {
        if (cancelled) {
          return;
        }

        setLoadError(true);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [loadAttempt]);

  const onToggle = (): void => {
    if (status !== 'idle') {
      return;
    }

    const nextChecked = !checked;
    const optedOut = !nextChecked;
    const identity =
      !optedOut && userEmail !== undefined && userEmail.trim().length > 0
        ? { email: userEmail }
        : undefined;

    setChecked(nextChecked);
    setSaveError(false);
    setStatus('saving');

    void (async () => {
      try {
        await setAnalyticsOptOut(storage, optedOut, identity);
        setStatus('idle');
      } catch {
        setChecked(!nextChecked);
        setSaveError(true);
        setStatus('idle');
      }
    })();
  };

  return (
    <div className="min-w-0 rounded-xl border border-border bg-surface-raised p-3">
      <h2 className="type-label text-foreground-muted">Usage analytics</h2>
      <div className="mt-2 flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <p className="type-body font-medium text-foreground">Share usage analytics</p>
          <p className="type-label mt-0.5 leading-4 text-foreground-muted">
            Helps improve Kilo. No page content is collected.
          </p>
          {firefoxUsageDataGranted ? null : (
            <p className="type-label mt-1 leading-4 text-foreground-muted">
              {FIREFOX_USAGE_DATA_BLOCKED_HINT}
            </p>
          )}
          {saveError ? (
            <p className="type-label mt-1 leading-4 text-status-red-400">
              {ANALYTICS_SAVE_ERROR_MESSAGE}
            </p>
          ) : null}
        </div>
        <button
          aria-checked={checked}
          aria-label="Share usage analytics"
          className={`relative mt-0.5 h-5 w-9 shrink-0 rounded-full border transition outline-none focus-visible:ring-2 focus-visible:ring-brand-primary-ring ring-offset-2 ring-offset-surface-background disabled:cursor-not-allowed disabled:bg-surface-selected ${
            checked ? 'border-brand-primary bg-brand-primary' : 'border-border bg-surface-overlay'
          }`}
          disabled={!interactive}
          onClick={onToggle}
          role="switch"
          type="button"
        >
          <span
            aria-hidden="true"
            className={`absolute top-0.5 size-3.5 rounded-full transition ${
              checked ? 'left-4 bg-brand-primary-foreground' : 'left-0.5 bg-foreground-muted'
            }`}
          />
        </button>
      </div>
      {loadError ? (
        <div className="mt-2">
          <ErrorNotice
            onRetry={() => {
              setLoadAttempt(current => current + 1);
            }}
            retryable
            title="Couldn't load the analytics setting."
          />
        </div>
      ) : null}
    </div>
  );
};

const SettingsDialog = ({
  beforeSettings,
  children,
  isOpen,
  setIsOpen,
}: {
  beforeSettings?: ReactNode;
  children: ReactNode;
  isOpen: boolean;
  setIsOpen: (update: (current: boolean) => boolean) => void;
}): JSX.Element => {
  const closeSettings = (): void => {
    setIsOpen(() => false);
  };
  const settingsDialogRef = useModalDialog({ onClose: closeSettings, open: isOpen });

  return (
    <div className="relative flex shrink-0 items-center justify-end gap-2">
      {beforeSettings}
      <IconButton
        ariaLabel="Settings"
        onClick={() => {
          setIsOpen(current => !current);
        }}
      >
        <Settings aria-hidden="true" className="size-4" />
      </IconButton>

      {isOpen ? (
        <div
          aria-label="Settings panel"
          aria-modal="true"
          className="fixed inset-0 z-30 flex flex-col bg-surface-background"
          ref={settingsDialogRef}
          role="dialog"
          tabIndex={-1}
        >
          <div className="flex h-14 shrink-0 items-center justify-between border-b border-border bg-surface-raised px-4">
            <p className="text-sm font-semibold text-foreground">Settings</p>
            <button
              aria-label="Close settings"
              className={iconButtonClassName}
              onClick={closeSettings}
              type="button"
            >
              <X aria-hidden="true" className="size-4" />
            </button>
          </div>
          <div className="agent-conversation-scrollbar grid min-h-0 flex-1 content-start gap-4 overflow-y-auto px-4 py-4">
            {children}
          </div>
        </div>
      ) : null}
    </div>
  );
};

export const SignedInHeaderActions = ({
  auth,
  beforeSettings,
  onOrganizationChange,
  onSignOut,
  organizationOptions,
  selectedOrganizationId,
}: {
  auth: SignedInAccount;
  beforeSettings?: ReactNode;
  onOrganizationChange: (organizationId: string) => void;
  onSignOut: () => void;
  organizationOptions: KiloOrganizationOption[];
  selectedOrganizationId: string;
}): JSX.Element => {
  const [isSettingsOpen, setIsSettingsOpen] = useAtom(settingsDialogOpenAtom);

  return (
    <SettingsDialog
      beforeSettings={beforeSettings}
      isOpen={isSettingsOpen}
      setIsOpen={setIsSettingsOpen}
    >
      <div className="min-w-0 rounded-xl border border-border bg-surface-raised p-3">
        <p className="type-label text-foreground-muted">Signed in</p>
        <p className="type-body mt-1 truncate text-foreground">{auth.email ?? 'Kilo user'}</p>
      </div>
      <MemorySettings />
      <WorkflowSettings />
      <OrganizationCreditAccountSelect
        onChange={onOrganizationChange}
        organizationOptions={organizationOptions}
        selectedOrganizationId={selectedOrganizationId}
      />
      <WebMcpSettings />
      <RemoteMcpSettings />
      <LocalAgentsSettings />
      <AnalyticsSettingsRow userEmail={auth.email} />
      <button
        className="type-label h-9 rounded-md border border-border bg-surface-overlay px-3 text-foreground-on-secondary transition hover:bg-surface-hover outline-none focus-visible:ring-2 focus-visible:ring-brand-primary-ring ring-offset-2 ring-offset-surface-background"
        onClick={() => {
          setIsSettingsOpen(false);
          onSignOut();
        }}
        type="button"
      >
        Sign out
      </button>
    </SettingsDialog>
  );
};

/*
 * Local agents need no Kilo account (SPEC D15), so their settings stay reachable
 * before sign-in. The open state is local: the signed-in dialog's shared atom
 * would otherwise open the full account settings right after sign-in.
 */
export const SignedOutHeaderActions = (): JSX.Element => {
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);

  return (
    <SettingsDialog isOpen={isSettingsOpen} setIsOpen={setIsSettingsOpen}>
      <LocalAgentsSettings />
    </SettingsDialog>
  );
};

export const ShellHeader = ({ children }: { children?: ReactNode }): JSX.Element => (
  <header className="flex h-14 shrink-0 items-center justify-between gap-3 border-b border-border bg-surface-background px-4">
    <div className="flex min-w-0 items-center gap-2">
      <KiloLogo className="size-8 shrink-0 text-brand-primary" />
      <span className="type-heading text-foreground">Kilo</span>
    </div>
    {children}
  </header>
);

export const Shell = ({ children }: { children: ReactNode }): JSX.Element => (
  <main className="flex h-dvh min-h-0 flex-col overflow-hidden bg-surface-background text-foreground">
    {children}
  </main>
);
