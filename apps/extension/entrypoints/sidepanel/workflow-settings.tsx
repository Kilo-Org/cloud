import { useAtomValue, useSetAtom } from 'jotai';
import type { JSX } from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { runningConversationIdsAtom } from './agent-chat-atoms';
import { DEFAULT_WORKFLOW_SETTINGS } from '@/src/shared/agent-workflows';
import type { AgentWorkflowSettings } from '@/src/shared/agent-workflows';
import { useAgentWorkflows } from './use-agent-workflows';
import { useOptimisticSettings } from './use-optimistic-settings';
import { WorkflowRow } from './workflow-row';
import {
  deleteWorkflowFromStorage,
  loadWorkflowSettingsFromStorage,
  saveWorkflowSettingsToStorage,
} from './workflow-settings-storage';
import {
  derivePendingWorkflowSettingsView,
  deriveWorkflowSettingsView,
  workflowRunRequestAtom,
} from './workflow-settings-state';
import type { WorkflowSettingsView } from './workflow-settings-state';
import {
  activeConversationIdAtom,
  conversationModeAtom,
  settingsDialogOpenAtom,
} from './settings-dialog-state';

/* eslint-disable max-lines -- Settings toggles and the workflow list share one section. */

const EMPTY_MESSAGE =
  'No workflows yet. Ask Kilo to save one — for example "Create a workflow that checks the price of this item" — or repeat steps on a site and Kilo offers to save them.';
const LOAD_ERROR_MESSAGE = "Couldn't load workflows. Try again.";
const DELETE_ERROR_MESSAGE = "Couldn't delete the workflow. Try again.";
const SETTINGS_LOAD_ERROR_MESSAGE = "Couldn't load settings. Try again.";
const SETTINGS_SAVE_ERROR_MESSAGE = "Couldn't save settings. Try again.";

const SETTINGS_TOGGLE_ROWS = [
  {
    description: '',
    key: 'allowWorkflowsInSafeMode',
    label: 'Allow workflows in safe mode',
  },
  {
    description:
      'Save workflow changes without the approval card, and delete without the confirm click.',
    key: 'autoApproveWorkflowChanges',
    label: 'Auto-approve workflow changes',
  },
  {
    description: 'Let Kilo start a workflow run without asking first.',
    key: 'autoApproveWorkflowRuns',
    label: 'Auto-approve workflow runs',
  },
] as const satisfies readonly {
  description: string;
  key: keyof AgentWorkflowSettings;
  label: string;
}[];

const secondaryButtonClass =
  'type-label h-8 rounded-md border border-border bg-surface-overlay px-3 text-foreground-on-secondary transition hover:bg-surface-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface-background';

const INITIAL_SETTINGS: AgentWorkflowSettings = { ...DEFAULT_WORKFLOW_SETTINGS };

/** Shared with the Memories settings section. */
export const SettingsToggle = ({
  checked,
  description,
  disabled,
  label,
  onToggle,
}: {
  checked: boolean;
  description: string;
  disabled: boolean;
  label: string;
  onToggle: () => void;
}): JSX.Element => (
  <div className="flex items-start justify-between gap-3">
    <div className="min-w-0 flex-1">
      <p className="type-body font-medium text-foreground">{label}</p>
      {description === '' ? null : (
        <p className="type-body mt-0.5 text-foreground-muted">{description}</p>
      )}
    </div>
    <button
      aria-checked={checked}
      aria-label={label}
      className={`relative mt-0.5 h-5 w-9 shrink-0 rounded-full border transition outline-none focus-visible:ring-2 focus-visible:ring-brand-primary-ring ring-offset-2 ring-offset-surface-background disabled:cursor-not-allowed disabled:bg-surface-selected ${
        checked ? 'border-brand-primary bg-brand-primary' : 'border-border bg-surface-overlay'
      }`}
      disabled={disabled}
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
);

export const WorkflowSettings = (): JSX.Element => {
  const { isLoaded, loadError, reload, workflows } = useAgentWorkflows();
  const pendingView = derivePendingWorkflowSettingsView({ isLoaded, loadError, workflows });
  const workflowSnapshot = JSON.stringify(workflows);
  const workflowsRef = useRef(workflows);
  workflowsRef.current = workflows;
  const [resolvedView, setResolvedView] = useState<{
    snapshot: string;
    view: WorkflowSettingsView;
  }>();
  const resolvedSnapshot = resolvedView?.snapshot;

  useEffect(() => {
    if (pendingView.kind !== 'list' || resolvedSnapshot === workflowSnapshot) {
      return;
    }
    let cancelled = false;
    void (async () => {
      // Equal-content array recreations keep this effect running.
      // The latest array is read from the ref without restarting hashing.
      const currentWorkflows = workflowsRef.current;
      let nextView = derivePendingWorkflowSettingsView({
        isLoaded,
        loadError,
        workflows: currentWorkflows,
      });
      try {
        nextView = await deriveWorkflowSettingsView({
          isLoaded,
          loadError,
          workflows: currentWorkflows,
        });
      } catch {
        // Keep the conservative unapproved list when hashing fails.
      }
      if (!cancelled) {
        setResolvedView({ snapshot: workflowSnapshot, view: nextView });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isLoaded, loadError, pendingView.kind, resolvedSnapshot, workflowSnapshot]);

  let view: WorkflowSettingsView = pendingView;
  if (pendingView.kind === 'list') {
    // Avoid flashing every workflow as unapproved while approvals resolve.
    view = resolvedView?.snapshot === workflowSnapshot ? resolvedView.view : { kind: 'loading' };
  }
  const runningConversationIds = useAtomValue(runningConversationIdsAtom);
  const mode = useAtomValue(conversationModeAtom);
  const activeConversationId = useAtomValue(activeConversationIdAtom);

  /* Mode atom not wired → safe toggle blocks Run; wired dangerous mode bypasses it. */
  const isDangerousMode = mode === 'dangerous';

  /* Fall back to old behavior when the activeConversationId atom is not yet
     wired: any running conversation blocks Run. Once wired, only the active
     conversation blocks Run. */
  const activeConversationRunning =
    activeConversationId === undefined
      ? runningConversationIds.length > 0
      : runningConversationIds.includes(activeConversationId);

  const {
    isLoaded: settingsLoaded,
    loadError: settingsLoadError,
    reload: loadSettings,
    retrySave: retrySaveSettings,
    saveErrorValue: saveErrorSettings,
    saveValue: saveSettings,
    saving: settingsSaving,
    value: settings,
  } = useOptimisticSettings<AgentWorkflowSettings>({
    initialValue: INITIAL_SETTINGS,
    load: loadWorkflowSettingsFromStorage,
    save: saveWorkflowSettingsToStorage,
  });
  const [deleteError, setDeleteError] = useState(false);

  const setRunRequest = useSetAtom(workflowRunRequestAtom);
  const setIsSettingsOpen = useSetAtom(settingsDialogOpenAtom);

  const onToggle = useCallback(
    (key: keyof AgentWorkflowSettings) => {
      saveSettings({ ...settings, [key]: !settings[key] });
    },
    [saveSettings, settings]
  );

  const handleDelete = useCallback((id: string) => {
    setDeleteError(false);
    void (async () => {
      try {
        await deleteWorkflowFromStorage(id);
      } catch {
        setDeleteError(true);
      }
    })();
  }, []);

  const handleRun = useCallback(
    (id: string, input?: Record<string, string>) => {
      setRunRequest({
        ...(activeConversationId === undefined ? {} : { conversationId: activeConversationId }),
        workflowId: id,
        ...(input === undefined ? {} : { input }),
      });
      setIsSettingsOpen(false);
    },
    [activeConversationId, setRunRequest, setIsSettingsOpen]
  );

  return (
    <section
      aria-label="Workflows"
      className="min-w-0 rounded-xl border border-border bg-surface-raised p-3"
    >
      <h2 className="type-label text-foreground-muted">Workflows</h2>
      <div className="mt-2 flex flex-col gap-3">
        {SETTINGS_TOGGLE_ROWS.map(row => (
          <SettingsToggle
            checked={settings[row.key]}
            description={row.description}
            disabled={!settingsLoaded || settingsSaving}
            key={row.key}
            label={row.label}
            onToggle={() => {
              onToggle(row.key);
            }}
          />
        ))}

        {settingsLoadError ? (
          <div className="flex flex-col gap-2">
            <p className="type-body text-status-red-400">{SETTINGS_LOAD_ERROR_MESSAGE}</p>
            <div className="flex justify-end">
              <button
                aria-label="Retry loading workflow settings"
                className={secondaryButtonClass}
                onClick={loadSettings}
                type="button"
              >
                Retry
              </button>
            </div>
          </div>
        ) : null}

        {saveErrorSettings === undefined ? null : (
          <div className="flex flex-col gap-2">
            <p className="type-body text-status-red-400">{SETTINGS_SAVE_ERROR_MESSAGE}</p>
            <div className="flex justify-end">
              <button
                aria-label="Retry saving workflow settings"
                className={secondaryButtonClass}
                onClick={retrySaveSettings}
                type="button"
              >
                Retry
              </button>
            </div>
          </div>
        )}
      </div>

      <h3 className="type-label mt-3 text-foreground-muted">Saved workflows</h3>

      {view.kind === 'loading' ? (
        <p className="type-body mt-2 text-foreground-muted">Loading…</p>
      ) : null}

      {view.kind === 'loadError' ? (
        <div className="mt-2 flex flex-col gap-2">
          <p className="type-body text-status-red-400">{LOAD_ERROR_MESSAGE}</p>
          <div className="flex justify-end">
            <button className={secondaryButtonClass} onClick={reload} type="button">
              Retry
            </button>
          </div>
        </div>
      ) : null}

      {view.kind === 'empty' ? (
        <p className="type-body mt-2 text-foreground-muted">{EMPTY_MESSAGE}</p>
      ) : null}

      {view.kind === 'list' ? (
        <>
          {deleteError ? (
            <p className="type-body mt-2 text-status-red-400">{DELETE_ERROR_MESSAGE}</p>
          ) : null}
          <ul className="mt-2 flex flex-col gap-2">
            {view.items.map(item => (
              <WorkflowRow
                activeConversationRunning={activeConversationRunning}
                allowWorkflowsInSafeMode={settings.allowWorkflowsInSafeMode}
                autoApproveChanges={settings.autoApproveWorkflowChanges}
                canEnableSafeModeWorkflows={settingsLoaded && !settingsSaving}
                isDangerousMode={isDangerousMode}
                item={item}
                key={item.id}
                onDelete={handleDelete}
                onEnableSafeModeWorkflows={() => {
                  onToggle('allowWorkflowsInSafeMode');
                }}
                onRun={handleRun}
              />
            ))}
          </ul>
        </>
      ) : null}
    </section>
  );
};
